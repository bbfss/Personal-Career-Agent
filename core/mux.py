"""Credit-limited multiplexing over an ordered duplex record stream."""

import asyncio
import json
import struct

from . import p3_types as p


class Stream:
    def __init__(self, mux, sid):
        self.mux, self.sid = mux, sid
        self.credit = self.remaining = p.MUX_INIT_STREAM_WINDOW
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
            self.remaining += len(data)
            await self.mux.refund(len(data))
            if not self.closed:
                await self.frame(p.MUX_WINDOW, struct.pack(">I", len(data)))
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
        if cancel:
            await self.frame(p.MUX_CANCEL, b'{"reason":"closed"}')
        await self.mux.refund(p.MUX_INIT_STREAM_WINDOW - self.remaining)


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

    async def frame(self, kind, sid, data):
        async with self.lock:
            if self.closed:
                raise ConnectionError("Tunnel closed")
            await self.send(p.encode_mux_frame(kind, sid, bytes(data)))

    async def refund(self, size):
        if size:
            self.remaining += size
            await self.frame(p.MUX_WINDOW, 0, struct.pack(">I", size))

    def stream(self, sid):
        if self.closed or len(self.streams) >= p.MUX_MAX_STREAMS:
            raise ConnectionError("Tunnel unavailable")
        self.last = sid
        stream = self.streams[sid] = Stream(self, sid)
        return stream

    async def open(self, metadata):
        stream = self.stream(self.last + (2 if self.last else 1))
        try:
            await stream.frame(p.MUX_OPEN, p.jcs_bytes(metadata))
        except BaseException:
            await stream.release()
            raise
        return stream

    async def serve(self, stream, metadata):
        try:
            await self.dispatch(stream, metadata)
        except ConnectionError:
            pass
        except Exception:
            if not stream.closed:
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
            elif kind not in (p.MUX_END, p.MUX_CANCEL, p.MUX_WINDOW, p.MUX_RESET):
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
        if self.tasks:
            _, pending = await asyncio.wait(tuple(self.tasks), timeout=0.1)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
