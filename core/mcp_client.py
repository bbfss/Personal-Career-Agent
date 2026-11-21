"""MCP SDK 会话。启用期间复用同一个 stdio 或 Streamable HTTP 连接。"""

from __future__ import annotations

from datetime import timedelta
from os import devnull

import anyio
from anyio.from_thread import start_blocking_portal
from mcp import ClientSession, StdioServerParameters, types
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client

TIMEOUT = 8


def error_detail(error: Exception) -> str:
    while isinstance(error, ExceptionGroup) and error.exceptions:
        error = error.exceptions[0]
    if isinstance(error, TimeoutError):
        return "连接或响应超时"
    return str(error) or type(error).__name__


class MCPClient:
    def __init__(self, config: dict):
        self.config = config
        self.session = None
        self._portal_scope = start_blocking_portal()
        self._portal = self._portal_scope.__enter__()
        try:
            self._task, self.tools = self._portal.start_task(self._serve)
        except BaseException:
            self._portal_scope.__exit__(None, None, None)
            raise

    async def _serve(self, *, task_status):
        config = self.config
        with open(devnull, "w") as sink:
            if config["transport"] == "stdio":
                transport = stdio_client(StdioServerParameters(
                    command=config["command"], args=config.get("args", []), env=config.get("env")), errlog=sink)
            else:
                transport = streamable_http_client(config["url"])
            async with transport as (read, write, *_):
                async with ClientSession(read, write, read_timeout_seconds=timedelta(seconds=TIMEOUT)) as session:
                    self.session = session
                    with anyio.fail_after(TIMEOUT):
                        await session.initialize()
                        result = await session.list_tools()
                        tools = list(result.tools)
                        while result.nextCursor:
                            result = await session.list_tools(
                                params=types.PaginatedRequestParams(cursor=result.nextCursor))
                            tools.extend(result.tools)
                    self._stop = anyio.Event()
                    task_status.started(tools)
                    await self._stop.wait()

    def call(self, name: str, arguments: dict) -> types.CallToolResult:
        if self._task.done():
            self._task.result()
            raise ConnectionError("MCP 会话已关闭")
        return self._portal.call(self.session.call_tool, name, arguments)

    def close(self) -> None:
        try:
            if not self._task.done():
                self._portal.call(self._stop.set)
            self._task.result(timeout=TIMEOUT)
        except Exception:
            self._task.cancel()
        finally:
            self._portal_scope.__exit__(None, None, None)
