"""Upstox Market Data Feed V3 single-connection WebSocket manager (LTPC mode, active chart only)."""
import json
import queue
import struct
import threading
import time
import uuid

import requests
import websocket

UPSTOX_WS_AUTH_URL = "https://api.upstox.com/v3/feed/market-data-feed/authorize"


# ---------- Zero-dependency Protobuf Wire Decoder for MarketDataFeedV3 ----------
def _read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    val = 0
    shift = 0
    n = len(buf)
    while pos < n:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7
    raise ValueError("Truncated varint")


def _iter_fields(buf: bytes):
    pos = 0
    n = len(buf)
    while pos < n:
        tag, pos = _read_varint(buf, pos)
        field_no = tag >> 3
        wire_type = tag & 0x07
        if wire_type == 0:
            val, pos = _read_varint(buf, pos)
            yield field_no, wire_type, val
        elif wire_type == 1:
            if pos + 8 > n:
                break
            yield field_no, wire_type, buf[pos:pos + 8]
            pos += 8
        elif wire_type == 2:
            ln, pos = _read_varint(buf, pos)
            if pos + ln > n:
                break
            yield field_no, wire_type, buf[pos:pos + ln]
            pos += ln
        elif wire_type == 5:
            if pos + 4 > n:
                break
            yield field_no, wire_type, buf[pos:pos + 4]
            pos += 4
        else:
            break


def _decode_ltpc(buf: bytes) -> dict:
    out: dict = {}
    for fno, wtype, val in _iter_fields(buf):
        if fno == 1 and wtype == 1:
            out["ltp"] = struct.unpack("<d", val)[0]
        elif fno == 2 and wtype == 0:
            out["ltt"] = int(val)
        elif fno == 3 and wtype == 0:
            out["ltq"] = int(val)
        elif fno == 4 and wtype == 1:
            out["cp"] = struct.unpack("<d", val)[0]
    return out


def _extract_ltpc_from_subfeed(buf: bytes) -> dict:
    for fno, wtype, val in _iter_fields(buf):
        if fno == 1 and wtype == 2:
            return _decode_ltpc(val)
    return {}


def _decode_feed(buf: bytes) -> dict:
    for fno, wtype, val in _iter_fields(buf):
        if fno == 1 and wtype == 2:
            return _decode_ltpc(val)
        if fno == 2 and wtype == 2:
            for s_no, s_wt, s_val in _iter_fields(val):
                if s_no in (1, 2) and s_wt == 2:
                    ltpc = _extract_ltpc_from_subfeed(s_val)
                    if ltpc:
                        return ltpc
        if fno == 3 and wtype == 2:
            ltpc = _extract_ltpc_from_subfeed(val)
            if ltpc:
                return ltpc
    return {}


def decode_feed_response(payload: bytes) -> tuple[int, int, dict[str, dict]]:
    """Decode Upstox MarketDataFeedV3 binary FeedResponse -> (type, current_ts_ms, {key: ltpc})."""
    feed_type = 0
    current_ts = 0
    feeds: dict[str, dict] = {}
    for fno, wtype, val in _iter_fields(payload):
        if fno == 1 and wtype == 0:
            feed_type = int(val)
        elif fno == 2 and wtype == 2:
            k = ""
            v: dict = {}
            for m_no, m_wt, m_val in _iter_fields(val):
                if m_no == 1 and m_wt == 2:
                    k = m_val.decode("utf-8", errors="ignore")
                elif m_no == 2 and m_wt == 2:
                    v = _decode_feed(m_val)
            if k and v and "ltp" in v:
                feeds[k] = v
        elif fno == 3 and wtype == 0:
            current_ts = int(val)
    return feed_type, current_ts, feeds


# ---------- Single-Connection Chart LTPC Feed Manager ----------
class UpstoxChartFeed:
    """Keeps at most 1 Upstox WebSocket connection and subscribes only to the active chart symbol (LTPC)."""

    def __init__(self, on_tick=None):
        self._lock = threading.Lock()
        self._on_tick = on_tick
        self._mode = "mock"
        self._token = ""
        self._enabled = True

        self._desired_sym: str | None = None
        self._desired_key: str | None = None
        self._subscribed_key: str | None = None
        self._key_to_sym: dict[str, str] = {}

        self._ws: websocket.WebSocketApp | None = None
        self._ws_connected = False
        self._worker: threading.Thread | None = None
        self._mock_worker: threading.Thread | None = None
        self._stop_flag = False
        self._idle_deadline = 0.0

        self._status = "idle"
        self._error: str | None = None
        self._last_tick: dict[str, dict] = {}
        self._clients: dict[int, tuple[str, queue.Queue]] = {}
        self._client_seq = 0
        self._get_mock_px = None

    def configure(self, mode: str, token: str, enabled: bool, mock_price_fn=None):
        with self._lock:
            changed_auth = (mode != self._mode or token.strip() != self._token or bool(enabled) != self._enabled)
            self._mode = mode
            self._token = token.strip()
            self._enabled = bool(enabled)
            self._get_mock_px = mock_price_fn
            if not self._enabled and self._mode == "upstox":
                self._status = "paused"
            elif self._mode == "mock":
                self._status = "mock" if self._clients else "idle"
            if changed_auth:
                self._error = None
                self._close_ws_locked()
        self._broadcast_status()
        if changed_auth:
            with self._lock:
                has_clients = bool(self._clients)
            if has_clients:
                self._ensure_running()

    def status_snapshot(self) -> dict:
        with self._lock:
            return {
                "status": self._status,
                "mode": self._mode,
                "symbol": self._desired_sym,
                "instrument_key": self._desired_key if self._subscribed_key else None,
                "clients": len(self._clients),
                "error": self._error,
            }

    def add_client(self, sym: str, inst_key: str) -> tuple[int, queue.Queue]:
        sym = sym.upper()
        q: queue.Queue = queue.Queue(maxsize=64)
        old_key = None
        new_sub = False
        with self._lock:
            self._client_seq += 1
            cid = self._client_seq
            self._clients[cid] = (sym, q)
            self._idle_deadline = 0.0
            self._key_to_sym[inst_key] = sym
            if self._desired_key != inst_key:
                old_key = self._subscribed_key
                self._desired_sym = sym
                self._desired_key = inst_key
                new_sub = True
            snap = {
                "status": self._status,
                "mode": self._mode,
                "symbol": self._desired_sym,
                "instrument_key": self._desired_key,
                "error": self._error,
            }
            cached = self._last_tick.get(sym)
        q.put(("ws_status", snap))
        if cached:
            q.put(("tick", cached))
        if new_sub:
            self._switch_subscription(old_key, inst_key)
        self._ensure_running()
        return cid, q

    def remove_client(self, cid: int):
        with self._lock:
            self._clients.pop(cid, None)
            if not self._clients:
                self._idle_deadline = time.monotonic() + 5.0

    def _broadcast_status(self):
        snap = self.status_snapshot()
        with self._lock:
            targets = list(self._clients.values())
        for _, q in targets:
            self._push_q(q, ("ws_status", snap))

    def _broadcast_tick(self, sym: str, tick: dict):
        with self._lock:
            targets = [q for s, q in self._clients.values() if s == sym]
        for q in targets:
            self._push_q(q, ("tick", tick))

    @staticmethod
    def _push_q(q: queue.Queue, item):
        try:
            q.put_nowait(item)
        except queue.Full:
            try:
                q.get_nowait()
                q.put_nowait(item)
            except Exception:
                pass

    def _send_ctrl(self, ws, method: str, inst_key: str):
        if not ws or not inst_key:
            return
        frame = json.dumps({
            "guid": uuid.uuid4().hex[:16],
            "method": method,
            "data": {"mode": "ltpc", "instrumentKeys": [inst_key]},
        }).encode("utf-8")
        ws.send(frame, opcode=websocket.ABNF.OPCODE_BINARY)

    def _switch_subscription(self, old_key: str | None, new_key: str):
        with self._lock:
            ws = self._ws if self._ws_connected else None
            subbed = self._subscribed_key
        if not ws:
            return
        try:
            target_old = old_key or subbed
            if target_old and target_old != new_key:
                self._send_ctrl(ws, "unsub", target_old)
            self._send_ctrl(ws, "sub", new_key)
            with self._lock:
                self._subscribed_key = new_key
            self._broadcast_status()
        except Exception:
            pass

    def _close_ws_locked(self):
        ws = self._ws
        subbed = self._subscribed_key
        self._ws = None
        self._ws_connected = False
        self._subscribed_key = None
        if ws:
            try:
                if subbed:
                    self._send_ctrl(ws, "unsub", subbed)
            except Exception:
                pass
            try:
                ws.close()
            except Exception:
                pass

    def _ensure_running(self):
        with self._lock:
            mode = self._mode
            enabled = self._enabled
            has_clients = bool(self._clients)
            if not has_clients:
                return
            if mode == "mock":
                if not self._mock_worker or not self._mock_worker.is_alive():
                    self._mock_worker = threading.Thread(target=self._mock_loop, daemon=True)
                    self._mock_worker.start()
                return
            if mode == "upstox" and enabled and self._token:
                if not self._worker or not self._worker.is_alive():
                    self._worker = threading.Thread(target=self._ws_loop, daemon=True)
                    self._worker.start()

    def _authorize_url(self, token: str) -> str:
        r = requests.get(
            UPSTOX_WS_AUTH_URL,
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            timeout=15,
        )
        if r.status_code in (401, 403):
            raise PermissionError(f"Upstox rejected token for WebSocket ({r.status_code}).")
        if not r.ok:
            raise RuntimeError(f"WS authorize HTTP {r.status_code}")
        data = (r.json().get("data") or {})
        uri = data.get("authorizedRedirectUri") or data.get("authorized_redirect_uri")
        if not uri:
            raise RuntimeError("Missing authorizedRedirectUri")
        return uri

    def _ws_loop(self):
        backoff = 2.0
        while not self._stop_flag:
            with self._lock:
                if self._mode != "upstox" or not self._enabled or not self._token:
                    self._status = "paused" if not self._enabled else "idle"
                    self._close_ws_locked()
                    break
                if not self._clients:
                    if self._idle_deadline and time.monotonic() >= self._idle_deadline:
                        self._status = "idle"
                        self._close_ws_locked()
                        break
                    time.sleep(0.5)
                    continue
                token = self._token
                self._status = "connecting"
                self._error = None
            self._broadcast_status()

            try:
                ws_url = self._authorize_url(token)
            except PermissionError as e:
                with self._lock:
                    self._status = "error"
                    self._error = str(e)
                self._broadcast_status()
                break
            except Exception as e:
                with self._lock:
                    self._status = "error"
                    self._error = str(e)
                self._broadcast_status()
                time.sleep(backoff)
                backoff = min(30.0, backoff * 2)
                continue

            closed_ev = threading.Event()

            def on_open(ws):
                nonlocal backoff
                backoff = 2.0
                with self._lock:
                    self._ws = ws
                    self._ws_connected = True
                    self._status = "connected"
                    self._error = None
                    dkey = self._desired_key
                if dkey:
                    try:
                        self._send_ctrl(ws, "sub", dkey)
                        with self._lock:
                            self._subscribed_key = dkey
                    except Exception:
                        pass
                self._broadcast_status()

            def on_message(ws, message):
                if not isinstance(message, (bytes, bytearray)):
                    return
                try:
                    _, cur_ts, feeds = decode_feed_response(bytes(message))
                except Exception:
                    return
                for ik, vals in feeds.items():
                    with self._lock:
                        sym = self._key_to_sym.get(ik)
                        active_sym = self._desired_sym
                    if not sym or "ltp" not in vals:
                        continue
                    tick = {
                        "symbol": sym,
                        "instrument_key": ik,
                        "ltp": round(float(vals["ltp"]), 2),
                        "ltt": vals.get("ltt") or cur_ts or int(time.time() * 1000),
                        "ltq": vals.get("ltq") or 0,
                        "cp": round(float(vals["cp"]), 2) if vals.get("cp") else None,
                    }
                    with self._lock:
                        self._last_tick[sym] = tick
                    if self._on_tick:
                        try:
                            self._on_tick(sym, tick)
                        except Exception:
                            pass
                    if sym == active_sym:
                        self._broadcast_tick(sym, tick)

            def on_error(ws, err):
                with self._lock:
                    self._error = str(err) if err else "WebSocket error"

            def on_close(ws, code, reason):
                with self._lock:
                    if self._ws is ws:
                        self._ws = None
                    self._ws_connected = False
                    self._subscribed_key = None
                    self._status = "paused" if not self._enabled else "idle"
                closed_ev.set()
                self._broadcast_status()

            ws_app = websocket.WebSocketApp(
                ws_url,
                on_open=on_open,
                on_message=on_message,
                on_error=on_error,
                on_close=on_close,
            )

            # Monitor idle shutdown / auth changes while run_forever executes
            def watchdog():
                while not closed_ev.wait(1.0):
                    with self._lock:
                        should_stop = (
                            self._stop_flag
                            or self._mode != "upstox"
                            or not self._enabled
                            or (not self._clients and self._idle_deadline and time.monotonic() >= self._idle_deadline)
                        )
                        if should_stop:
                            self._close_ws_locked()
                            return

            threading.Thread(target=watchdog, daemon=True).start()
            ws_app.run_forever(ping_interval=25, ping_timeout=10)
            closed_ev.set()
            with self._lock:
                still_wanted = bool(self._clients) and self._mode == "upstox" and self._enabled
            if not still_wanted:
                break
            time.sleep(backoff)
            backoff = min(30.0, backoff * 2)

        self._broadcast_status()

    def _mock_loop(self):
        import random
        while not self._stop_flag:
            with self._lock:
                if self._mode != "mock":
                    break
                if not self._clients:
                    if self._idle_deadline and time.monotonic() >= self._idle_deadline:
                        self._status = "idle"
                        break
                    time.sleep(0.5)
                    continue
                sym = self._desired_sym
                self._status = "mock"
                px_fn = self._get_mock_px
            if sym and px_fn:
                base = px_fn(sym)
                if base and base > 0:
                    prev = (self._last_tick.get(sym) or {}).get("ltp") or base
                    px = round(max(1.0, prev * (1.0 + random.uniform(-0.0009, 0.0009))), 2)
                    tick = {
                        "symbol": sym,
                        "instrument_key": sym,
                        "ltp": px,
                        "ltt": int(time.time() * 1000),
                        "ltq": random.randint(1, 250),
                        "cp": None,
                        "mock": True,
                    }
                    with self._lock:
                        self._last_tick[sym] = tick
                    if self._on_tick:
                        try:
                            self._on_tick(sym, tick)
                        except Exception:
                            pass
                    self._broadcast_tick(sym, tick)
            time.sleep(1.2)
