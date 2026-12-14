"""Remote Play session for the dashboard (server/playstation.js starts it).

Runs pyremoteplay (in the venv at .state/ps4-venv) against one paired PS4:
- the first stdin line is JSON: {"host", "hostId", "accountId", "registKey", "rpKey"};
- later stdin lines are commands: {"button": "cross"}, {"stick": "left", "x": 0, "y": -1, "ms": 250},
  {"standby": true}, {"stop": true};
- stdout carries messages, each a type byte, a 4-byte big-endian length and the payload:
  b"J" a JPEG of the screen (at most FPS a second), b"S" a JSON status ({"state": "ready" | "stopped", "error"}).
"""
import asyncio
import json
import logging
import struct
import sys
import threading
import time
from fractions import Fraction

import av
from pyremoteplay.controller import Controller
from pyremoteplay.receiver import AVReceiver
from pyremoteplay.session import Session

FPS = 12
OUT = sys.stdout.buffer
OUT_LOCK = threading.Lock()
logging.basicConfig(stream=sys.stderr, level=logging.WARNING, format="ps4remote: %(name)s: %(message)s")


def emit(kind: bytes, payload: bytes):
    with OUT_LOCK:
        try:
            OUT.write(kind + struct.pack(">I", len(payload)) + payload)
            OUT.flush()
        except (BrokenPipeError, ValueError):
            pass


def status(**fields):
    emit(b"S", json.dumps(fields).encode())


class JpegReceiver(AVReceiver):
    """Decodes the H.264 stream and sends every few frames on as a JPEG."""

    def __init__(self):
        super().__init__()
        self.video_format = "yuvj420p"
        self._encoder = None
        self._last = 0.0

    def _get_video_codec(self):
        # pyremoteplay's own setup uses PyAV < 13 flag names.
        dec = av.CodecContext.create(self._session.codec, "r")
        dec.flags |= av.codec.context.Flags.low_delay
        dec.flags2 |= av.codec.context.Flags2.fast
        dec.thread_type = "AUTO"
        dec.open()
        self._video_decoder = dec

    def handle_video(self, frame: av.VideoFrame):
        # An exception here would end pyremoteplay's AV thread (and the picture) for good.
        try:
            self._jpeg(frame)
        except Exception as e:  # pylint: disable=broad-except
            logging.getLogger("jpeg").warning("%s", e)

    def _jpeg(self, frame: av.VideoFrame):
        now = time.monotonic()
        if now - self._last < 1 / FPS:
            return
        self._last = now
        if self._encoder is None or self._encoder.width != frame.width:
            enc = av.CodecContext.create("mjpeg", "w")
            enc.width, enc.height = frame.width, frame.height
            enc.pix_fmt = "yuvj420p"
            enc.time_base = Fraction(1, 30)
            enc.flags |= av.codec.context.Flags.qscale
            enc.global_quality = 4 * 118  # FF_QP2LAMBDA
            enc.open()
            self._encoder = enc
        frame.pts = None
        for packet in self._encoder.encode(frame):
            emit(b"J", bytes(packet))

    def _get_audio_codec(self, header: bytes):
        pass  # no sound in the dashboard (and its resampler setup fails on PyAV >= 13)

    def handle_audio(self, frame):
        pass

    def handle_audio_data(self, buf: bytes):
        pass  # no sound in the dashboard


async def main():
    conf = json.loads(sys.stdin.readline())
    profile = {
        "id": conf["accountId"],
        "hosts": {conf["hostId"]: {"type": "PS4", "data": {"RegistKey": conf["registKey"], "RP-Key": conf["rpKey"]}}},
    }
    loop = asyncio.get_running_loop()
    session = Session(conf["host"], profile, loop=loop, receiver=JpegReceiver(), resolution="720p", fps="low", quality="default")
    controller = Controller()
    controller.connect(session)
    done = asyncio.Event()
    session.events.on("stop", lambda: loop.call_soon_threadsafe(done.set))

    if not await session.start(wakeup=False):
        status(state="stopped", error=session.error or "could not start Remote Play")
        return
    await session.async_wait()
    controller.start()
    status(state="ready")

    async def run(cmd: dict):
        try:
            if "button" in cmd:
                await controller.async_button(cmd["button"], cmd.get("action", "tap"), delay=0.1)
            elif "stick" in cmd:
                controller.stick(cmd["stick"], point=(float(cmd.get("x", 0)), float(cmd.get("y", 0))))
                await asyncio.sleep(min(float(cmd.get("ms", 250)), 2000) / 1000)
                controller.stick(cmd["stick"], point=(0.0, 0.0))
            elif cmd.get("standby"):
                await session.async_standby()
            elif cmd.get("stop"):
                session.stop()
        except Exception as e:  # pylint: disable=broad-except
            logging.getLogger("command").warning("%s: %s", cmd, e)

    def read_stdin():
        for line in sys.stdin:
            try:
                cmd = json.loads(line)
            except ValueError:
                continue
            asyncio.run_coroutine_threadsafe(run(cmd), loop)
        loop.call_soon_threadsafe(done.set)  # the dashboard went away

    threading.Thread(target=read_stdin, daemon=True).start()
    await done.wait()
    controller.stop()
    if not session.is_stopped:
        session.stop()
    status(state="stopped", error=session.disconnect_reason or session.error or "")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as e:  # pylint: disable=broad-except
        status(state="stopped", error=str(e))
        raise
