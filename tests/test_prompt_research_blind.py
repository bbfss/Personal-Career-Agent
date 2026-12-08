import unittest
from scripts.prompt_research_blind import run_pair


class PairedJudgeTest(unittest.TestCase):
    def setUp(self):
        self.case = [dict(case_id="x", source_group="s", example_groups=[], customer="demo",
                          evidence=["information"], draft="template", checks=[dict(name="f", required_any=["x"])])]
        self.a = [dict(case_id="x", reply="left alternative")]
        self.b = [dict(case_id="x", reply="right alternative")]

    def test_positional_bias_not_counted_as_a_preference(self):
        counts = run_pair(self.case, self.a, self.b,
                          lambda _p: dict(left_ok=True, right_ok=True, style="left"))
        self.assertEqual((counts["both_content_ok"],counts["order_disagreement"]), (1,1))
        self.assertEqual(counts["a_style"] + counts["b_style"], 0)

    def test_content_gates_style(self):
        counts = run_pair(self.case, self.a, self.b, lambda p: dict(
            left_ok=p["left"]==self.a[0]["reply"], right_ok=p["right"]==self.a[0]["reply"], style="right"))
        self.assertEqual((counts["a_content_ok"],counts["b_content_ok"],counts["both_content_ok"]), (1,0,0))

    def test_method_identity_not_sent(self):
        def judge(p):
            self.assertEqual(set(p), {"customer","current_evidence","employee_examples","left","right"})
            return dict(left_ok=True,right_ok=True,style="tie")
        self.assertEqual(run_pair(self.case,self.a,self.b,judge)["style_tie"], 1)
