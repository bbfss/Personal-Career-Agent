"""Gmail API 的邮件列表与发送工具。"""

import base64
from email.message import EmailMessage
from email.policy import SMTP
from urllib.parse import quote

from core.tools import ToolContext, ToolError, tool
from .._connector import MAIL_FIELDS, api, limit as page_size, parameters

PID = "gmail"
BASE = "https://gmail.googleapis.com/gmail/v1/users/me/messages"


@tool("gmail_list_messages", "列出 Gmail 邮件的主题、发件人及时间，可使用 Gmail 搜索语法。",
      parameters({"query": {"type": "string"}, "limit": {"type": "integer", "default": 10, "maximum": 20}}))
def list_messages(ctx: ToolContext, query: str = "", limit: int = 10) -> dict:
    params = {"maxResults": page_size(limit, 20)}
    if query:
        params["q"] = query
    response = api(ctx, PID, BASE, query=params)
    messages = []
    for item in response.get("messages", []):
        msg = api(ctx, PID, f"{BASE}/{quote(item['id'], safe='')}",
                  query={"format": "metadata", "fields": "id,threadId,snippet,payload(headers)"})
        headers = {h["name"].lower(): h["value"] for h in msg.get("payload", {}).get("headers", [])}
        messages.append({"id": msg["id"], "thread_id": msg.get("threadId"), "snippet": msg.get("snippet"),
                         **{key: headers.get(key) for key in ("from", "to", "subject", "date")}})
    return {"messages": messages, "next_page_token": response.get("nextPageToken")}


@tool("gmail_send_mail", "使用已连接的 Gmail 账号发送邮件。", parameters(MAIL_FIELDS, "to", "subject", "body"),
      writes=True)
def send_mail(ctx: ToolContext, to: str, subject: str, body: str) -> dict:
    if not to.strip():
        raise ToolError("请填写收件邮箱")
    message = EmailMessage(policy=SMTP)
    message["From"] = ctx.plugins.account_for(PID)
    message["To"] = to
    message["Subject"] = subject
    message.set_content(body)
    encoded = base64.urlsafe_b64encode(message.as_bytes()).decode()
    return api(ctx, PID, f"{BASE}/send", method="POST", body={"raw": encoded})
