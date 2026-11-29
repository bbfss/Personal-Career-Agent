#!/usr/bin/env python3
"""将 ServiceAgent 后端白名单源码打包到 desktop/stage/backend，并强制检查严防任何真实客户数据/密钥泄漏进安装包。

只允许打入 Git 已追踪的白名单路径：
  - VERSION
  - core/
  - plugins/
  - data/__init__.py, data/ingest.py
  - examples/workspace/
"""

from __future__ import annotations

import argparse
import compileall
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WHITELIST_PREFIXES = (
    "VERSION",
    "core/",
    "plugins/",
    "data/__init__.py",
    "data/ingest.py",
    "examples/workspace/",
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


def stage(dest: Path) -> None:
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
    compileall.compile_dir(dest, quiet=1, force=True)
    verify_no_leaks(dest)
    print(f"[stage_desktop_backend] staged {len(files)} whitelisted files -> {dest}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Stage whitelisted backend source for Electron packaging")
    parser.add_argument("--dest", type=Path, default=ROOT / "desktop" / "stage" / "backend")
    args = parser.parse_args(argv)
    stage(args.dest.resolve())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
