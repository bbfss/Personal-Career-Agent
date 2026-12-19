#!/usr/bin/env python3
"""将 ServiceAgent 后端白名单源码及可选独立 Python 运行时打包到 desktop/stage/，
并强制执行数据/密钥防泄漏校验以及脱离仓库目录的 `--check` 冒烟验证。

只允许打入 Git 已追踪的白名单路径：
  - VERSION
  - core/
  - plugins/
  - data/__init__.py, data/ingest.py
  - examples/workspace/
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WHITELIST_PREFIXES = (
    "VERSION",
    "core/",
    "plugins/",
    "data/",
    "examples/workspace/",
    "scripts/wechat_gui_bridge.py",
)
FORBIDDEN_SUFFIXES = (".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm", ".log", ".env", ".pem", ".key")
FORBIDDEN_NAMES = {"secrets.json", "cloud.json", ".device", ".host.lock", ".agent.lock", ".env"}


def tracked_files() -> list[str]:
    out = subprocess.check_output(["git", "ls-files"], cwd=ROOT, text=True)
    files: list[str] = []
    for rel in out.splitlines():
        rel = rel.strip()
        if not rel:
            continue
        if any(rel == p or (p.endswith("/") and rel.startswith(p)) for p in WHITELIST_PREFIXES):
            files.append(rel)
    return files


def verify_no_leaks(stage_dir: Path) -> None:
    leaks: list[str] = []
    for path in stage_dir.rglob("*"):
        name = path.name.lower()
        if name in FORBIDDEN_NAMES or any(name.endswith(s) for s in FORBIDDEN_SUFFIXES):
            leaks.append(str(path.relative_to(stage_dir)))
    if leaks:
        raise RuntimeError(f"打包安全校验失败：检测到禁止打包的数据或密钥文件：{leaks}")


def stage_backend(dest: Path) -> None:
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True, exist_ok=True)
    files = tracked_files()
    if not files:
        raise RuntimeError("未找到任何 Git 白名单后端文件")
    for rel in files:
        src = ROOT / rel
        dst = dest / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    # 不在这里用构建机的 python 预编译：版本可能与内置解释器不同（曾打进无用的 cpython-315.pyc）。
    # 带内置 Python 打包时由 precompile_bytecode() 用内置解释器统一编译。
    verify_no_leaks(dest)
    print(f"[stage_desktop_backend] staged {len(files)} whitelisted files -> {dest}")


def bundled_python_binary(python_dest: Path) -> Path:
    return python_dest / ("python.exe" if os.name == "nt" else Path("bin") / "python3")


def _platform_gui_packages() -> list[str]:
    """随桌面安装包一并打入本机微信 GUI 控制依赖，实现真正零 pip、零终端黑框开箱即连。"""
    if sys.platform == "darwin":
        return ["pyobjc-framework-Quartz", "pyobjc-framework-Vision"]
    if os.name == "nt" or sys.platform == "win32":
        return ["uiautomation", "pywin32"]
    return []


def _requirements_fingerprint(python_spec: str) -> str:
    req = (ROOT / "requirements.txt").read_bytes()
    extra = ",".join(_platform_gui_packages()).encode("utf-8")
    return hashlib.sha256(python_spec.encode("utf-8") + b"\0" + sys.platform.encode("utf-8") + b"\0" + extra + b"\0" + req).hexdigest()


def stage_python(python_dest: Path, *, python_spec: str = "3.13") -> Path:
    py_bin = bundled_python_binary(python_dest)
    marker = python_dest / ".pca-staged.json"
    expected_fp = _requirements_fingerprint(python_spec)
    if py_bin.is_file() and marker.is_file():
        try:
            meta = json.loads(marker.read_text(encoding="utf-8"))
            if meta.get("fingerprint") == expected_fp:
                print(f"[stage_desktop_backend] reusing staged python runtime -> {python_dest}")
                return py_bin
        except Exception:
            pass

    uv_bin = shutil.which("uv")
    if not uv_bin:
        raise RuntimeError(
            f"未找到 uv，且缺少已准备好的内置 Python 运行时（{py_bin}）。"
            "请先安装 uv（https://docs.astral.sh/uv/）后重试打包。"
        )

    if python_dest.exists():
        shutil.rmtree(python_dest)
    tmp_install = python_dest.parent / f".{python_dest.name}.install"
    if tmp_install.exists():
        shutil.rmtree(tmp_install)
    tmp_install.mkdir(parents=True, exist_ok=True)
    try:
        subprocess.check_call(
            [uv_bin, "python", "install", python_spec, "--install-dir", str(tmp_install)],
            cwd=ROOT,
        )
        def _is_link_or_junction(path: Path) -> bool:
            return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())

        # 新版 uv 会在 install-dir 下同时创建 minor 版本符号链接/目录联接（如 cpython-3.13-* -> cpython-3.13.18-*），
        # 字典序排在真实目录前；必须跳过链接并 resolve 到真实目录，防止 tmp_install 清理后变成悬空链接。
        candidates = sorted(
            {
                p.resolve()
                for p in tmp_install.iterdir()
                if p.is_dir() and not _is_link_or_junction(p) and bundled_python_binary(p).is_file()
            }
        )
        if not candidates:
            candidates = sorted(
                {
                    (p.parent.parent if os.name != "nt" else p.parent).resolve()
                    for p in tmp_install.rglob("python.exe" if os.name == "nt" else "python3")
                    if p.is_file()
                }
            )
        if not candidates:
            raise RuntimeError(f"uv python install 未在 {tmp_install} 生成独立 Python 目录")
        shutil.move(str(candidates[0]), str(python_dest))
    finally:
        if tmp_install.exists():
            shutil.rmtree(tmp_install, ignore_errors=True)

    py_bin = bundled_python_binary(python_dest)
    if not py_bin.is_file():
        raise RuntimeError(f"打包后的 Python 可执行文件不存在：{py_bin}")
    subprocess.check_call(
        [uv_bin, "pip", "install", "--python", str(py_bin), "--break-system-packages", "--no-cache", "-r", str(ROOT / "requirements.txt")],
        cwd=ROOT,
    )
    gui_pkgs = _platform_gui_packages()
    if gui_pkgs:
        subprocess.check_call(
            [uv_bin, "pip", "install", "--python", str(py_bin), "--break-system-packages", "--no-cache", *gui_pkgs],
            cwd=ROOT,
        )
    marker.write_text(
        json.dumps({"python_spec": python_spec, "fingerprint": expected_fp}, indent=2),
        encoding="utf-8",
    )
    print(f"[stage_desktop_backend] staged relocatable python ({python_spec}) -> {python_dest}")
    return py_bin


def purge_bytecode(*roots: Path) -> int:
    """删除旧的 __pycache__：可能是别的解释器版本编译的，或是上次冒烟检查按时间戳写下的。"""
    removed = 0
    for root in roots:
        for cache in sorted(root.rglob("__pycache__"), reverse=True):
            if cache.is_dir():
                shutil.rmtree(cache)
                removed += 1
    return removed


def precompile_bytecode(py_bin: Path, backend_dest: Path, python_dest: Path) -> None:
    """用内置解释器把后端与运行时全部预编译成 checked-hash 字节码。

    安装后的包体会被 codesign 封存，运行期不允许再写 __pycache__（桌面端以
    PYTHONDONTWRITEBYTECODE=1 启动）。checked-hash 按源码内容校验，不依赖打包、
    复制、解压后的文件时间戳，因此运行期能直接读用这些 .pyc。
    """
    purge_bytecode(backend_dest, python_dest)
    base = [str(py_bin), "-m", "compileall", "-q", "-f", "-j", "0", "--invalidation-mode", "checked-hash"]
    env = {**os.environ, "PYTHONNOUSERSITE": "1"}
    # 自有后端必须全部编译成功
    subprocess.check_call([*base, str(backend_dest)], env=env)
    # 运行时里的第三方测试/示例文件可能本身无法编译，个别失败只会退回内存编译，不阻断打包
    res = subprocess.run([*base, str(python_dest)], env=env, stdout=subprocess.DEVNULL)
    if res.returncode != 0:
        print("[stage_desktop_backend] warning: some runtime files could not be precompiled; they will compile in memory at runtime")
    print(f"[stage_desktop_backend] precompiled checked-hash bytecode with bundled interpreter ({py_bin})")


def tree_snapshot(*roots: Path) -> dict[str, tuple[int, int]]:
    snap: dict[str, tuple[int, int]] = {}
    for root in roots:
        for path in root.rglob("*"):
            if path.is_file() or path.is_symlink():
                st = path.lstat()
                snap[str(path)] = (st.st_size, st.st_mtime_ns)
    return snap


def assert_tree_unchanged(before: dict[str, tuple[int, int]], after: dict[str, tuple[int, int]]) -> None:
    """冒烟检查等同首次启动：包体内若多出或改动文件，签名后的安装包运行时同样会被破坏。"""
    added = sorted(set(after) - set(before))
    changed = sorted(k for k in set(after) & set(before) if after[k] != before[k])
    removed = sorted(set(before) - set(after))
    if added or changed or removed:
        sample = (added + changed + removed)[:10]
        raise RuntimeError(
            "打包校验失败：运行内置 Python 改动了将被签名的包体文件"
            f"（新增 {len(added)}、改动 {len(changed)}、删除 {len(removed)}），例如：{sample}。"
            "Python 子进程须以 PYTHONDONTWRITEBYTECODE=1 启动，并先执行 precompile_bytecode()。"
        )


def smoke_check_staged(py_bin: Path, backend_dest: Path) -> None:
    """在 staged backend 目录内脱离源码仓库运行 --check，确保打包树自身完整可用。
    环境与桌面端 pythonChildEnv() 一致：不写字节码。"""
    env = {
        **os.environ,
        "PYTHONPATH": str(backend_dest),
        "PYTHONNOUSERSITE": "1",
        "PYTHONUTF8": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PCA_BUNDLED_RUNTIME": "1",
    }
    for mode in ("remote", "agent"):
        subprocess.check_call(
            [str(py_bin), "-m", "core.host", "--mode", mode, "--check"],
            cwd=str(backend_dest),
            env=env,
        )
    bridge_script = backend_dest / "scripts" / "wechat_gui_bridge.py"
    if not bridge_script.is_file():
        raise RuntimeError(f"打包树缺少内置微信桥接脚本：{bridge_script}")
    subprocess.check_call(
        [str(py_bin), str(bridge_script), "--help"],
        cwd=str(backend_dest),
        env=env,
        stdout=subprocess.DEVNULL,
    )
    print(f"[stage_desktop_backend] smoke check passed from staged backend ({backend_dest})")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Stage whitelisted backend source and optional relocatable Python for Electron packaging")
    parser.add_argument("--dest", type=Path, default=ROOT / "desktop" / "stage" / "backend")
    parser.add_argument("--python-dest", type=Path, default=None, help="同时准备独立可迁移 Python 运行时并执行打包树冒烟检查")
    parser.add_argument("--python-spec", default="3.13", help="传给 uv python install 的版本/架构规格，例如 cpython-3.13-macos-aarch64-none")
    args = parser.parse_args(argv)
    backend_dest = args.dest.resolve()
    stage_backend(backend_dest)
    if args.python_dest is not None:
        python_dest = args.python_dest.resolve()
        py_bin = stage_python(python_dest, python_spec=args.python_spec)
        precompile_bytecode(py_bin, backend_dest, python_dest)
        before = tree_snapshot(backend_dest, python_dest)
        smoke_check_staged(py_bin, backend_dest)
        assert_tree_unchanged(before, tree_snapshot(backend_dest, python_dest))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
