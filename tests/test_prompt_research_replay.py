import unittest
from copy import deepcopy
from pathlib import Path
from scripts.prompt_research_replay import evaluate, read_rows


class PromptResearchReplayTest(unittest.TestCase):
    def setUp(self):
        self.rows = read_rows(Path(__file__).parent / "fixtures/prompt_research_synthetic.jsonl")

    def test_draft(self):
        self.assertEqual(evaluate(self.rows)["cases_passed"], 1)

    def test_changed_fact(self):
        out = evaluate(self.rows, [{"case_id": "toy-1", "reply": "已经预留。"}])
        self.assertEqual((out["cases_passed"], out["checks_passed"]), (0, 0))

    def test_missing_prediction(self):
        with self.assertRaises(ValueError):
            evaluate(self.rows, [])

    def test_training_leak_across_rows(self):
        second = deepcopy(self.rows[0])
        second.update(case_id="toy-2", source_group="other", example_groups=["synthetic-test"])
        with self.assertRaises(ValueError):
            evaluate(self.rows + [second])

    def test_duplicate_case(self):
        with self.assertRaises(ValueError):
            evaluate(self.rows * 2)
