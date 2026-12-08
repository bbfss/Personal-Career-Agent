import unittest
from unittest.mock import patch
from core.single_pass_contrastive import INSTRUCTION, apply_experiment, replay_messages
from scripts.replay_constrained_single_pass import generate


class SinglePassTest(unittest.TestCase):
    def test_opt_in(self):
        with patch.dict("os.environ", {}, clear=True):
            self.assertEqual(apply_experiment("SOP"), "SOP")
        with patch.dict("os.environ", {"PCA_RESEARCH_SINGLE_PASS": "1"}):
            self.assertEqual(apply_experiment("SOP"), "SOP\n\n" + INSTRUCTION)

    def test_no_answer_or_group_leak(self):
        c = dict(customer="题目", draft="secret_draft", checks=["secret_gold"],
                 evidence=["当前状态为待确认"], source_group="secret_group", examples=[
                 {"staff":["演示"],"comparison":["示范回复"],"source_group":"secret_training"}])
        self.assertNotIn("secret", str(replay_messages(c)))
        self.assertEqual(len(replay_messages(c)), 2)

    def test_no_draft_as_evidence(self):
        with self.assertRaises(ValueError):
            replay_messages(dict(customer="题目", draft="不允许作为证据传入"))

    def test_one_model_call_per_case(self):
        calls=[]
        case=dict(case_id="1", customer="题目", evidence=["测试事实"])
        def call(msg):
            calls.append(msg)
            return "最终回答"
        self.assertEqual(generate([case], call), [{"case_id":"1", "reply":"最终回答"}])
        self.assertEqual(len(calls), 1)
