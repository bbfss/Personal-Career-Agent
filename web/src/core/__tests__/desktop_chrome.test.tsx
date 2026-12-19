// @vitest-environment jsdom
// 桌面端沉浸式窗口外壳：平台标识 / 全屏 / 缩放写入 <html>、主题同步到 Windows 标题栏覆盖层、
// macOS 交通灯与 Windows 右上角窗口按钮的安全区几何、拖动区与浏览器端零偏移守卫。
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPlatform, type Platform, type WindowTheme } from "../index";
import {
  applyWindowChrome,
  chromeAttrs,
  installWindowChrome,
  MAC_LIGHTS_INSET,
  MAC_TRAFFIC_LIGHTS,
  TITLEBAR_HEIGHT,
  WIN_CONTROLS_WIDTH,
  WIN_TITLEBAR_HEIGHT,
  type WindowChromeState,
} from "../../platform/chrome";
import { withDesktop, type PcaDesktop } from "../../platform/desktop";
import { findPalette, initTheme, PALETTES, resolveTokens, setAppearance, setPalette, toHex, windowThemeOf, type RGB } from "../../theme";
import { BootSplash, GateScreen } from "../../Gate";
import { TitlebarStrip } from "../../ui";

const raw = import.meta.glob(
  [
    "../../App.tsx",
    "../../pages/{Chat,Profile,Contacts,Jobs,Agents,Boss,Wiki,Skills,Proposals,Inbox,Progress}.tsx",
    "../../components/ApprovalBanner.tsx",
    "../../../public/theme-boot.js",
    "../../../../desktop/{main,preload}.ts",
  ],
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;
// Vitest 默认不处理 CSS（?raw 得到空串），样式表直接从磁盘读取
const css = readFileSync("src/index.css", "utf8");
const src = (name: string) => {
  const hit = Object.entries(raw).find(([k]) => k.endsWith(name));
  if (!hit) throw new Error(`missing source ${name}`);
  return hit[1];
};

function makePlatform(over: Partial<Platform> = {}): Platform {
  const mem = new Map<string, string>();
  return {
    storage: { get: (k) => mem.get(k) ?? null, set: (k, v) => void mem.set(k, v), remove: (k) => void mem.delete(k) },
    openEventStream: () => null,
    clipboard: { writeText: async () => {} },
    isForeground: () => true,
    onForeground: () => () => {},
    ...over,
  };
}

const root = () => document.documentElement;
const resetRoot = () => {
  for (const k of ["desktop", "chrome", "fullscreen"]) delete root().dataset[k];
  root().style.removeProperty("--chrome-zoom");
};

beforeEach(resetRoot);
afterEach(() => {
  resetRoot();
  setPlatform(makePlatform());
});

describe("platform class & first-paint signal", () => {
  it("maps desktop platforms to frameless chrome and leaves browsers / unknown hosts untouched", () => {
    expect(chromeAttrs("darwin")).toEqual({ desktop: "darwin", chrome: "frameless" });
    expect(chromeAttrs("win32")).toEqual({ desktop: "win32", chrome: "frameless" });
    // Linux 保留系统窗口装饰：只标记平台，不去掉标题栏
    expect(chromeAttrs("linux")).toEqual({ desktop: "linux" });
    expect(chromeAttrs(undefined)).toEqual({});
    expect(chromeAttrs("")).toEqual({});
    expect(chromeAttrs("freebsd")).toEqual({});
  });

  it("writes data attributes idempotently, tracks macOS fullscreen and page zoom, and cleans up in the browser", () => {
    applyWindowChrome(root(), { platform: "darwin", fullscreen: false });
    expect(root().dataset.desktop).toBe("darwin");
    expect(root().dataset.chrome).toBe("frameless");
    expect(root().hasAttribute("data-fullscreen")).toBe(false);
    expect(root().style.getPropertyValue("--chrome-zoom")).toBe("");

    applyWindowChrome(root(), { platform: "darwin", fullscreen: true }, 1.25);
    expect(root().hasAttribute("data-fullscreen")).toBe(true);
    expect(root().style.getPropertyValue("--chrome-zoom")).toBe("1.25");

    applyWindowChrome(root(), { platform: "win32" }, 1);
    expect(root().dataset.desktop).toBe("win32");
    expect(root().hasAttribute("data-fullscreen")).toBe(false);
    expect(root().style.getPropertyValue("--chrome-zoom")).toBe("");

    applyWindowChrome(root(), { platform: "linux" });
    expect(root().dataset.desktop).toBe("linux");
    expect(root().hasAttribute("data-chrome")).toBe(false);

    applyWindowChrome(root(), {}, 2);
    expect(root().hasAttribute("data-desktop")).toBe(false);
    expect(root().hasAttribute("data-chrome")).toBe(false);
    expect(root().style.getPropertyValue("--chrome-zoom")).toBe("");
  });

  it("installs from the preload host, follows fullscreen pushes and zoom changes, and does nothing in the browser", async () => {
    let push: ((s: WindowChromeState) => void) | undefined;
    let zoom = 1;
    const off = vi.fn();
    const stop = installWindowChrome({
      platform: "darwin",
      getZoomFactor: () => zoom,
      getWindowChrome: async () => ({ platform: "darwin", fullscreen: false }),
      onWindowChrome: (cb) => { push = cb; return off; },
    });
    expect(root().dataset.chrome).toBe("frameless");
    await Promise.resolve();
    push?.({ platform: "darwin", fullscreen: true });
    expect(root().hasAttribute("data-fullscreen")).toBe(true);
    push?.({ platform: "darwin", fullscreen: false });
    expect(root().hasAttribute("data-fullscreen")).toBe(false);
    zoom = 0.8;
    window.dispatchEvent(new Event("resize"));
    expect(root().style.getPropertyValue("--chrome-zoom")).toBe("0.8");
    stop();
    expect(off).toHaveBeenCalledTimes(1);

    root().dataset.chrome = "frameless";
    installWindowChrome(undefined);
    expect(root().hasAttribute("data-chrome")).toBe(false);
    expect(root().hasAttribute("data-desktop")).toBe(false);
  });

  it("passes the platform synchronously via additionalArguments → preload → theme-boot.js", () => {
    const main = src("desktop/main.ts");
    const preload = src("desktop/preload.ts");
    const boot = src("public/theme-boot.js");
    expect(main).toContain("`--pca-platform=${process.platform}`");
    expect(preload).toMatch(/platform: arg\("pca-platform"\)/);
    expect(boot).toContain("window.pcaDesktop && window.pcaDesktop.platform");
    expect(boot).toMatch(/os !== "linux"\) document\.documentElement\.setAttribute\("data-chrome", "frameless"\)/);
  });
});

describe("theme → window overlay sync", () => {
  it("forwards setWindowTheme only when the desktop host provides it", () => {
    const base = makePlatform();
    expect(withDesktop(base, undefined).setWindowTheme).toBeUndefined();
    const setWindowTheme = vi.fn();
    const host = { defaultApiBase: "", appVersion: "1", notify() {}, setBadge() {}, download() {}, onOpenConversation: () => () => {}, setWindowTheme } as PcaDesktop;
    const theme: WindowTheme = { appearance: "dark", dark: true, background: "#000000", symbol: "#f5f5f5" };
    withDesktop(base, host).setWindowTheme?.(theme);
    expect(setWindowTheme).toHaveBeenCalledWith(theme);
  });

  it("pushes overlay colors on boot and on every appearance / palette switch", () => {
    const sync = vi.fn();
    setPlatform(makePlatform({ setWindowTheme: sync }));
    initTheme();
    expect(sync).toHaveBeenLastCalledWith({ appearance: "system", dark: false, background: "#fafafa", symbol: "#27272a" });
    setAppearance("dark");
    expect(sync).toHaveBeenLastCalledWith({ appearance: "dark", dark: true, background: "#000000", symbol: "#f5f5f5" });
    setPalette("ocean");
    const ocean = resolveTokens(findPalette("ocean"), true);
    expect(sync).toHaveBeenLastCalledWith({ appearance: "dark", dark: true, background: toHex(ocean.sidebar), symbol: toHex(ocean.fg) });
    setAppearance("light");
    const oceanLight = resolveTokens(findPalette("ocean"), false);
    expect(sync).toHaveBeenLastCalledWith({ appearance: "light", dark: false, background: toHex(oceanLight.sidebar), symbol: toHex(oceanLight.fg) });
    setPalette("t3-code");
    setAppearance("system");
  });

  it("keeps Windows caption glyphs high-contrast on every surface they can sit on, in all palettes", () => {
    const lum = (c: RGB) => {
      const ch = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
    };
    const ratio = (a: RGB, b: RGB) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    const hex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
    for (const p of PALETTES) {
      for (const dark of [false, true]) {
        const tokens = resolveTokens(p, dark);
        const t = windowThemeOf("system", dark, tokens);
        expect(t.symbol).toMatch(/^#[0-9a-f]{6}$/);
        expect(t.background).toBe(toHex(tokens.sidebar));
        // 右上角按钮落在主内容卡片（panel）、Gate 引导页（app）或无边框窗口底色（sidebar）上
        for (const surface of [tokens.panel, tokens.app, tokens.sidebar]) {
          expect(ratio(hex(t.symbol), surface), `${p.id}:${dark ? "dark" : "light"}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("validates theme payloads in the main process and repaints the overlay + window background", () => {
    const main = src("desktop/main.ts");
    expect(main).toMatch(/ipcMain\.on\("pca:window-theme"[\s\S]*?if \(!trusted\(e\)\) return;[\s\S]*?parseWindowTheme\(raw\)/);
    expect(main).toContain("HEX_COLOR_RE = /^#[0-9a-f]{6}$/i");
    expect(main).toMatch(/win\.setTitleBarOverlay\(\{ color: WIN_OVERLAY_COLOR, symbolColor: next\.symbol, height: WIN_TITLEBAR_HEIGHT \}\)/);
    expect(main).toContain("win.setBackgroundColor(next.background)");
    expect(main).toContain('WIN_OVERLAY_COLOR = "#00000000"');
  });
});

describe("macOS & Windows safe areas", () => {
  it("keeps renderer geometry in lockstep with the Electron window options", () => {
    const main = src("desktop/main.ts");
    expect(main).toContain(`const TITLEBAR_HEIGHT = ${TITLEBAR_HEIGHT};`);
    expect(main).toContain(`MAC_LIGHT_FRAME_H = IS_MAC && Number.parseInt(os.release(), 10) >= 25 ? ${MAC_TRAFFIC_LIGHTS.height} : 16;`);
    expect(main).toContain(`MAC_TRAFFIC_LIGHTS = { x: ${MAC_TRAFFIC_LIGHTS.x}, y: (TITLEBAR_HEIGHT - MAC_LIGHT_FRAME_H) / 2 }`);
    expect(main).toContain("WIN_TITLEBAR_HEIGHT = TITLEBAR_HEIGHT;");
    expect(WIN_TITLEBAR_HEIGHT).toBe(TITLEBAR_HEIGHT);
    expect(main).toMatch(/titleBarStyle: "hiddenInset", trafficLightPosition/);
    expect(main).toMatch(/titleBarStyle: "hidden",\s*titleBarOverlay:/);
    expect(main).toMatch(/win\.on\("enter-full-screen", broadcastWindowChrome\)/);
    expect(main).toMatch(/win\.on\("leave-full-screen", broadcastWindowChrome\)/);
    // Windows / Linux 去掉 File/Edit/View/Window 菜单栏；macOS 保留标准菜单承载 ⌘ 快捷键
    expect(main).toMatch(/if \(!IS_MAC\) \{\s*Menu\.setApplicationMenu\(null\);/);
    expect(main).toMatch(/\{ role: "appMenu" \},\s*\{ role: "editMenu" \}/);
    expect(main).toContain("win.setMenuBarVisibility(false)");

    // 交通灯（macOS 26+ 帧 14×14）垂直中心与 48px 顶部行中线重合；旧版 14×16 帧按 y=(48−16)/2 同样居中
    expect(MAC_TRAFFIC_LIGHTS.y).toBe((TITLEBAR_HEIGHT - MAC_TRAFFIC_LIGHTS.height) / 2);
    expect(MAC_TRAFFIC_LIGHTS.y + MAC_TRAFFIC_LIGHTS.height / 2).toBe(TITLEBAR_HEIGHT / 2);
    expect((TITLEBAR_HEIGHT - 16) / 2 + 16 / 2).toBe(TITLEBAR_HEIGHT / 2);
    // 交通灯右侧至少留 14px 呼吸间距，且左右留白对称
    expect(MAC_TRAFFIC_LIGHTS.x + MAC_TRAFFIC_LIGHTS.width + 14).toBeLessThanOrEqual(MAC_LIGHTS_INSET);
    expect(MAC_LIGHTS_INSET - MAC_TRAFFIC_LIGHTS.x - MAC_TRAFFIC_LIGHTS.width).toBe(MAC_TRAFFIC_LIGHTS.x);
    expect(css).toContain(`--mac-lights-inset: calc(${MAC_LIGHTS_INSET}px / var(--chrome-zoom, 1))`);
    expect(css).toContain(`--titlebar-h: calc(${TITLEBAR_HEIGHT}px / var(--chrome-zoom, 1))`);
  });

  it("places macOS collapse toggle and device switcher inline beside traffic lights (like T3 Code) and stacks below when collapsed", () => {
    const mac = 'html[data-desktop="darwin"][data-chrome="frameless"]:not([data-fullscreen])';
    // 展开态单行 48px：交通灯留足 88px（绿灯右缘 74px + 14px 呼吸间距）后，依次排「收起侧栏」与设备切换
    expect(css).toContain(`${mac} .sidebar:not(.is-collapsed) { width: max(236px, calc(var(--mac-lights-inset) + 148px)); }`);
    expect(css).toContain(`${mac} .sidebar-head:not(.is-collapsed) {\n  padding-left: max(8px, calc(var(--mac-lights-inset) - 8px));\n  padding-right: 4px;\n  gap: 6px;\n}`);
    expect(css).toContain(`${mac} .sidebar-head:not(.is-collapsed) > .sidebar-toggle { order: -1; }`);
    expect(css).toContain(`${mac} .sidebar-head:not(.is-collapsed) .scope-mark { display: none; }`);
    // 收起态宽度 = 交通灯宽度 + 左右对称留白，交通灯独占顶行、设备方块居中落在其下方
    expect(css).toContain(`${mac} .sidebar.is-collapsed { width: max(56px, var(--mac-lights-inset)); }`);
    expect(css).toContain(`${mac} .sidebar-head.is-collapsed {\n  display: grid;\n  grid-template-columns: minmax(0, 1fr);\n  grid-template-rows: var(--titlebar-h) 32px;\n  height: auto;\n}`);
    // 全屏时交通灯消失，所有避让收回（规则都带 :not([data-fullscreen])）
    const darwinRules = css.match(/^html\[data-desktop="darwin"\][^{]*(?:sidebar|scope)[^{]*\{/gm) ?? [];
    expect(darwinRules.length).toBeGreaterThanOrEqual(6);
    for (const rule of darwinRules) expect(rule).toContain(":not([data-fullscreen])");
    const app = src("App.tsx");
    expect(app).toMatch(/"sidebar hidden h-full[^"]*", collapsed \? "is-collapsed/);
    expect(app).toMatch(/"sidebar-head relative flex h-12[^"]*", collapsed \? "is-collapsed/);
    expect(app).toMatch(/cx\("scope-switch flex/);
    expect(app).toContain('className="sidebar-toggle sidebar-icon-btn"');
  });

  it("aligns every top bar to one 48px line across sidebar, list and detail columns", () => {
    expect(css).toMatch(/\.chat-header \{ @apply relative z-10 flex h-12 /);
    expect(css).toMatch(/\.editor-bar \{ @apply flex h-12 /);
    expect(css).toMatch(/\.page-tabs \{ @apply flex h-12 /);
    for (const page of ["App.tsx", "pages/Chat.tsx", "pages/Profile.tsx", "pages/Contacts.tsx", "pages/Jobs.tsx", "pages/Boss.tsx", "pages/Wiki.tsx", "pages/Inbox.tsx", "pages/Skills.tsx", "pages/Agents.tsx", "pages/Proposals.tsx"]) {
      // 兼作标题栏的顶栏（app-drag）不得再出现 52 / 56 / 64px 等其他高度
      for (const cls of src(page).match(/className=(?:"[^"]*app-drag[^"]*"|\{cx\("[^"]*app-drag[^"]*")/g) ?? []) {
        // 手机布局可保留更高的大标题栏，前提是桌面断点（md:）回到 48px
        const desktop = /(?:^|[\s"])md:(?:min-)?h-12(?=[\s"])/.test(cls) ? cls.replace(/(?:^|\s)(?:min-)?h-\S+/g, " ") : cls;
        expect(desktop, `${page}: ${cls}`).not.toMatch(/(?:^|[\s"])(?:md:|sm:)?(?:min-)?h-(?:\[52px\]|14|16)(?=[\s"])/);
      }
    }
    // 未选会话时右栏顶部只有不画线的拖拽区，与列表顶栏同高
    expect(src("pages/Inbox.tsx")).toContain('<div className="app-drag absolute inset-x-0 top-0 h-12" aria-hidden />');
  });

  it("reserves the Windows caption-button area with env(titlebar-area-*) and a 138px fallback", () => {
    expect(css).toContain(
      `--win-controls-inset: max(0px, calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100vw - ${WIN_CONTROLS_WIDTH}px))));`,
    );
    expect(css).toContain(`--titlebar-h: env(titlebar-area-height, ${WIN_TITLEBAR_HEIGHT}px);`);
    expect(css).toContain('html[data-desktop="win32"][data-chrome="frameless"] .titlebar-end { padding-right: calc(var(--win-controls-inset) + 12px); }');
  });

  it("marks every header that can touch the window's top-right corner", () => {
    expect(css).toContain('html[data-chrome="frameless"] .settings-modal-viewport { padding-top: max(1.25rem, var(--titlebar-h)); }');
    expect(src("App.tsx").match(/app-drag titlebar-end flex h-8|app-drag titlebar-end flex min-h-8/g)).toHaveLength(3);
    // 新设备审批改为右上角浮层：不再占顶栏，浮层落在标题栏高度之下，避开窗口按钮
    expect(src("components/ApprovalBanner.tsx")).not.toContain("app-drag titlebar-end");
    expect(src("components/ApprovalBanner.tsx")).toContain('"corner-pop glass-pop');
    expect(css).toContain("top: calc(max(var(--titlebar-h), 48px) + env(safe-area-inset-top, 0px) + 8px);");
    expect(src("pages/Chat.tsx")).toContain('cx("chat-header app-drag", !(profileOpen && docked) && "titlebar-end"');
    expect(src("pages/Profile.tsx")).toContain('onClose && "titlebar-end"');
    expect(src("pages/Contacts.tsx")).toContain('!(detail && docked) && "titlebar-end"');
    expect(src("pages/Jobs.tsx")).toContain('!(open && detailDocked) && "titlebar-end"');
    expect(src("pages/Agents.tsx").match(/editor-bar app-drag titlebar-end/g)).toHaveLength(2);
    expect(src("pages/Skills.tsx")).toContain("editor-bar app-drag titlebar-end");
    expect(src("pages/Proposals.tsx")).toContain("editor-bar app-drag titlebar-end");
    expect(src("pages/Wiki.tsx").match(/app-drag titlebar-end/g)).toHaveLength(2);
    expect(src("pages/Boss.tsx").match(/app-drag titlebar-end/g)).toHaveLength(2);
    // 无标题栏的滚动页用吸顶拖拽条避开窗口按钮
    for (const page of ["pages/Agents.tsx", "pages/Progress.tsx", "pages/Boss.tsx"]) expect(src(page)).toContain("<TitlebarStrip");
  });
});

describe("drag regions & browser parity", () => {
  it("exempts every interactive element and floating layer from window dragging", () => {
    const noDrag = css.match(/html\[data-chrome="frameless"\] :is\(\.app-drag, \.sidebar-head\) :is\(([\s\S]*?)\) \{ -webkit-app-region: no-drag; \}/);
    expect(noDrag).not.toBeNull();
    for (const sel of ["button", "a", "input", "textarea", "select", "label", "summary", '[role="button"]', '[role="tab"]', '[role="menuitem"]', '[role="combobox"]']) {
      expect(noDrag![1]).toContain(sel);
    }
    expect(css).toMatch(/:is\(\.dialog-overlay, \.settings-modal-viewport, \[role="dialog"\], \[role="menu"\], \[role="listbox"\], \.select-menu, \.glass-pop[^)]*\) \{ -webkit-app-region: no-drag; \}/);
  });

  it("scopes all chrome rules to frameless desktop windows so the web build gets no extra padding or offsets", () => {
    const section = css.slice(css.indexOf("桌面端沉浸式窗口外壳")).replace(/^[\s\S]*?\*\//, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...section.matchAll(/(^|\n)([^\n{}@/*][^{}]*)\{([^{}]*)\}/g)].map((m) => ({ selector: m[2].trim(), body: m[3] }));
    expect(rules.length).toBeGreaterThan(10);
    for (const { selector, body } of rules) {
      if (selector === "html") {
        // 默认值全部为 0（浏览器 / Linux）
        expect(body).toMatch(/--titlebar-h: 0px;[\s\S]*--mac-lights-inset: 0px;[\s\S]*--win-controls-inset: 0px;/);
        continue;
      }
      if (selector === ".titlebar-spacer, .titlebar-strip") {
        expect(body.trim()).toBe("display: none;");
        continue;
      }
      expect(selector, selector).toMatch(/^html\[data-(desktop="(darwin|win32)"\]\[data-)?chrome="frameless"\]/);
    }
  });

  it("keeps the skip link visually hidden until it receives keyboard focus, on every platform", () => {
    const rule = css.match(/^\s*\.skip-link \{ @apply ([^;]*); \}/m);
    expect(rule).not.toBeNull();
    const classes = rule![1].split(/\s+/);
    // 非聚焦态：sr-only（1×1px、clip、绝对定位），任何样式都只挂在 focus: 变体上
    expect(classes[0]).toBe("sr-only");
    for (const c of classes.slice(1)) expect(c, c).toMatch(/^focus:/);
    expect(classes).toEqual(expect.arrayContaining(["focus:not-sr-only", "focus:fixed", "focus:top-2", "focus:bg-primary"]));
    expect(rule![1]).not.toMatch(/translate/);
    // 无边框窗口只在聚焦时下移避开顶部行；不存在作用于非聚焦态的 .skip-link 定位规则
    for (const m of css.matchAll(/^([^{}\n]*\.skip-link[^{}\n]*)\{([^}]*)\}/gm)) {
      const [selector, body] = [m[1].trim(), m[2]];
      if (/(?:^|[;{\s])(?:top|left|transform|translate)\s*:/.test(body)) expect(selector, selector).toMatch(/\.skip-link:focus$/);
    }
    expect(css).toContain("html[data-chrome=\"frameless\"] .skip-link:focus { top: calc(var(--titlebar-h) + 8px); }");
    expect(src("App.tsx")).toContain('<a className="skip-link" href="#main-content"');
  });

  it("renders the Gate and boot screens with a drag strip that only exists on frameless desktops", () => {
    const html = renderToStaticMarkup(createElement(GateScreen, { gate: { s: "signed-out" }, mode: "local" }));
    expect(html).toContain('class="titlebar-spacer"');
    expect(renderToStaticMarkup(createElement(BootSplash))).toContain('class="app-drag"');
    expect(renderToStaticMarkup(createElement(TitlebarStrip))).toBe('<div class="titlebar-strip" aria-hidden="true"></div>');
    expect(renderToStaticMarkup(createElement(TitlebarStrip, { overlap: 20 }))).toContain("--titlebar-strip-overlap:20px");
  });
});
