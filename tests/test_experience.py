import pytest

from core.experience import Decision


def test_nested_tools_preserve_evidence_and_sop_boundary():
    node = {"condition": "缺少装备", "strategy": "按实际情况说明",
            "examples": [{"context_summary": "刚问雨衣", "customer": "没有", "reply": "好\n慢点哦"}],
            "actions": [{"type": "sop", "sop_id": "rain"}]}
    for _ in range(5):
        node = {"condition": "需查证", "strategy": "查装备",
                "actions": [{"type": "tool", "name": "search_wiki", "instruction": "查政策",
                             "branches": [node]}]}
    decision = Decision.model_validate(node)
    evidence = {("没有", "好\n慢点哦")}
    assert decision.check({"search_wiki"}, {"rain"}, evidence) == 5
    with pytest.raises(ValueError, match="嵌套"):
        decision.check({"search_wiki"}, set(), evidence)
    with pytest.raises(ValueError, match="完整"):
        decision.check({"search_wiki"}, {"rain"}, {("没有", "慢点哦")})
    with pytest.raises(ValueError, match="工具"):
        decision.check(set(), {"rain"}, evidence)


def test_wait_ends_the_current_branch():
    reply = {"type": "reply", "instruction": "询问位置"}
    wait = {"type": "wait", "instruction": "等定位"}
    rule = Decision(condition="未提供位置", strategy="询问区域", actions=[reply, wait])
    assert rule.check(set(), set(), set()) == 0
    rule.actions.reverse()
    with pytest.raises(ValueError, match="父级"):
        rule.check(set(), set(), set())
