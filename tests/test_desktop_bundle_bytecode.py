"""已签名桌面包不得在运行期写入 __pycache__（会让 codesign --verify --strict 报 "file added"）。

守护三处：
1. desktop/main.ts 里每个 Python 子进程都经 pythonChildEnv() 启动，且它强制 PYTHONDONTWRITEBYTECODE=1；
2. 打包脚本用内置解释器预编译 checked-hash 字节码，不再用构建机 python 编译，冒烟运行后包体不得变化；
3. 内置运行时里的微信桥不往已签名的 site-packages 安装依赖。
"""

from __future__ import annotations

import importlib.util
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
MAIN_TS = ROOT / "desktop" / "main.ts"


def _load(name: str, rel: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _balanced_call(src: str, open_idx: int) -> str:
    depth = 0
    for i in range(open_idx, len(src)):
        if src[i] == "(":
            depth += 1
        elif src[i] == ")":
            depth -= 1
            if depth == 0:
                return src[open_idx : i + 1]
    raise AssertionError("unbalanced call in main.ts")


def _function_body_before(src: str, idx: int) -> str:
    start = max(src.rfind("\nfunction ", 0, idx), src.rfind("\nasync function ", 0, idx))
    return src[start:idx]


def test_every_python_spawn_uses_no_bytecode_env():
    src = MAIN_TS.read_text(encoding="utf-8")
    helper = re.search(r"function pythonChildEnv\([^)]*\)[^{]*\{(.*?)\n\}", src, re.S)
    assert helper, "main.ts 需要 pythonChildEnv() 统一构造 Python 子进程环境"
    body = helper.group(1)
    assert 'PYTHONDONTWRITEBYTECODE: "1"' in body
    # 强制项写在 ...extra 之后，调用方无法覆盖
    assert body.index("...extra") < body.index("PYTHONDONTWRITEBYTECODE")

    calls = list(re.finditer(r"\bspawn(?:Sync)?\(\s*(runtime\.python|py)\s*,", src))
    assert len(calls) >= 3, "预期至少覆盖：依赖探测、微信桥、内置后台"
    for m in calls:
        call = _balanced_call(src, src.index("(", m.start()))
        ctx = _function_body_before(src, m.start()) + call
        assert "pythonChildEnv(" in ctx, f"Python 子进程未用 pythonChildEnv()：{call[:120]}"
        assert re.search(r"\benv\b", call), f"Python 子进程未传 env：{call[:120]}"
    # Python 环境不得在别处手写（避免漏掉字节码开关）
    assert "PYTHONPATH" not in src.replace("PYTHONPATH: runtime.backendDir", ""), "PYTHONPATH 只能经 pythonChildEnv() 传入"
    assert src.count("PYTHONUTF8") == 1, "PYTHONUTF8 只应在 pythonChildEnv() 里设置"


def test_stage_backend_does_not_compile_with_build_host_python(tmp_path):
    stage = _load("stage_desktop_backend_bytecode_test", "scripts/stage_desktop_backend.py")
    dest = tmp_path / "backend"
    stage.stage_backend(dest)
    assert (dest / "core" / "host.py").is_file()
    assert not list(dest.rglob("__pycache__")), "构建机 python 编出的字节码与内置解释器版本无关，不应打包"


def _make_tree(root: Path) -> None:
    pkg = root / "pkg"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "mod.py").write_text("VALUE = 42\n", encoding="utf-8")
    stale = pkg / "__pycache__"
    stale.mkdir()
    (stale / "mod.cpython-315.pyc").write_bytes(b"stale")


def test_precompile_uses_checked_hash_and_runtime_import_writes_nothing(tmp_path):
    stage = _load("stage_desktop_backend_bytecode_test2", "scripts/stage_desktop_backend.py")
    backend = tmp_path / "backend"
    runtime = tmp_path / "python"
    _make_tree(backend)
    _make_tree(runtime)
    py = Path(sys.executable)

    stage.precompile_bytecode(py, backend, runtime)

    tag = sys.implementation.cache_tag
    for root in (backend, runtime):
        caches = {p.name for p in (root / "pkg" / "__pycache__").iterdir()}
        assert "mod.cpython-315.pyc" not in caches, "旧版本字节码应被清除"
        pyc = root / "pkg" / "__pycache__" / f"mod.{tag}.pyc"
        assert pyc.is_file()
        flags = int.from_bytes(pyc.read_bytes()[4:8], "little")
        assert flags == 0b11, "应为 checked-hash 字节码（不依赖安装后的文件时间戳）"

    # 安装/复制会改动时间戳：checked-hash 仍然有效，运行期导入不写任何文件
    for p in backend.rglob("*.py"):
        os.utime(p, (1_000_000_000, 1_000_000_000))
    before = stage.tree_snapshot(backend, runtime)
    env = {**os.environ, "PYTHONPATH": str(backend), "PYTHONDONTWRITEBYTECODE": "1"}
    out = subprocess.run(
        [str(py), "-c", "import pkg.mod, sys; print(pkg.mod.VALUE, pkg.mod.__cached__ is not None)"],
        env=env, capture_output=True, text=True, check=True,
    )
    assert out.stdout.split() == ["42", "True"]
    stage.assert_tree_unchanged(before, stage.tree_snapshot(backend, runtime))


def test_assert_tree_unchanged_flags_runtime_written_bytecode(tmp_path):
    stage = _load("stage_desktop_backend_bytecode_test3", "scripts/stage_desktop_backend.py")
    backend = tmp_path / "backend"
    pkg = backend / "pkg"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "mod.py").write_text("VALUE = 1\n", encoding="utf-8")
    before = stage.tree_snapshot(backend)
    # 未关字节码开关、又无预编译时，导入会在包体里写 __pycache__ —— 必须被拦下
    env = {k: v for k, v in os.environ.items() if k != "PYTHONDONTWRITEBYTECODE"}
    env["PYTHONPATH"] = str(backend)
    subprocess.run([sys.executable, "-c", "import pkg.mod"], env=env, check=True)
    with pytest.raises(RuntimeError, match="PYTHONDONTWRITEBYTECODE"):
        stage.assert_tree_unchanged(before, stage.tree_snapshot(backend))


def test_bridge_refuses_pip_install_into_bundled_runtime(monkeypatch):
    bridge = _load("wechat_gui_bridge_bundle_test", "scripts/wechat_gui_bridge.py")
    monkeypatch.setattr(bridge, "_module_available", lambda name: name == "Quartz")
    prof = bridge.detect_wechat_client_profile(platform_override="darwin", version_override="4.1.13")
    assert prof["missing_packages"]

    def _no_subprocess(*_a, **_k):
        raise AssertionError("不得在已签名的内置运行时里执行 pip install")

    monkeypatch.setattr(bridge.subprocess, "run", _no_subprocess)
    monkeypatch.setenv("PCA_BUNDLED_RUNTIME", "1")
    ok, notes, _ = bridge.ensure_profile_dependencies(prof)
    assert ok is False
    assert any("内置运行时缺少依赖" in n for n in notes)
