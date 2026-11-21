"""MCP 测试服务器，记录当前会话调用次数以验证连接复用。"""

import os
from typing import TypedDict

from mcp.server.fastmcp import FastMCP

server = FastMCP("echo")
calls = 0


class Reply(TypedDict):
    echo: str
    calls: int
    pid: int


@server.tool(annotations={"readOnlyHint": True})
def echo(message: str) -> Reply:
    """Return the given message."""
    global calls
    calls += 1
    return {"echo": f"{os.environ.get('ECHO_PREFIX', '')}{message}", "calls": calls, "pid": os.getpid()}


if __name__ == "__main__":
    server.run()
