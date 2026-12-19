"""桌面端一体机统一 Python 宿主：支持 agent（AI 服务端）与 remote（纯遥控端）双模式、
跨进程文件锁、stdin 控制管道优雅停服（含 EOF 崩溃自清理）以及打包构建自检。

用法：
  python -m core.host --mode agent --host 127.0.0.1 --port 8787
  python -m core.host --mode remote --host 127.0.0.1 --port 8787
  python -m core.host --mode remote --check
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import signal
import sys
import threading
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from types import SimpleNamespace
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse

from . import agent_loop, updater
from .access import DeviceAccess, authorize, router as access_router
from .connector import Connector, ManagedFleet, router as connector_router
from .store import Store

log = logging.getLogger(__name__)
HostMode = Literal["agent", "remote"]
HEARTBEAT = 15.0


class LockBusyError(RuntimeError):
    """目标设备目录或工作区已被另一个 ServiceAgent 进程占用。"""

    def __init__(self, path: Path, detail: str = "") -> None:
        self.path = path
        msg = f"数据目录已被其他实例占用：{path}"
        if detail:
            msg += f"（{detail}）"
        super().__init__(msg)


class ProcessLock:
    """跨平台排他文件锁（POSIX flock / Windows msvcrt.locking），进程崩溃后 OS 自动释放。"""

    def __init__(self, path: Path, *, meta: dict | None = None) -> None:
        self.path = path
        self.meta = meta or {}
        self._fd: int | None = None

    def acquire(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            self._lock_fd(fd)
        except OSError:
            info = ""
            try:
                raw = os.pread(fd, 512, 0).decode("utf-8", errors="ignore").strip() if hasattr(os, "pread") else ""
                if raw:
                    info = raw
            except OSError:
                pass
            os.close(fd)
            raise LockBusyError(self.path, info) from None
        payload = json.dumps({"pid": os.getpid(), **self.meta}, ensure_ascii=False).encode("utf-8")
        try:
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, os.SEEK_SET)
            os.write(fd, payload)
        except OSError:
            pass
        self._fd = fd

    def release(self) -> None:
        if self._fd is None:
            return
        fd, self._fd = self._fd, None
        with suppress(OSError):
            self._unlock_fd(fd)
        with suppress(OSError):
            os.close(fd)

    def __enter__(self) -> "ProcessLock":
        self.acquire()
        return self

    def __exit__(self, *_exc) -> None:
        self.release()

    @staticmethod
    def _lock_fd(fd: int) -> None:
        if os.name == "nt":
            import msvcrt

            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    @staticmethod
    def _unlock_fd(fd: int) -> None:
        if os.name == "nt":
            import msvcrt

            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_UN)


def resolve_device_dir() -> Path:
    if os.environ.get("PCA_DEVICE_DIR"):
        return Path(os.environ["PCA_DEVICE_DIR"]).resolve()
    ws = Path(os.environ.get("PCA_WORKSPACE") or "workspace").resolve()
    return (ws / ".device").resolve()


def _sse_format(event: dict) -> str:
    data = json.dumps(event, ensure_ascii=False, default=str)
    return f"id: {event['epoch']}:{event['seq']}\ndata: {data}\n\n"


def create_remote_app() -> FastAPI:
    """轻量遥控模式 FastAPI 应用：共用同一设备密钥与账号连接，不开工作区/数据库/外部渠道，拒接入站隧道。"""
    S = SimpleNamespace(
        ws=None,
        store=None,
        access=None,
        fleet=None,
        connector=None,
        channels=None,
        debouncer=None,
        remote_only=True,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        device_dir = resolve_device_dir()
        S.access = DeviceAccess(device_dir)
        S.store = Store(":memory:")
        S.fleet = ManagedFleet(device_dir / "fleet.sqlite3")
        S.connector = Connector(app, S)
        try:
            S.connector.start()
            yield
        finally:
            await S.connector.close()

    app = FastAPI(title="ServiceAgent Remote Host", version=updater.VERSION, lifespan=lifespan)
    app.state.pca = S

    allowed_origins = [
        o.strip()
        for o in os.environ.get("PCA_CORS_ORIGINS", "").split(",")
        if o.strip()
    ]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins,
        allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$",
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-PCA-Route-Kind", "X-PCA-Unconfirmed-Mutation"],
    )

    @app.middleware("http")
    async def access_middleware(request: Request, call_next):
        origin = request.headers.get("origin")
        request.state.trusted_origin = (
            not origin
            or origin == str(request.base_url).rstrip("/")
            or origin.startswith(("http://127.0.0.1:", "http://localhost:", "http://[::1]:"))
            or origin in allowed_origins
        )
        if request.method != "OPTIONS":
            try:
                authorize(request)
            except HTTPException as exc:
                return JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
        return await call_next(request)

    app.include_router(access_router)
    app.include_router(connector_router)

    @app.get("/api/health")
    def health():
        return {
            "ok": True,
            "mode": "remote",
            "version": app.version,
            "llm": False,
            "amap": False,
            "workspace": None,
        }

    @app.get("/api/events")
    async def events(request: Request):
        loop, changed = asyncio.get_running_loop(), asyncio.Event()
        since = request.headers.get("last-event-id") or request.query_params.get("since")
        initial = S.store.event_cursor() if since is None else since

        async def stream():
            cursor = initial
            unsubscribe = S.store.subscribe(lambda _: loop.call_soon_threadsafe(changed.set))
            try:
                yield ": connected\n\n"
                while not await request.is_disconnected():
                    changed.clear()
                    batch = S.store.events_since(cursor)
                    for event in batch:
                        yield _sse_format(event)
                        cursor = f"{event['epoch']}:{event['seq']}"
                    try:
                        await asyncio.wait_for(changed.wait(), HEARTBEAT)
                    except asyncio.TimeoutError:
                        yield ": ping\n\n"
            finally:
                unsubscribe()

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    return app


def prepare_graceful_stop(app: FastAPI, *, drain_timeout: float = 15.0) -> None:
    """优雅停服前置收尾：停止外部渠道入站接收，等待正在进行的回复排空并将未触发防抖消息落盘。"""
    state = getattr(app.state, "pca", None)
    if state is None:
        return
    channels = getattr(state, "channels", None)
    if channels is not None and hasattr(channels, "stop_receiving"):
        with suppress(Exception):
            channels.stop_receiving()
    debouncer = getattr(state, "debouncer", None)
    store = getattr(state, "store", None)
    if debouncer is not None and store is not None and not getattr(state, "remote_only", False):
        upd = getattr(state, "updater", None)
        drain_folder = getattr(upd, "folder", None) or (resolve_device_dir() / "update")
        drain_path = Path(drain_folder) / "drain_state.json"
        try:
            debouncer.drain(store, agent_loop.active_turn_count, drain_path, timeout=drain_timeout)
        except TimeoutError:
            log.warning("优雅停服排空超时（%.1fs），继续关闭服务", drain_timeout)
        except Exception:
            log.warning("优雅停服排空异常", exc_info=True)


def _emit_ready(event: dict) -> None:
    try:
        sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except OSError:
        pass


def _detach_stdin_control_stream():
    """将父进程控制管道从标准输入 fd 0 / Win32 STD_INPUT_HANDLE 剥离到私有不可继承 fd。

    Windows 上若读线程阻塞在同步匿名管道（stdin），后续任何未显式指定 stdin=DEVNULL 的子进程
    （如 Git for Windows 的 git.exe）都会继承该管道并在初始化时与主进程读锁死锁。
    将控制管道 dup 到不可继承 fd 并把 fd 0 / STD_INPUT_HANDLE 重定向到 os.devnull 后，
    所有子进程天然隔离，同时父进程写入 stop 或崩溃关闭管道（EOF）仍能即时触发停服。
    """
    try:
        orig_fd = sys.stdin.fileno()
    except (AttributeError, OSError, ValueError):
        return sys.stdin
    try:
        ctrl_fd = os.dup(orig_fd)
    except OSError:
        return sys.stdin
    with suppress(OSError):
        os.set_inheritable(ctrl_fd, False)
    try:
        devnull_fd = os.open(os.devnull, os.O_RDONLY)
        try:
            os.dup2(devnull_fd, orig_fd)
        finally:
            if devnull_fd != orig_fd:
                with suppress(OSError):
                    os.close(devnull_fd)
        if os.name == "nt":
            try:
                import ctypes
                import msvcrt

                kernel32 = ctypes.windll.kernel32
                kernel32.SetStdHandle.argtypes = [ctypes.c_ulong, ctypes.c_void_p]
                kernel32.SetStdHandle.restype = ctypes.c_int
                # STD_INPUT_HANDLE = (DWORD)-10 = 0xFFFFFFF6
                kernel32.SetStdHandle(0xFFFFFFF6, ctypes.c_void_p(msvcrt.get_osfhandle(orig_fd)))
            except Exception:
                pass
    except OSError:
        # devnull 重定向失败时仍使用私有 ctrl_fd，确保控制管道可正常读取
        pass
    return os.fdopen(ctrl_fd, "r", encoding="utf-8", errors="replace")


def _watch_stdin_control(on_stop) -> threading.Thread:
    """监听父进程（Electron）通过 stdin 发送的 JSON 控制指令；管道 EOF（父进程异常退出）时自动触发停服。"""
    stream = _detach_stdin_control_stream()

    def reader() -> None:
        stopped = False
        try:
            for line in stream:
                text = line.strip()
                if not text:
                    continue
                try:
                    msg = json.loads(text)
                except ValueError:
                    continue
                if isinstance(msg, dict) and msg.get("cmd") == "stop":
                    stopped = True
                    on_stop("stdin_stop")
                    return
        except Exception:
            pass
        finally:
            if stream is not sys.stdin:
                with suppress(OSError):
                    stream.close()
        if not stopped:
            # stdin EOF -> 父进程已退出，立即收尾防止孤儿进程
            on_stop("stdin_eof")

    t = threading.Thread(target=reader, name="pca-stdin-control", daemon=True)
    t.start()
    return t


def run_host(
    *,
    mode: HostMode,
    host: str = "127.0.0.1",
    port: int = 8787,
    watch_stdin: bool = False,
    drain_timeout: float = 15.0,
) -> int:
    import uvicorn

    os.environ["PCA_BIND_HOST"] = host
    os.environ["PORT"] = str(port)
    device_dir = resolve_device_dir()
    locks: list[ProcessLock] = [ProcessLock(device_dir / ".host.lock", meta={"mode": mode, "port": port})]
    if mode == "agent":
        ws_root = Path(os.environ.get("PCA_WORKSPACE") or "workspace").resolve()
        locks.append(ProcessLock(ws_root / ".agent.lock", meta={"mode": mode, "port": port}))

    acquired: list[ProcessLock] = []
    try:
        for lk in locks:
            lk.acquire()
            acquired.append(lk)
    except LockBusyError as exc:
        for lk in reversed(acquired):
            lk.release()
        _emit_ready({"event": "error", "code": "LOCK_BUSY", "message": str(exc)})
        return 2

    try:
        if mode == "remote":
            app = create_remote_app()
        else:
            from .server import create_app

            app = create_app()

        config = uvicorn.Config(
            app,
            host=host,
            port=port,
            log_level=os.environ.get("PCA_LOG_LEVEL", "warning"),
            timeout_graceful_shutdown=3,
        )
        server = uvicorn.Server(config)
        stop_once = threading.Event()

        def request_stop(reason: str) -> None:
            if stop_once.is_set():
                return
            stop_once.set()
            log.info("Host shutting down (%s)", reason)
            prepare_graceful_stop(app, drain_timeout=drain_timeout)
            server.should_exit = True

        # Hook startup readiness notification right after server binds
        orig_startup = server.startup

        async def startup_with_ready(sockets=None):
            await orig_startup(sockets=sockets)
            if server.started:
                bound_port = port
                for s in getattr(server, "servers", []) or []:
                    for sock in getattr(s, "sockets", []) or []:
                        with suppress(OSError, IndexError, TypeError):
                            bound_port = sock.getsockname()[1]
                            break
                state = getattr(app.state, "pca", None)
                access = getattr(state, "access", None)
                _emit_ready(
                    {
                        "event": "ready",
                        "mode": mode,
                        "host": host,
                        "port": bound_port,
                        "device_id": getattr(access, "device_id", None),
                        "name": getattr(access, "name", None),
                    }
                )

        server.startup = startup_with_ready

        if watch_stdin:
            _watch_stdin_control(request_stop)

        def _sig_handler(_signum, _frame):
            threading.Thread(target=request_stop, args=("signal",), daemon=True).start()

        for sig in (signal.SIGINT, signal.SIGTERM):
            with suppress(ValueError, OSError, AttributeError):
                signal.signal(sig, _sig_handler)

        server.run()
        return 0
    finally:
        for lk in reversed(acquired):
            lk.release()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ServiceAgent unified Python host")
    parser.add_argument("--mode", choices=("agent", "remote"), default="agent")
    parser.add_argument("--host", default=os.environ.get("PCA_BIND_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8787")))
    parser.add_argument("--watch-stdin", action="store_true", help="Listen on stdin for stop JSON and exit on EOF")
    parser.add_argument("--check", action="store_true", help="Verify bundled imports and app construction then exit")
    args = parser.parse_args(argv)
    if args.check:
        if args.mode == "remote":
            create_remote_app()
        else:
            from .server import create_app

            create_app()
        _emit_ready({"event": "check_ok", "mode": args.mode})
        return 0
    return run_host(mode=args.mode, host=args.host, port=args.port, watch_stdin=args.watch_stdin)


if __name__ == "__main__":
    raise SystemExit(main())
