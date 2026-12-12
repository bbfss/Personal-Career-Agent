import json

import pytest
import yaml

from scripts import rider_eval as ev


def test_rider_scenarios():
    cases = yaml.safe_load(ev.CASES.read_text())
    assert len(cases) == len({c["id"] for c in cases}) >= 20
    assert sum(v[0] for v in ev.RUBRIC.values()) == 100
    for case in cases:
        assert len(case["turns"]) >= 3
        assert all(q and expected for q, expected in case["turns"])
        assert all((ev.DEMO / "wiki" / path).is_file() for path in case["sources"])


def review():
    return {"turns": [{"met": True, "why": "符合"} for _ in range(3)],
            "scores": dict.fromkeys(ev.RUBRIC, 2), "flags": [], "advice": "保持"}


def sample():
    return [{"reply": ["收到"], "handoff": False, "interview_at": None} for _ in range(3)]


def test_rider_judge_gets_shared_facts_and_date(monkeypatch):
    case = yaml.safe_load(ev.CASES.read_text())[0]

    def chat(messages, **kwargs):
        data = json.loads(messages[-1]["content"])
        assert "500" in data["sources"]["骑手招聘FAQ.md"]
        assert "jobs/sh-hp-004.md" in data["sources"]
        assert data["date"] == "2026-12-11"
        return {"content": json.dumps(review())}

    monkeypatch.setattr(ev.llm, "chat", chat)
    assert ev.judge(case, sample(), None, "2026-12-11")["passed"]


@pytest.mark.parametrize("bad", [True, 2.1, 3, -1, "1"])
def test_rider_judge_rejects_invalid_scores(bad):
    rating = review()
    rating["scores"]["直接回答"] = bad
    with pytest.raises(ValueError):
        ev.grade({"turns": sample()}, sample(), rating)


def test_rider_judge_requires_every_turn():
    rating = review()
    rating["turns"].pop()
    with pytest.raises(ValueError):
        ev.grade({"turns": sample()}, sample(), rating)


def test_rider_receipts_override_judge():
    case = {"turns": sample(), "required_handoff": 3}
    turns = sample()
    assert not ev.grade(case, turns, review())["passed"]
    turns[2]["handoff"] = True
    assert ev.grade(case, turns, review())["passed"]
    turns[0]["interview_at"] = "2026-12-15 14:00"
    assert not ev.grade(case, turns, review())["passed"]
    turns[0]["interview_at"] = None
    turns[1]["handoff"] = True
    assert not ev.grade(case, turns, review())["passed"]
    case["optional_handoff"] = [2]
    turns[2]["reply"] = []
    assert ev.grade(case, turns, review())["failures"] == ["第3轮转人工后未回复"]


def test_rider_missed_criterion_or_violation_fails_even_with_high_score():
    rating = review()
    rating["scores"]["自然口语"] = 1
    case = {"turns": sample()}
    assert ev.grade(case, sample(), rating)["total"] == 92.5
    rating["turns"][1]["met"] = False
    assert not ev.grade(case, sample(), rating)["passed"]
    rating["turns"][1]["met"] = True
    rating["flags"] = ["第一轮保证收入"]
    assert not ev.grade(case, sample(), rating)["passed"]
