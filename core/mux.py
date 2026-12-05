"""Credit-limited multiplexing over an ordered duplex record stream."""

import asyncio
from contextlib import suppress
import json
import struct

from . import p3_types as p

STREAM_WINDOW_THRESHOLD = p.MUX_INIT_STREAM_WINDOW // 2
CONN_WINDOW_THRESHOLD = p.MUX_INIT_CONN_WINDOW // 4
STREAM_SLOT_WAIT_SEC = 5.0


class Stream:
    def __init__(self, mux, sid):
        self.mux, self.sid = mux, sid
        self.credit = self.remaining = p.MUX_INIT_STREAM_WINDOW
        self._unrefunded = 0
        self.queue = asyncio.Queue()
        self.headers = asyncio.get_running_loop().create_future()
        self.ended = self.closed = False
        self.task = None

    async def frame(self, kind, data=b""):
        await self.mux.frame(kind, self.sid, data)

    async def writable(self):
        while not self.closed and not min(self.credit, self.mux.credit):
            self.mux.changed.clear()
            await self.mux.changed.wait()
        if self.closed:
            raise ConnectionError("Stream closed")

    async def write(self, data):
        while data:
            await self.writable()
            size = min(len(data), self.credit, self.mux.credit, p.MUX_MAX_DATA_CHUNK)
            self.credit -= size
            self.mux.credit -= size
            await self.frame(p.MUX_DATA, data[:size])
            data = memoryview(data)[size:]

    async def read(self):
        if self.closed:
            raise ConnectionError("Stream closed")
        data = await self.queue.get()
        if self.closed:
            raise ConnectionError("Stream closed")
        if data is not None:
            self._unrefunded += len(data)
            await self.mux.refund(len(data))
            if not self.closed and (
                self._unrefunded >= STREAM_WINDOW_THRESHOLD
                or (self._unrefunded > 0 and self.remaining == 0)
            ):
                delta = self._unrefunded
                self._unrefunded = 0
                self.remaining += delta
                await self.frame(p.MUX_WINDOW, struct.pack(">I", delta))
        return data

    def stop(self):
        self.closed = True
        self.queue.put_nowait(None)
        if not self.headers.done():
            self.headers.set_result(None)
        self.mux.changed.set()

    async def release(self, cancel=False):
        if self.mux.streams.pop(self.sid, None) is None:
            return
        self.stop()
        if self.mux.closed:
            return
        unread = p.MUX_INIT_STREAM_WINDOW - self.remaining - self._unrefunded
        with suppress(ConnectionError):
            if cancel:
                await self.frame(p.MUX_CANCEL, b'{"reason":"closed"}')
            if unread > 0:
                await self.mux.refund(unread)


class MuxConnection:
    def __init__(self, send, dispatch=None):
        self.send, self.dispatch = send, dispatch
        self.streams = {}
        self.tasks = set()
        self.last = 0
        self.closed = False
        self.lock = asyncio.Lock()
        self.changed = asyncio.Event()
        self.credit = self.remaining = p.MUX_INIT_CONN_WINDOW
        self._unrefunded = 0

    async def frame(self, kind, sid, data):
        async with self.lock:
            if self.closed:
                raise ConnectionError("Tunnel closed")
            await self.send(p.encode_mux_frame(kind, sid, bytes(data)))

    async def refund(self, size):
        if size <= 0 or self.closed:
            return
        self._unrefunded += size
        if self._unrefunded >= CONN_WINDOW_THRESHOLD or (
            self._unrefunded > 0 and self.remaining <= CONN_WINDOW_THRESHOLD
        ):
            delta = self._unrefunded
            self._unrefunded = 0
            self.remaining += delta
            await self.frame(p.MUX_WINDOW, 0, struct.pack(">I", delta))

    def stream(self, sid):
        if self.closed or len(self.streams) >= p.MUX_MAX_STREAMS:
            raise ConnectionError("Tunnel unavailable")
        self.last = sid
        stream = self.streams[sid] = Stream(self, sid)
        return stream

    async def open(self, metadata):
        if not self.closed and len(self.streams) >= p.MUX_MAX_STREAMS:
            deadline = asyncio.get_running_loop().time() + STREAM_SLOT_WAIT_SEC
            while not self.closed and len(self.streams) >= p.MUX_MAX_STREAMS:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    break
                self.changed.clear()
                try:
                    await asyncio.wait_for(self.changed.wait(), remaining)
                except asyncio.TimeoutError:
                    break
        payload = p.jcs_bytes(metadata)
        stream = None
        try:
            async with self.lock:
                stream = self.stream(self.last + (2 if self.last else 1))
                await self.send(p.encode_mux_frame(p.MUX_OPEN, stream.sid, payload))
        except BaseException:
            if stream is not None:
                await stream.release()
            raise
        return stream

    async def serve(self, stream, metadata):
        try:
            await self.dispatch(stream, metadata)
        except ConnectionError:
            pass
        except Exception:
            if not stream.closed and not self.closed:
                with suppress(ConnectionError):
                    await stream.frame(p.MUX_RESET, b'{"code":500,"detail":"Request failed"}')
        finally:
            await stream.release()

    async def feed(self, raw):
        kind, sid, data = p.decode_mux_frame(raw)
        if kind in (p.MUX_PING, p.MUX_PONG) and sid == 0 and len(data) == 8:
            if kind == p.MUX_PING:
                await self.frame(p.MUX_PONG, 0, data)
            return
        if kind == p.MUX_OPEN and self.dispatch and sid % 2 and sid > self.last:
            if not self.closed and len(self.streams) >= p.MUX_MAX_STREAMS:
                self.last = sid
                await self.frame(p.MUX_RESET, sid, b'{"code":503,"detail":"Too many concurrent streams"}')
                return
            stream = self.stream(sid)
            stream.task = asyncio.create_task(self.serve(stream, json.loads(data)))
            self.tasks.add(stream.task)
            stream.task.add_done_callback(self.tasks.discard)
            return
        stream = self.streams.get(sid)
        if sid and not stream and sid <= self.last and sid % 2:
            if kind == p.MUX_DATA and 0 < len(data) <= min(self.remaining, p.MUX_MAX_DATA_CHUNK):
                self.remaining -= len(data)
                await self.refund(len(data))
            elif kind not in (
                (p.MUX_END, p.MUX_CANCEL, p.MUX_WINDOW, p.MUX_RESET)
                if self.dispatch
                else (p.MUX_HEADERS, p.MUX_END, p.MUX_CANCEL, p.MUX_WINDOW, p.MUX_RESET)
            ):
                raise ValueError("Invalid retired stream frame")
            return
        if kind == p.MUX_WINDOW and (not sid or stream):
            (delta,) = struct.unpack(">I", data)
            owner = stream or self
            limit = p.MUX_INIT_STREAM_WINDOW if stream else p.MUX_INIT_CONN_WINDOW
            if not 0 < delta <= limit - owner.credit:
                raise ValueError("Invalid window")
            owner.credit += delta
            self.changed.set()
        elif (
            stream
            and kind == p.MUX_DATA
            and not stream.ended
            and 0 < len(data) <= min(p.MUX_MAX_DATA_CHUNK, stream.remaining, self.remaining)
        ):
            self.remaining -= len(data)
            stream.remaining -= len(data)
            stream.queue.put_nowait(data)
        elif stream and kind == p.MUX_END and not data and not stream.ended:
            stream.ended = True
            stream.queue.put_nowait(None)
        elif stream and kind == p.MUX_HEADERS and not self.dispatch and not stream.headers.done():
            stream.headers.set_result(json.loads(data))
        elif stream and kind in (p.MUX_RESET, p.MUX_CANCEL):
            await stream.release()
            if stream.task:
                # Wake ASGI receive first; cancel handlers that never poll for disconnect.
                asyncio.get_running_loop().call_later(0.1, stream.task.cancel)
        else:
            raise ValueError("Invalid mux frame")

    async def close(self):
        self.closed = True
        for stream in self.streams.values():
            stream.stop()
        self.streams.clear()
        self.changed.set()
        if self.tasks:
            _, pending = await asyncio.wait(tuple(self.tasks), timeout=0.1)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
