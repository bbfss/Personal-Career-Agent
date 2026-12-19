"""General service tools share validation and persistence with the rider preset."""

from core.tools import tool
from plugins._profile import read_profile, write_profile

CONTACT = {"type": "string", "description": "联系人编号，省略则为当前对话联系人"}


@tool(
    name="get_customer_profile",
    description="读取当前联系人允许查看的档案字段及其可选值。",
    parameters={"type": "object", "properties": {"contact_id": CONTACT}},
)
def get_customer_profile(ctx, contact_id=None):
    return read_profile(ctx, contact_id, include_history=False)


@tool(
    name="update_customer_profile",
    description="将联系人明确提供的新信息一次写入允许修改的档案字段。",
    parameters={
        "type": "object",
        "properties": {"contact_id": CONTACT, "updates": {"type": "object"}},
        "required": ["updates"],
    },
    writes=True,
)
def update_customer_profile(ctx, updates=None, contact_id=None):
    return write_profile(ctx, updates, contact_id, include_history=False)
