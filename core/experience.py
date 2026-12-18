"""Shared learning output contract. Actions are instructions, never executable tool calls."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1500)]


class Record(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Example(Record):
    context_summary: Text
    customer: str
    reply: Text


class Response(Record):
    type: Literal["reply", "wait"]
    instruction: Text


class LoadSop(Record):
    type: Literal["sop"]
    sop_id: Text


class Tool(Record):
    type: Literal["tool"]
    name: Text
    instruction: Text
    branches: list[Decision] = Field(min_length=1, max_length=20)


class Decision(Record):
    condition: Text
    strategy: Text
    examples: list[Example] = Field(default_factory=list, max_length=5)
    actions: list[Annotated[Response | LoadSop | Tool, Field(discriminator="type")]] = Field(
        min_length=1, max_length=12
    )

    def tool_names(self):
        for action in self.actions:
            if isinstance(action, Tool):
                yield action.name
                for branch in action.branches:
                    yield from branch.tool_names()

    def check(self, tools, sops, evidence):
        """Return maximum tool depth. Empty SOP allowlist applies throughout a package."""
        for example in self.examples:
            if (example.customer, example.reply) not in evidence:
                raise ValueError("案例必须引用完整的原始问答")
        depth = 0
        for index, action in enumerate(self.actions):
            if action.type in ("wait", "sop", "tool") and index != len(self.actions) - 1:
                raise ValueError("等待、进入 SOP 或工具分支后不能继续执行父级动作")
            if isinstance(action, LoadSop) and action.sop_id not in sops:
                raise ValueError("禁止嵌套或加载未启用的 SOP")
            if isinstance(action, Tool):
                if action.name == "read_skill" or action.name not in tools:
                    raise ValueError("无效业务工具")
                depth = 1 + max(branch.check(tools, sops, evidence) for branch in action.branches)
        return depth


Tool.model_rebuild()

FORMAT = """每条规则及工具结果分支使用同一结构：
{"condition":"适用前提","strategy":"处理思路与语气","examples":[],"actions":[{"type":"reply","instruction":"如何回复"}]}
actions 按顺序执行。reply 后可继续；wait（带 instruction）暂停等待客户。tool 格式为
{"type":"tool","name":"可用工具名","instruction":"何时如何使用","branches":[分支]}。
wait、tool、sop 必须是本层末项，工具后续动作放到匹配分支的 actions 中。禁止用 read_skill 充当业务工具。
每层根据真实案例、前文、客户意图及实际回执自主判断。只有回答思路、信息取舍、沟通方式或后续操作实质不同时才拆分，不按字段、数值或措辞机械拆分。不得虚构工具回执。
案例只压缩前文，customer 和 reply 完整照录脱敏后的目标问答，绑定最具体的分支。
例如 {"context_summary":"员工询问是否已到站","customer":"到了","reply":"直接进来就行"}。无适用案例或涉及个案承诺、敏感信息则 examples 留空。"""
