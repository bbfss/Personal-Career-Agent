// electron-builder afterPack hook：使用固定代码签名证书对 macOS ServiceAgent.app 执行由内而外签名，
// 并绑定稳定的 Designated Requirement（identifier + 固定证书指纹），避免每次升级版本改变 CDHash 导致
// macOS TCC（辅助功能 / 屏幕录制）与钥匙串（safeStorage）授权失效。
"use strict";

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const MACHO_MAGICS = new Set([
  0xcffaedfe, // MH_MAGIC_64 (LE)
  0xcefaedfe, // MH_MAGIC (LE)
  0xfeedfacf, // MH_MAGIC_64 (BE)
  0xfeedface, // MH_MAGIC (BE)
  0xcafebabe, // FAT_MAGIC (需二次校验 nfat_arch 以排除 Java .class)
  0xbebafeca, // FAT_CIGAM
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca, // FAT_CIGAM_64
]);

function isMachOFile(filePath) {
  let fd;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size < 8) return false;
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(8);
    if (fs.readSync(fd, buf, 0, 8, 0) < 8) return false;
    const magic = buf.readUInt32BE(0);
    if (!MACHO_MAGICS.has(magic)) return false;
    if (magic === 0xcafebabe) {
      const nfat = buf.readUInt32BE(4);
      return nfat >= 1 && nfat <= 20;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function walkMachOFiles(rootDir, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walkMachOFiles(full, out);
    } else if (entry.isFile() && isMachOFile(full)) {
      out.push(full);
    }
  }
  return out;
}

function listImmediateBundles(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.isSymbolicLink() && e.isDirectory() && e.name.endsWith(suffix))
    .map((e) => path.join(dir, e.name))
    .sort();
}

function runCodesign(args) {
  execFileSync("codesign", args, { stdio: "inherit" });
}

function signItem(targetPath, { signIdentity, keychain, isDeveloperId, extraArgs = [] }) {
  const args = [
    "--force",
    "--sign",
    signIdentity,
    ...(keychain ? ["--keychain", keychain] : []),
    ...(isDeveloperId ? ["--options", "runtime", "--timestamp"] : ["--timestamp=none"]),
    ...extraArgs,
    targetPath,
  ];
  runCodesign(args);
}

/** @param {import("electron-builder").AfterPackContext} context */
exports.default = async function afterPackSignMac(context) {
  if (context.electronPlatformName !== "darwin") return;

  const certSha1 = String(process.env.MAC_SIGN_CERT_SHA1 || "")
    .trim()
    .replace(/[^0-9a-fA-F]/g, "");
  const explicitIdentity = String(process.env.MAC_SIGN_IDENTITY || "").trim();
  const signIdentity = explicitIdentity || certSha1;
  if (!signIdentity) {
    console.log("[sign-mac] MAC_SIGN_CERT_SHA1 / MAC_SIGN_IDENTITY 未设置，跳过固定证书签名。");
    return;
  }

  const keychain = String(process.env.MAC_SIGN_KEYCHAIN || "").trim();
  const isDeveloperId = /^Developer ID Application:/i.test(signIdentity);
  const appId = String(context.packager?.appInfo?.id || "com.pca.rider-console").trim();
  const productName = String(context.packager?.appInfo?.productFilename || "ServiceAgent").trim();
  const appPath = path.join(context.appOutDir, `${productName}.app`);
  if (!fs.existsSync(appPath)) {
    throw new Error(`[sign-mac] 未找到待签名应用包：${appPath}`);
  }

  console.log(`[sign-mac] Signing ${appPath} (id=${appId}, mode=${isDeveloperId ? "DeveloperID" : "FixedCert"})`);
  const signOpts = { signIdentity, keychain, isDeveloperId };

  // 1) 签内置 Python 运行时及 Resources 里的所有 Mach-O 可执行文件与动态库（.so / .dylib / python3）
  const resourcesMachO = walkMachOFiles(path.join(appPath, "Contents", "Resources"));
  console.log(`[sign-mac] Signing ${resourcesMachO.length} Mach-O files in Contents/Resources...`);
  for (const bin of resourcesMachO) {
    signItem(bin, signOpts);
  }

  // 2) 由内而外签 Contents/Frameworks（先内部 Mach-O / Helpers，再 .framework，再 Helper .app）
  const frameworksDir = path.join(appPath, "Contents", "Frameworks");
  const frameworks = listImmediateBundles(frameworksDir, ".framework");
  const helperApps = listImmediateBundles(frameworksDir, ".app");

  // 2a) 先签 Frameworks 目录内的所有底层 Mach-O（包含 .dylib、chrome_crashpad_handler、ShipIt 等）
  const frameworkRootMainBins = new Set(
    frameworks.map((fw) => {
      const base = path.basename(fw, ".framework");
      return path.join(fw, "Versions", "A", base);
    }),
  );
  const helperMainBins = new Set(
    helperApps.map((ha) => {
      const base = path.basename(ha, ".app");
      return path.join(ha, "Contents", "MacOS", base);
    }),
  );
  const fwMachO = walkMachOFiles(frameworksDir).filter(
    (p) => !frameworkRootMainBins.has(p) && !helperMainBins.has(p),
  );
  console.log(`[sign-mac] Signing ${fwMachO.length} nested Mach-O files in Contents/Frameworks...`);
  for (const bin of fwMachO) {
    signItem(bin, signOpts);
  }

  // 2b) 签每个 .framework
  for (const fw of frameworks) {
    signItem(fw, signOpts);
  }

  // 2c) 签每个 Electron Helper .app
  for (const ha of helperApps) {
    signItem(ha, signOpts);
  }

  // 3) 签外层主应用包，显式绑定 CFBundleIdentifier 与固定证书指纹的 Designated Requirement
  const outerExtra = ["--identifier", appId];
  if (!isDeveloperId && certSha1) {
    const req = `=designated => identifier "${appId}" and certificate leaf = H"${certSha1.toLowerCase()}"`;
    outerExtra.push("--requirements", req);
  }
  signItem(appPath, { ...signOpts, extraArgs: outerExtra });

  // 4) 严格自检签名完整性与 Designated Requirement（确保绝不退化为临时 cdhash）
  console.log("[sign-mac] Verifying signature integrity and designated requirement...");
  runCodesign(["--verify", "--deep", "--strict", "--verbose=2", appPath]);
  const infoRes = spawnSync("codesign", ["-dvv", "-r-", appPath], { encoding: "utf8" });
  if (infoRes.status !== 0) {
    throw new Error(`[sign-mac] codesign -dvv -r- 失败 (code=${infoRes.status}): ${infoRes.stderr || ""}`);
  }
  const stderrAndStdout = `${infoRes.stdout || ""}\n${infoRes.stderr || ""}`;
  console.log(stderrAndStdout.trim());

  if (!stderrAndStdout.includes(`Identifier=${appId}`)) {
    throw new Error(`[sign-mac] 签名验证失败：未绑定预期 Identifier=${appId}`);
  }
  if (!isDeveloperId && certSha1) {
    const expectedFrag = `certificate leaf = H"${certSha1.toLowerCase()}"`;
    if (!stderrAndStdout.includes(expectedFrag)) {
      throw new Error(`[sign-mac] 签名验证失败：designated requirement 缺少固定证书指纹 ${expectedFrag}`);
    }
    if (/designated\s*=>[^\n]*cdhash/i.test(stderrAndStdout)) {
      throw new Error("[sign-mac] 签名验证失败：designated requirement 仍包含易变 cdhash");
    }
  }
  console.log("[sign-mac] Fixed-certificate signing verified successfully.");
};
