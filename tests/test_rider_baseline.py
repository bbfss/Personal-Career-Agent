"""Golden outputs captured on 416dbf8, before introducing workspace presets."""
import json
import shutil
from pathlib import Path

from core.agent_registry import Staff
from core.prompt.context_compaction import build_compaction_messages
from core.prompt.system_prompt.agent_system_instruction_builder import render_agent_instruction
from core.tools import PluginRegistry, ToolContext
from core.workspace import Workspace

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/workspace"
GOLDEN = Path(__file__).parent / "fixtures/rider_baseline.json"


def capture(root):
    shutil.copytree(EXAMPLE, root)
    # 固定纯关键词基线，避免依赖本地是否有向量模型。
    (root / "embeddings.yaml").write_text("embeddings: []\n")
    (root / "plugins.yaml").write_text("plugins: {}\n")
    registry = PluginRegistry(root)
    registry.start()
    staff = Staff(root)
    all_staff = [staff.get(a["id"], full=True) for a in staff.list()]
    riders = next(p for p in registry.list() if p["id"] == "riders")
    ctx = ToolContext(Workspace(root), None)
    return {
        "instructions": [render_agent_instruction(scope, "客服") for scope in ("external", "internal")],
        "compaction": build_compaction_messages("", [{"role": "customer", "text": "你好"}]),
        "staff": all_staff,
        "rider_tools": riders["tools"],
        "enabled": [p["id"] for p in registry.list() if p["id"] in {"riders", "customers"}
                    and registry.enabled(p["id"])],
        "search": registry.call(ctx, "search_wiki", {"query": "押金"}),
    }


def test_rider_baseline(tmp_path):
    actual = json.dumps(capture(tmp_path / "workspace"), ensure_ascii=False, indent=2) + "\n"
    assert actual == GOLDEN.read_text()
