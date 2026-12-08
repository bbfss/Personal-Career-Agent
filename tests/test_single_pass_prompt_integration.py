from types import SimpleNamespace

from core import agent_loop
from core.single_pass_contrastive import INSTRUCTION


def test_external_system_prompt_keeps_playbook_and_opt_in(monkeypatch, tmp_path):
    monkeypatch.setattr(agent_loop, "skills_prompt", lambda *a: "SOP-MARKER")
    ctx = SimpleNamespace(workspace=SimpleNamespace(root=tmp_path))
    kw = dict(staff={"name": "demo", "id": "d", "playbook": "PLAYBOOK-MARKER"},
              tools=[], contact_profile="profile", has_contrastive=True)
    monkeypatch.delenv("PCA_RESEARCH_SINGLE_PASS", raising=False)
    baseline = agent_loop.system_prompt(ctx, "mock", **kw)
    assert "SOP-MARKER" in baseline and "PLAYBOOK-MARKER" in baseline
    assert INSTRUCTION not in baseline
    monkeypatch.setenv("PCA_RESEARCH_SINGLE_PASS", "1")
    assert agent_loop.system_prompt(ctx, "mock", **kw) == baseline + "\n\n" + INSTRUCTION
