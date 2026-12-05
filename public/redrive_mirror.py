#!/usr/bin/env python3
"""
redrive_mirror.py — share the signal you're feeling

Mirrors a T-code stream you produce locally (VRChat → OSCgoesZAP, FunnerGen, a
funscript player, anything that talks to ReStim) up through a ReDrive room so
every rider feels the *same* signal — while you keep feeling it yourself.

It runs a tiny local WebSocket server. Point your producer's ReStim address at
this proxy instead of ReStim; the proxy tees every frame two ways:

    your producer ──▶  redrive_mirror.py  ──┬─▶  your local ReStim  (you feel it)
    (ReStim URL set to     :12345            └─▶  ReDrive room       (riders feel it)
     ws://localhost:12345/tcode)

Quick start
-----------
  1. Create a room on redrive.estimstation.com. The driver page URL holds your
     CODE and key:  .../room/<CODE>?key=<KEY>
  2. Install the one dependency:   pip install websockets
  3. Run it:   python redrive_mirror.py <CODE> --key <KEY>
  4. In your producer, set the ReStim/T-code URL to  ws://localhost:12345/tcode
     (OSCgoesZAP: set RESTIM_URL / the ReStim address field. FunnerGen: same.)
  5. Riders join the room as usual (browser page or redrive_bridge.py).

While this proxy is connected, the room's built-in engine (patterns/touch/
controls) is suppressed — your external stream is the single source of truth.
Hit STOP on the ReDrive driver page for an instant hard kill on every rider.

Options
-------
  --key KEY      room driver key (required — from the driver page URL)
  --server URL   ReDrive server origin   (default: wss://redrive.estimstation.com)
  --restim URL   your local ReStim       (default: ws://localhost:12346/tcode)
  --listen PORT  local port this proxy serves (default: 12345)
  --verbose      print every T-code frame

Safety
------
Riders own their own ReStim power dial and their own STOP. You own the driver
STOP. The server also clamps every frame to valid ranges before relaying.
"""
import argparse
import asyncio
import json
import sys

try:
    import websockets
except ImportError:
    sys.exit("Missing dependency.  Install it with:  pip install websockets")


def _drop_oldest_put(q: "asyncio.Queue[str]", item: str) -> None:
    """Bounded hand-off: under back-pressure keep the newest frame."""
    if q.full():
        try:
            q.get_nowait()
        except Exception:
            pass
    try:
        q.put_nowait(item)
    except Exception:
        pass


async def _run(listen_port: int, restim_url: str, relay_url: str,
               verbose: bool) -> None:
    restim_q: "asyncio.Queue[str]" = asyncio.Queue(maxsize=64)
    relay_q:  "asyncio.Queue[str]" = asyncio.Queue(maxsize=64)

    # ── Producer-facing server: accept T-code, tee to both sinks ──────────────
    async def handle_producer(ws, *_):
        print("[local]  producer connected")
        try:
            async for raw in ws:
                msg = raw.decode("utf-8", "ignore") if isinstance(raw, (bytes, bytearray)) else raw
                if not msg:
                    continue
                # Pass control frames (ping/JSON) to ReStim only; never relay.
                if msg[:1] == "{":
                    _drop_oldest_put(restim_q, msg)
                    continue
                if verbose:
                    print("   ", msg)
                _drop_oldest_put(restim_q, msg)
                _drop_oldest_put(relay_q, msg)
        except Exception as e:
            print(f"[local]  producer disconnected ({e})")

    # ── Local ReStim sink (so you keep feeling your own signal) ───────────────
    async def pump_restim() -> None:
        backoff = 1.0
        while True:
            try:
                async with websockets.connect(restim_url) as ws:
                    print(f"[restim] connected  ·  {restim_url}")
                    backoff = 1.0
                    while True:
                        await ws.send(await restim_q.get())
            except Exception as e:
                print(f"[restim] not reachable ({e}); retrying in {backoff:.0f}s")
                print("         → is ReStim running with its WebSocket server up?")
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.5, 10.0)

    # ── ReDrive room ingress (so riders feel it too) ──────────────────────────
    async def pump_relay() -> None:
        backoff = 1.0
        while True:
            try:
                async with websockets.connect(relay_url, max_size=2 ** 20) as ws:
                    print("[relay]  connected  ·  room ingress")
                    backoff = 1.0

                    async def send_loop():
                        while True:
                            await ws.send(await relay_q.get())

                    async def recv_loop():
                        async for raw in ws:
                            msg = raw.decode("utf-8", "ignore") if isinstance(raw, (bytes, bytearray)) else raw
                            if msg[:1] == "{":
                                try:
                                    if json.loads(msg).get("type") == "ping":
                                        await ws.send('{"type":"pong"}')
                                except ValueError:
                                    pass

                    await asyncio.gather(send_loop(), recv_loop())
            except Exception as e:
                if getattr(e, "code", None) == 4403:
                    sys.exit("[relay]  rejected: invalid driver key. "
                             "Copy CODE and --key from the driver page URL.")
                print(f"[relay]  disconnected ({e}); retrying in {backoff:.0f}s")
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.5, 15.0)

    async with websockets.serve(handle_producer, "127.0.0.1", listen_port,
                                max_size=2 ** 20):
        print(f"[local]  serving on  ws://localhost:{listen_port}/tcode")
        await asyncio.gather(pump_restim(), pump_relay())


def main() -> None:
    p = argparse.ArgumentParser(
        description="Mirror a locally-produced T-code stream to a ReDrive room.")
    p.add_argument("room", help="ReDrive room code (e.g. ABCD1234)")
    p.add_argument("--key", required=True,
                   help="room driver key (from the driver page URL ?key=…)")
    p.add_argument("--server", default="wss://redrive.estimstation.com",
                   help="ReDrive server origin (default: %(default)s)")
    p.add_argument("--restim", default="ws://localhost:12346/tcode",
                   help="your local ReStim T-code socket (default: %(default)s)")
    p.add_argument("--listen", type=int, default=12345,
                   help="local port this proxy serves (default: %(default)s)")
    p.add_argument("--verbose", action="store_true", help="print every T-code frame")
    a = p.parse_args()

    code = a.room.strip().upper()
    server = a.server.rstrip("/")
    relay_url = f"{server}/room/{code}/tcode-in?key={a.key}"

    bar = "─" * 64
    print(bar)
    print(f"  ReDrive mirror  ·  room {code}")
    print(f"    your producer → ws://localhost:{a.listen}/tcode → "
          f"ReStim + this room")
    print("  Point your producer's ReStim URL at the local port above.")
    print("  STOP on the driver page kills every rider instantly.  Ctrl-C to stop.")
    print(bar)
    try:
        asyncio.run(_run(a.listen, a.restim, relay_url, a.verbose))
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
