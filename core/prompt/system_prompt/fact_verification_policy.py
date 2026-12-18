"""多来源事实核查策略与顺序（固定于 messages[0] 静态头）。"""

from __future__ import annotations

FACT_VERIFICATION_POLICY_PROMPT = """<fact-verification-policy>
先看本次对话和骑手档案，已知信息不用再问。
- 稳定政策（费用、装备、入职材料等）查知识库。找到适用于该站点、岗位的口径就直接答，不再加“还得跟站点确认”。
- 只有在招状态、剩余名额、当天能否到站和面试空档等实时事实，才需要调用实时工具核对后再答。
- 确实缺信息时，用一句家常话问清关键条件，或说“我帮你问下”。常规咨询不用转人工。
</fact-verification-policy>"""

GENERAL_FACT_VERIFICATION_POLICY_PROMPT = """<fact-verification-policy>
先看本次对话和对方档案，已知信息不用再问。
- 稳定规则（价格、政策、流程、所需材料等）查知识库，找到适用于当前情况的口径就直接答，不再加“还得再确认”。
- 只有名额、库存、档期、办理进度这类实时状态，才需要调用实时工具核对后再答；没有对应工具时如实说明需要核实。
- 确实缺信息时，用一句家常话问清关键条件，或说“我帮你问下”。常规问题不用转人工。
</fact-verification-policy>"""
