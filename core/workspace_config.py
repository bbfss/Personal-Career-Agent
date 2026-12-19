"""Workspace identity and first-run initialization."""

import os
import shutil
from pathlib import Path

import yaml

from .workspace_files import atomic


SYSTEM_FIELDS = ("id", "name", "nickname", "phone", "channel", "stage", "tags")
NICKNAME_FIELD = dict(name="nickname", label="渠道昵称", type="string", editable=False)
GENERAL_SCHEMA = [
    dict(name="id", label="编号", type="string", editable=False),
    dict(name="name", label="称呼", type="string", editable=True, required=True),
    dict(NICKNAME_FIELD),
    dict(name="phone", label="手机号", type="string", editable=True),
    dict(name="channel", label="来源渠道", type="enum", options=["web"], editable=False),
    dict(
        name="stage",
        label="客户阶段",
        type="enum",
        options=["新客户", "跟进中", "已完成"],
        default="新客户",
        option_tones={"新客户": "blue", "跟进中": "warn", "已完成": "ok"},
        editable=True,
    ),
    dict(name="tags", label="标签", type="list", editable=True),
]


def config(root: Path) -> dict:
    path = root / "workspace.yaml"
    if not path.exists() and not path.is_symlink():
        return {"preset": "rider", "name": "", "description": ""}
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("preset") not in ("rider", "general"):
        raise ValueError("workspace.yaml 中的 preset 无效")
    for key, limit in (("name", 80), ("description", 200)):
        value = data.setdefault(key, "")
        if not isinstance(value, str) or len(value) > limit:
            raise ValueError(f"workspace.yaml 中的 {key} 无效")
    return data


def initialize(root: Path, example: Path) -> bool:
    """初始化工作区配置；若本次是全新创建的非存量工作区返回 True，存量或已初始化返回 False。"""
    path = root / "workspace.yaml"
    if path.exists() or path.is_symlink():
        config(root)
        return False
    legacy = any(
        any(root.glob(p))
        for p in (
            "clients/_schema.yaml",
            "clients/*.md",
            "wiki/**/*.md",
            "skills/*/SKILL.md",
            "agents.yaml",
            "agents/*/agent.yaml",
            "personas",
            "boss_memory.md",
            "files/*",
            "persona.md",
            "playbook.md",
        )
    )
    demo = not legacy and os.getenv("PCA_DEMO_PRESET") == "rider"
    rider = demo or legacy
    name = os.getenv("PCA_WORKSPACE_NAME") or ("骑手招聘" if rider else "")
    if len(name) > 80:
        raise ValueError("工作区名称最多 80 个字符")
    if demo:
        shutil.copytree(example, root, dirs_exist_ok=True)
    if not rider:
        for folder in ("clients", "files", "wiki", "skills"):
            (root / folder).mkdir(parents=True, exist_ok=True)
        (root / "clients/_schema.yaml").write_text(
            yaml.safe_dump({"fields": GENERAL_SCHEMA}, allow_unicode=True, sort_keys=False), encoding="utf-8"
        )
    data = dict(
        preset="rider" if rider else "general",
        description="",
        name=name,
    )
    atomic(path, yaml.safe_dump(data, allow_unicode=True))
    return not legacy
