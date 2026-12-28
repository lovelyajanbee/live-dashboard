"""Live F&O Stock Dashboard: Upstox live data, after-10:00 AM Auto Watchlist, CB/PD/15m chart overlays."""
import hashlib
import hmac
import json
import os
import queue
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

from flask import Flask, Response, has_request_context, jsonify, redirect, request, send_from_directory, session

import history_engine as HE
from ws_feed import UpstoxChartFeed
from providers import (
    DATA,
    IS_SERVERLESS,
    IST,
    MockProvider,
    TokenRejectedError,
    UpstoxProvider,
    UpstoxSandboxClient,
    load_fno_symbols,
    load_settings,
    save_settings,
    validate_upstox_token,
)

HERE = Path(__file__).resolve().parent
PREV_HL_CACHE = DATA / "prev_hl.json"

CB_START = (9, 15)
CB_END = (10, 0)         # inclusive: 10:00-10:05 candle is inside the consolidation box
FIRST_START = (9, 15)
FIRST_END = (9, 30)      # first 15 mins: 9:15, 9:20, 9:25 candles
CANDLE_SECS = 300


def load_env():
    env_path = HERE / ".env"
    if env_path.exists():
        for line in env_path.read_text().splitlines():
            line = line.split("#")[0].strip()
            if "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


load_env()
PORT = int(os.environ.get("PORT", "8820"))
HOST = os.environ.get("HOST", "127.0.0.1").strip() or "127.0.0.1"
DEFAULT_RPS = "12" if IS_SERVERLESS else "8"
RATE_PER_SEC = float(os.environ.get("RATE_PER_SEC", DEFAULT_RPS))

lock = threading.Lock()
wake_event = threading.Event()
sync_lock = threading.Lock()

symbols: list[str] = []
keys: dict[str, str] = {}
provider = MockProvider()
candles: dict[str, list[list]] = {}     # sym -> [[t, o, h, l, c, v], ...]
prev_hl: dict[str, dict] = {}           # sym -> {"for", "date", "high", "low", "close"}
ltp: dict[str, float] = {}              # sym -> latest price
auto_seen: dict[str, dict] = {}         # session_date -> {sym: first_detected_meta}
score_peaks: dict[str, dict[str, float]] = {}  # session_date -> {sym: highest_score}
FIXED_WATCHLISTS = ("Bull", "Bear")
history_sync_lock = threading.Lock()


def _on_chart_tick(sym: str, tick: dict):
    px = tick.get("ltp")
    if px is not None:
        with lock:
            ltp[sym] = float(px)


def _mock_chart_px(sym: str) -> float | None:
    with lock:
        if sym in ltp:
            return ltp[sym]
        bars = candles.get(sym)
        if bars:
            return bars[-1][4]
    return None


chart_feed = UpstoxChartFeed(on_tick=_on_chart_tick)

state = {
    "mode": "mock",
    "serverless": IS_SERVERLESS,
    "has_token": False,
    "has_sandbox_token": False,
    "market_open": False,
    "symbols_count": 0,
    "candles_loaded": 0,
    "last_candle_sync": None,
    "last_ltp_sync": None,
    "last_error": None,
    "token_error": None,
    "pd_loaded": 0,
    "pd_total": 0,
    "pd_error": None,
    "syncing": False,
    "fetch_enabled": True,
}


def _fetch_enabled() -> bool:
    try:
        raw = (load_settings().get("prefs") or {}).get("fetch_enabled")
        return True if raw is None else bool(raw)
    except Exception:
        return True


def market_open(now=None) -> bool:
    now = now or datetime.now(IST)
    return now.weekday() < 5 and (9, 15) <= (now.hour, now.minute) < (15, 31)


def hm(ts: int) -> tuple[int, int]:
    d = datetime.fromtimestamp(ts, IST)
    return (d.hour, d.minute)


def pmap(fn, items, workers=6):
    with ThreadPoolExecutor(max_workers=workers) as ex:
        return list(ex.map(fn, items))


def _load_prev_cache():
    if PREV_HL_CACHE.exists():
        try:
            raw = json.loads(PREV_HL_CACHE.read_text())
            if isinstance(raw, dict):
                return raw
        except Exception:
            pass
    return {}


def _save_prev_cache(data: dict):
    try:
        PREV_HL_CACHE.write_text(json.dumps(data))
    except Exception:
        pass


def _resolve_config():
    settings = load_settings()
    token = (settings.get("upstox_token") or os.environ.get("UPSTOX_ACCESS_TOKEN") or "").strip()
    env_src = os.environ.get("DATA_SOURCE", "auto").lower()
    mode = settings.get("mode")
    if mode not in ("upstox", "mock"):
        mode = "mock" if env_src == "mock" else ("upstox" if token else "mock")
    if mode == "upstox" and not token:
        mode = "mock"
    return mode, token


def _sandbox_token() -> str:
    if has_request_context():
        if session.get("sandbox_cleared") is True:
            return ""
        tok = (session.get("sandbox_token") or "").strip()
        if tok:
            return tok
    s = load_settings()
    return (os.environ.get("UPSTOX_SANDBOX_TOKEN") or s.get("upstox_sandbox_token") or "").strip()


def _state_for_request() -> dict:
    with lock:
        snap = dict(state)
        cur_syms = list(symbols)
        c_cnt = sum(1 for s in cur_syms if candles.get(s))
        p_cnt = sum(1 for s in cur_syms if prev_hl.get(s))
    snap["serverless"] = IS_SERVERLESS
    snap["candles_loaded"] = c_cnt
    snap["fetch_enabled"] = _fetch_enabled()
    snap["chart_ws"] = chart_feed.status_snapshot()
    if p_cnt > (snap.get("pd_loaded") or 0):
        snap["pd_loaded"] = p_cnt
    tok = _sandbox_token()
    snap["has_sandbox_token"] = bool(tok)
    if has_request_context() and (session.get("sandbox_token") or "").strip():
        snap["sandbox_storage"] = "browser_cookie"
    elif has_request_context() and session.get("sandbox_cleared") is True:
        snap["sandbox_storage"] = "none"
    elif tok:
        snap["sandbox_storage"] = "server_env" if os.environ.get("UPSTOX_SANDBOX_TOKEN") else "settings"
    else:
        snap["sandbox_storage"] = "none"
    return snap


def init_provider():
    global provider, symbols, keys, candles, ltp, prev_hl
    mode, token = _resolve_config()
    sb_tok = _sandbox_token()
    fno = load_fno_symbols()
    new_provider = UpstoxProvider(token, RATE_PER_SEC) if mode == "upstox" else MockProvider()
    init_err = None
    try:
        mapped, missing = new_provider.load_instruments(fno)
    except Exception as e:
        mapped, missing = ({s: s for s in fno} if mode == "mock" else {}), []
        init_err = f"Instrument load error: {e}"
    loaded_syms = [s for s in fno if s in mapped]
    cached_pd = _load_prev_cache() if mode == "upstox" else {}
    restored_candles: dict[str, list] = {}
    if mode == "upstox":
        try:
            _, saved_c, saved_pd = HE.load_latest_session_bars()
            loaded_set = set(loaded_syms)
            restored_candles = {s: bars for s, bars in saved_c.items() if s in loaded_set and bars}
            for s, ph in saved_pd.items():
                if s in loaded_set and s not in cached_pd:
                    cached_pd[s] = ph
        except Exception as e:
            print(f"restore 5m snapshot error: {e}", flush=True)
    with lock:
        provider = new_provider
        keys = mapped
        symbols = loaded_syms
        candles = restored_candles
        ltp = {}
        prev_hl = cached_pd
        auto_seen.clear()
        score_peaks.clear()
        c_cnt = sum(1 for s in loaded_syms if restored_candles.get(s))
        p_cnt = sum(1 for s in loaded_syms if cached_pd.get(s))
        state.update(
            mode=mode,
            serverless=IS_SERVERLESS,
            has_token=bool(token),
            has_sandbox_token=bool(sb_tok),
            fetch_enabled=_fetch_enabled(),
            symbols_count=len(loaded_syms),
            candles_loaded=c_cnt,
            pd_total=len(loaded_syms),
            pd_loaded=p_cnt,
            pd_error=None,
            last_error=init_err,
            token_error=None,
            last_candle_sync=None,
            last_ltp_sync=None,
        )
    if missing:
        print(f"Skipped {len(missing)} symbols not mapped on NSE_EQ")
    chart_feed.configure(mode, token, _fetch_enabled(), mock_price_fn=_mock_chart_px)


def session_date(sym: str):
    c = candles.get(sym)
    return datetime.fromtimestamp(c[-1][0], IST).date() if c else datetime.now(IST).date()


def sync_candles():
    with lock:
        cur_syms = list(symbols)
        cur_keys = dict(keys)
        cur_prov = provider

    def one(sym):
        try:
            bars = (
                cur_prov.intraday_5m(cur_keys[sym], fallback_if_empty=not market_open())
                if state["mode"] == "upstox"
                else cur_prov.intraday_5m(cur_keys[sym])
            )
            if bars:
                d = datetime.fromtimestamp(bars[-1][0], IST).date()
                bars = [x for x in bars if datetime.fromtimestamp(x[0], IST).date() == d]
            with lock:
                if bars or not candles.get(sym):
                    candles[sym] = bars
        except TokenRejectedError as e:
            state["token_error"] = str(e)
            state["last_error"] = str(e)
        except Exception as e:
            state["last_error"] = f"{sym}: {e}"

    pmap(one, cur_syms)
    state["last_candle_sync"] = datetime.now(IST).isoformat(timespec="seconds")


def sync_prev_day():
    with lock:
        cur_syms = list(symbols)
        cur_keys = dict(keys)
        cur_prov = provider

    def missing_list():
        out = []
        for s in cur_syms:
            today = str(session_date(s))
            p = prev_hl.get(s)
            if not (p and p.get("for") == today):
                out.append(s)
        return out

    for attempt in range(3):
        if state["token_error"]:
            break
        todo = missing_list()
        if not todo:
            break

        def one(sym):
            try:
                today = session_date(sym)
                for t, o, h, l, cl, v in reversed(cur_prov.daily(cur_keys[sym])):
                    d = datetime.fromtimestamp(t, IST).date()
                    if d < today:
                        with lock:
                            prev_hl[sym] = {"for": str(today), "date": str(d), "high": h, "low": l, "close": cl}
                        return
                state["pd_error"] = f"{sym}: no prior daily candle"
            except TokenRejectedError as e:
                state["token_error"] = str(e)
                state["pd_error"] = str(e)
            except Exception as e:
                state["pd_error"] = f"{sym}: {e}"

        pmap(one, todo)
        if attempt < 2 and not state["token_error"]:
            time.sleep(1.5)

    todo = missing_list()
    state["pd_loaded"] = len(cur_syms) - len(todo)
    state["pd_total"] = len(cur_syms)
    if not todo:
        state["pd_error"] = None
    if state["mode"] == "upstox":
        with lock:
            _save_prev_cache(dict(prev_hl))


def sync_ltp():
    if state["mode"] == "upstox" and not _fetch_enabled():
        return
    with lock:
        cur_syms = list(symbols)
        cur_keys = dict(keys)
        cur_prov = provider
    if not cur_syms or state["token_error"]:
        return
    try:
        req_keys = [cur_keys[s] if state["mode"] == "upstox" else s for s in cur_syms]
        q = cur_prov.ltp(req_keys)
        with lock:
            ltp.update(q)
        state["last_ltp_sync"] = datetime.now(IST).isoformat(timespec="seconds")
        state["last_error"] = None
    except TokenRejectedError as e:
        state["token_error"] = str(e)
        state["last_error"] = str(e)
    except Exception as e:
        state["last_error"] = f"ltp: {e}"


def _persist_today_to_history():
    try:
        cb_start, cb_end = _cb_window_from_prefs()
        with lock:
            snap_c = {s: [list(b) for b in bars] for s, bars in candles.items() if bars}
            snap_p = {s: dict(v) for s, v in prev_hl.items() if v}
        if snap_c:
            HE.persist_session_snapshot(snap_c, snap_p)
            latest_day = max(str(datetime.fromtimestamp(bars[-1][0], IST).date()) for bars in snap_c.values())
            HE.compute_day_once(latest_day, force=True, cb_start=cb_start, cb_end=cb_end)
    except Exception as e:
        print(f"history snapshot error: {e}", flush=True)


def _sync_symbol_one(sym: str, cur_prov, cur_key: str, fetch_pd: bool = True):
    """Fetch 5m intraday bars (and missing PD H/L) for a single symbol synchronously."""
    try:
        bars = (
            cur_prov.intraday_5m(cur_key, fallback_if_empty=not market_open())
            if state["mode"] == "upstox"
            else cur_prov.intraday_5m(cur_key)
        )
        if bars:
            d = datetime.fromtimestamp(bars[-1][0], IST).date()
            bars = [x for x in bars if datetime.fromtimestamp(x[0], IST).date() == d]
        with lock:
            if bars or not candles.get(sym):
                candles[sym] = bars
    except TokenRejectedError as e:
        state["token_error"] = str(e)
        state["last_error"] = str(e)
        return
    except Exception as e:
        state["last_error"] = f"{sym}: {e}"

    if fetch_pd and not state["token_error"]:
        today = session_date(sym)
        with lock:
            existing_pd = prev_hl.get(sym)
        if not (existing_pd and existing_pd.get("for") == str(today)):
            try:
                for t, o, h, l, cl, v in reversed(cur_prov.daily(cur_key)):
                    d = datetime.fromtimestamp(t, IST).date()
                    if d < today:
                        with lock:
                            prev_hl[sym] = {"for": str(today), "date": str(d), "high": h, "low": l, "close": cl}
                        return
            except TokenRejectedError as e:
                state["token_error"] = str(e)
                state["pd_error"] = str(e)
            except Exception as e:
                state["pd_error"] = f"{sym}: {e}"


def _run_sync_batch(offset: int = 0, limit: int = 20) -> dict:
    """Synchronous chunked sync for serverless environments (avoids background thread freezing)."""
    if state["mode"] == "upstox" and not _fetch_enabled():
        return {"ok": True, "paused": True, "skipped": "fetch_paused", "done": True, "state": _state_for_request()}
    with lock:
        cur_syms = list(symbols)
        cur_keys = dict(keys)
        cur_prov = provider
    total = len(cur_syms)
    offset = max(0, min(offset, total))
    limit = max(1, min(limit, 50))
    batch = cur_syms[offset:offset + limit]
    if not sync_lock.acquire(blocking=False):
        return {"ok": True, "skipped": "already_syncing", "offset": offset, "next_offset": offset, "total": total, "done": False, "state": _state_for_request()}
    try:
        state["syncing"] = True
        state["token_error"] = None
        if batch:
            pmap(lambda s: _sync_symbol_one(s, cur_prov, cur_keys.get(s, s), fetch_pd=True), batch, workers=8)
        next_offset = min(total, offset + len(batch))
        done = next_offset >= total
        with lock:
            c_cnt = sum(1 for s in cur_syms if candles.get(s))
            p_cnt = sum(1 for s in cur_syms if prev_hl.get(s))
        state["candles_loaded"] = c_cnt
        state["pd_loaded"] = p_cnt
        state["pd_total"] = total
        if done:
            state["last_candle_sync"] = datetime.now(IST).isoformat(timespec="seconds")
            if state["mode"] == "upstox":
                with lock:
                    _save_prev_cache(dict(prev_hl))
            sync_ltp()
            _persist_today_to_history()
        state["syncing"] = False
        return {
            "ok": True,
            "serverless": True,
            "offset": offset,
            "next_offset": next_offset,
            "total": total,
            "done": done,
            "candles_loaded": c_cnt,
            "pd_loaded": p_cnt,
            "state": _state_for_request(),
        }
    finally:
        state["syncing"] = False
        sync_lock.release()


def full_sync():
    if state["mode"] == "upstox" and not _fetch_enabled():
        return
    if not sync_lock.acquire(blocking=False):
        return
    try:
        state["syncing"] = True
        state["token_error"] = None
        sync_candles()
        if not state["token_error"]:
            sync_prev_day()
        if not state["token_error"]:
            sync_ltp()
        if not state["token_error"]:
            _persist_today_to_history()
    finally:
        state["syncing"] = False
        sync_lock.release()


def background_loop():
    state["market_open"] = market_open()
    if state["mode"] != "upstox" or _fetch_enabled():
        full_sync()
    while True:
        now = datetime.now(IST)
        nxt = now.replace(second=5, microsecond=0, minute=now.minute - now.minute % 5) + timedelta(minutes=5)
        state["next_sync_at"] = nxt.isoformat(timespec="seconds")
        wait_secs = max(1.0, (nxt - now).total_seconds())
        if wake_event.wait(wait_secs):
            wake_event.clear()
            state["market_open"] = market_open()
            if state["mode"] != "upstox" or _fetch_enabled():
                full_sync()
            continue
        state["market_open"] = market_open()
        if state["market_open"] and not state["token_error"] and (state["mode"] != "upstox" or _fetch_enabled()):
            sync_candles()
            sync_ltp()
            sync_prev_day()
            _persist_today_to_history()


# ---------- Indicator / Condition Calculations (shared with history_engine) ----------
def compute_symbol_metrics(sym: str, bars: list[list], p_hl: dict | None, live_px: float | None, cb_start=None, cb_end=None):
    if cb_start is None or cb_end is None:
        cb_start, cb_end = _cb_window_from_prefs()
    res = HE.analyze_bars(sym, bars, p_hl, cutoff_min=None, live_px=live_px, require_closed_cb=True, cb_start=cb_start, cb_end=cb_end)
    if not res:
        ph, pl = (p_hl["high"], p_hl["low"]) if p_hl else (None, None)
        pc = p_hl.get("close") if p_hl else None
        return {
            "symbol": sym,
            "ltp": round(live_px, 2) if live_px is not None else None,
            "open": None, "high": None, "low": None,
            "prev_high": round(ph, 2) if ph is not None else None,
            "prev_low": round(pl, 2) if pl is not None else None,
            "prev_close": round(pc, 2) if pc is not None else None,
            "first_high": None, "first_low": None, "first_side": None, "discarded": False,
            "cb_high": None, "cb_low": None, "cb_start_ts": None, "cb_end_ts": None,
            "pd_break": None, "first_break": None, "both_up": False, "both_down": False,
            "cb": None, "cb_time": None, "cb_ts": None, "cb_level": None,
            "cb_in_10_15": False, "cb_in_10_11": False,
            "pd_time": None, "first_time": None,
            "pd_at_cb": None, "first_at_cb": None,
            "aligned_at_cb": False, "aligned_live": False, "logic_status": "missed",
            "auto_matched": False, "auto_detected_at": None,
            "last_bar_ts": None, "cb_in_last_candle": False,
            "chg_pct": None, "open_pct": None, "post10_pct": None,
            "post15_pct": None, "gradual_score": 0.0,
            "candles": 0,
        }

    cb_side = res["cb"]
    pd_break = res["pd_break"]
    first_break = res["first_break"]

    # Track Auto Watchlist entry (after 10:00 AM condition met) & monotonic score high-water mark
    sess = str(datetime.fromtimestamp(bars[-1][0], IST).date())
    day_bucket = auto_seen.setdefault(sess, {})
    with lock:
        peak_bucket = score_peaks.setdefault(sess, {})
        cur_score = round(max(peak_bucket.get(sym, 0.0), float(res.get("gradual_score") or 0.0)), 2)
        peak_bucket[sym] = cur_score
    res["gradual_score"] = cur_score
    if cb_side:
        if sym not in day_bucket:
            day_bucket[sym] = {
                "detected_at": datetime.now(IST).strftime("%H:%M:%S"),
                "cb_time": res["cb_time"],
                "cb_ts": res["cb_ts"],
                "side": cb_side,
            }
    auto_meta = day_bucket.get(sym)
    now_ts = time.time()
    closed_bars = [b for b in bars if now_ts >= b[0] + CANDLE_SECS]
    last_closed_ts = closed_bars[-1][0] if closed_bars else (bars[-1][0] if bars else None)
    cb_ts = res.get("cb_ts")
    cb_in_last_candle = bool(cb_ts is not None and last_closed_ts is not None and cb_ts == last_closed_ts)

    return {
        **res,
        "ltp": res["close"],
        "both_up": pd_break == "up" and first_break == "up",
        "both_down": pd_break == "down" and first_break == "down",
        "aligned_live": bool(cb_side and pd_break == cb_side and first_break == cb_side),
        "auto_matched": bool(cb_side),
        "auto_detected_at": auto_meta["detected_at"] if auto_meta else None,
        "last_bar_ts": last_closed_ts,
        "cb_in_last_candle": cb_in_last_candle,
        "candles": res["bars"],
    }


# ---------- Flask App & Auth (Localhost-safe + Cloud Password Gate) ----------
def _dashboard_password() -> str:
    return (os.environ.get("DASHBOARD_PASSWORD") or "").strip()


def _app_secret_key() -> str:
    env_sec = (os.environ.get("SECRET_KEY") or "").strip()
    if env_sec:
        return env_sec
    pwd = _dashboard_password()
    if pwd:
        # Deterministic across all Vercel serverless instances when SECRET_KEY env var is unset
        return hashlib.sha256(f"live-dash-secret:{pwd}".encode()).hexdigest()
    sec_file = DATA / ".flask_secret"
    try:
        if sec_file.exists():
            val = sec_file.read_text().strip()
            if val:
                return val
        val = secrets.token_hex(32)
        fd = os.open(sec_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(val)
        return val
    except Exception:
        return secrets.token_hex(32)


app = Flask(__name__, static_folder=str(HERE / "static"), static_url_path="")
app.secret_key = _app_secret_key()
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
app.config["SESSION_COOKIE_PATH"] = "/"
app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(days=30)


def _auth_cookie_token(pwd: str) -> str:
    sec = ((os.environ.get("SECRET_KEY") or "").strip() or hashlib.sha256(f"live-dash-secret:{pwd}".encode()).hexdigest()).encode()
    return hmac.new(sec, f"ld-authed:{pwd}".encode(), hashlib.sha256).hexdigest()


def _is_local_request() -> bool:
    host = (request.host or "").split(":")[0]
    return host in ("127.0.0.1", "localhost")


def _is_authed() -> bool:
    pwd = _dashboard_password()
    if not pwd:
        return _is_local_request()
    if session.get("authed") is True:
        return True
    ck = (request.cookies.get("ld_auth") or "").strip()
    if ck and hmac.compare_digest(ck, _auth_cookie_token(pwd)):
        return True
    auth = (request.headers.get("Authorization") or "").strip()
    if auth.lower().startswith("bearer "):
        tok = auth[7:].strip()
        return bool(tok and hmac.compare_digest(tok, pwd))
    return False


def _can_write() -> bool:
    if _dashboard_password():
        return _is_authed()
    return _is_local_request()


@app.before_request
def _require_cloud_auth():
    if request.path in ("/healthz", "/login", "/logout", "/style.css", "/indicators.js"):
        return None
    if not _dashboard_password():
        return None
    if _is_authed():
        return None
    if request.path.startswith("/api/"):
        return jsonify({"ok": False, "error": "Authentication required"}), 401
    return redirect("/login")


_LOGIN_HTML = """<!doctype html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Live Dashboard · Sign In</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#000; color:#e9edf5; font:14px/1.45 system-ui,-apple-system,sans-serif; }
  .card { width:min(380px,92vw); background:#0a0c11; border:1px solid rgba(255,255,255,0.12); border-radius:14px; padding:24px; }
  h1 { margin:0 0 6px; font-size:20px; }
  p { margin:0 0 16px; color:#7e8799; font-size:12.5px; }
  input { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid rgba(255,255,255,0.15); background:#11141c; color:#fff; font-size:14px; margin-bottom:12px; }
  button { width:100%; padding:10px; border-radius:8px; border:none; background:#4d7cff; color:#fff; font-weight:700; font-size:14px; cursor:pointer; }
  .err { color:#ff4d6d; font-size:12.5px; margin-bottom:10px; }
</style>
</head>
<body>
  <form class="card" method="post" action="/login">
    <h1>LIVE DASHBOARD</h1>
    <p>Enter dashboard password to access Upstox live &amp; sandbox terminal.</p>
    __ERR__
    <input type="password" name="password" placeholder="Dashboard password…" autofocus required>
    <button type="submit">Sign In</button>
  </form>
</body>
</html>"""


@app.get("/healthz")
def healthz():
    return jsonify({"ok": True, "mode": state["mode"], "symbols": len(symbols)})


@app.route("/login", methods=["GET", "POST"])
def login_page():
    pwd = _dashboard_password()
    if not pwd:
        return redirect("/")
    if _is_authed():
        return redirect("/")
    err_html = ""
    if request.method == "POST":
        pw = (request.form.get("password") or "").strip()
        if pw and hmac.compare_digest(pw, pwd):
            session.permanent = True
            session["authed"] = True
            resp = redirect("/")
            resp.set_cookie(
                "ld_auth",
                _auth_cookie_token(pwd),
                max_age=30 * 86400,
                httponly=True,
                samesite="Lax",
                path="/",
            )
            return resp
        err_html = '<div class="err">Incorrect password.</div>'
    return _LOGIN_HTML.replace("__ERR__", err_html)


@app.route("/logout", methods=["GET", "POST"])
def logout_page():
    session.clear()
    resp = redirect("/login" if _dashboard_password() else "/")
    resp.delete_cookie("ld_auth", path="/")
    return resp


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


def _normalize_fixed_lists(raw_lists) -> dict[str, list[str]]:
    src = raw_lists if isinstance(raw_lists, dict) else {}
    out: dict[str, list[str]] = {"Bull": [], "Bear": []}
    for name in FIXED_WATCHLISTS:
        vals = src.get(name)
        if vals is None:
            for k, v in src.items():
                if str(k).strip().lower() == name.lower():
                    vals = v
                    break
        seen: set[str] = set()
        clean: list[str] = []
        if isinstance(vals, list):
            for s in vals:
                sym = str(s or "").strip().upper()
                if sym and sym not in seen:
                    seen.add(sym)
                    clean.append(sym)
        out[name] = clean
    return out


def _normalize_active_list(val) -> str:
    v = str(val or "").strip().lower()
    if v in ("bull", "custom:bull"):
        return "bull"
    if v in ("bear", "custom:bear"):
        return "bear"
    return "all"


DEFAULT_PREFS = {
    "theme": "light",
    "auto_refresh": True,
    "fetch_enabled": True,
    "alerts": {
        "enabled": False,
        "sound": False,
        "desktop": False,
        "condition": "aligned_last",
    },
    "layers": {"cb": True, "pd": True, "f15": True, "vwap": True, "ema": False, "vol": True},
    "active_list": "all",
    "filters": {"cb": "all", "pd": "all", "f15": "all", "aligned": False},
    "sort_key": "cb_sort",
    "sort_dir": -1,
    "top_n": 5,
    "eod_expanded": True,
    "order_dock_open": True,
    "pos_refresh_sec": 30,
    "cb_start": "09:15",
    "cb_end": "10:00",
    "chart_prev_session": True,
    "custom_lists": {"Bull": [], "Bear": []},
    "cleared_auto": {"date": "", "items": {}},
}


def _cb_window_from_prefs(prefs: dict | None = None) -> tuple[tuple[int, int], tuple[int, int]]:
    p = prefs or get_prefs()
    s = HE.parse_hhmm(p.get("cb_start"), (9, 15))
    e = HE.parse_hhmm(p.get("cb_end"), (10, 0))
    if s > e:
        s = (9, 15)
    return s, e


def get_prefs() -> dict:
    raw = load_settings().get("prefs") or {}
    merged = {
        **DEFAULT_PREFS,
        **raw,
        "alerts": {**DEFAULT_PREFS["alerts"], **(raw.get("alerts") or {})},
        "layers": {**DEFAULT_PREFS["layers"], **(raw.get("layers") or {})},
        "filters": {**DEFAULT_PREFS["filters"], **(raw.get("filters") or {})},
        "custom_lists": _normalize_fixed_lists(raw.get("custom_lists")),
        "active_list": _normalize_active_list(raw.get("active_list")),
        "cleared_auto": dict(raw.get("cleared_auto") or {"date": "", "items": {}}),
    }
    merged["top_n"] = 10 if merged.get("top_n") == 10 else 5
    return merged


def update_prefs(patch: dict) -> dict:
    cur = get_prefs()
    cb_changed = False
    for k, v in patch.items():
        if k in ("alerts", "layers", "filters") and isinstance(v, dict):
            cur[k] = {**cur.get(k, {}), **v}
        elif k == "custom_lists":
            cur["custom_lists"] = _normalize_fixed_lists(v)
        elif k == "active_list":
            cur["active_list"] = _normalize_active_list(v)
        elif k in ("cb_start", "cb_end"):
            parsed = HE.parse_hhmm(v, (9, 15) if k == "cb_start" else (10, 0))
            norm = HE.fmt_hhmm(parsed)
            if cur.get(k) != norm:
                cb_changed = True
            cur[k] = norm
        elif k in DEFAULT_PREFS:
            cur[k] = v
    s, e = HE.parse_hhmm(cur.get("cb_start"), (9, 15)), HE.parse_hhmm(cur.get("cb_end"), (10, 0))
    if s > e:
        cur["cb_start"] = "09:15"
    if cb_changed:
        with lock:
            auto_seen.clear()
    cur["top_n"] = 10 if cur.get("top_n") == 10 else 5
    save_settings({"prefs": cur})
    return cur


@app.get("/api/status")
def api_status():
    return jsonify({**_state_for_request(), "prefs": get_prefs(), "now": datetime.now(IST).isoformat(timespec="seconds")})


@app.get("/api/prefs")
def api_get_prefs():
    return jsonify({"ok": True, "prefs": get_prefs()})


@app.post("/api/prefs")
def api_save_prefs():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    was_enabled = _fetch_enabled()
    saved = update_prefs(body)
    now_enabled = bool(saved.get("fetch_enabled", True))
    state["fetch_enabled"] = now_enabled
    if not was_enabled and now_enabled and state["mode"] == "upstox":
        wake_event.set()
    _, tok = _resolve_config()
    chart_feed.configure(state["mode"], tok, now_enabled, mock_price_fn=_mock_chart_px)
    return jsonify({"ok": True, "prefs": saved, "state": _state_for_request()})


@app.post("/api/settings/fetch")
def api_set_fetch():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    enabled = bool(body.get("enabled"))
    saved = update_prefs({"fetch_enabled": enabled})
    state["fetch_enabled"] = enabled
    if enabled and state["mode"] == "upstox":
        wake_event.set()
    _, tok = _resolve_config()
    chart_feed.configure(state["mode"], tok, enabled, mock_price_fn=_mock_chart_px)
    return jsonify({"ok": True, "fetch_enabled": enabled, "prefs": saved, "state": _state_for_request()})


@app.post("/api/auto/clear")
def api_auto_clear():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    today = str(datetime.now(IST).date())
    prefs = get_prefs()
    cleared = prefs.get("cleared_auto") or {}
    items = dict(cleared.get("items") or {}) if cleared.get("date") == today else {}
    cb_start, cb_end = _cb_window_from_prefs(prefs)
    with lock:
        for s in symbols:
            bars = candles.get(s) or []
            res = HE.analyze_bars(s, bars, None, require_closed_cb=True, cb_start=cb_start, cb_end=cb_end)
            if res and res.get("cb_ts"):
                if not body.get("symbols") or s in body["symbols"]:
                    items[s] = res["cb_ts"]
    saved = update_prefs({"cleared_auto": {"date": today, "items": items}})
    return jsonify({"ok": True, "prefs": saved})


@app.post("/api/auto/restore")
def api_auto_restore():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    saved = update_prefs({"cleared_auto": {"date": "", "items": {}}})
    return jsonify({"ok": True, "prefs": saved})


@app.post("/api/settings/upstox")
def api_save_upstox():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    token = (body.get("token") or "").strip()
    ok, msg = validate_upstox_token(token)
    if not ok:
        return jsonify({"ok": False, "error": msg}), 400
    save_settings({"upstox_token": token, "mode": "upstox"})
    init_provider()
    wake_event.set()
    return jsonify({"ok": True, "message": msg, "state": dict(state)})


@app.post("/api/settings/mode")
def api_set_mode():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    mode = body.get("mode")
    if mode not in ("upstox", "mock"):
        return jsonify({"ok": False, "error": "Invalid mode"}), 400
    settings = load_settings()
    token = (settings.get("upstox_token") or os.environ.get("UPSTOX_ACCESS_TOKEN") or "").strip()
    if mode == "upstox" and not token:
        return jsonify({"ok": False, "error": "Save an Upstox token first."}), 400
    save_settings({"mode": mode})
    init_provider()
    wake_event.set()
    return jsonify({"ok": True, "state": dict(state)})


@app.post("/api/settings/forget")
def api_forget_upstox():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    save_settings({"upstox_token": "", "mode": "mock"})
    init_provider()
    wake_event.set()
    return jsonify({"ok": True, "state": dict(state)})


@app.post("/api/settings/sandbox")
def api_save_sandbox():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    session.permanent = True
    if body.get("forget"):
        session.pop("sandbox_token", None)
        session["sandbox_cleared"] = True
        msg = "Sandbox token cleared from this browser cookie."
    else:
        token = (body.get("token") or "").strip()
        if not token:
            return jsonify({"ok": False, "error": "Sandbox token cannot be empty."}), 400
        if len(token) > 3000:
            return jsonify({"ok": False, "error": "Sandbox token is too large for a browser cookie."}), 400
        session["sandbox_token"] = token
        session.pop("sandbox_cleared", None)
        msg = "Sandbox token saved in this browser's cookie (orders target api-sandbox.upstox.com)."
    st = _state_for_request()
    return jsonify({
        "ok": True,
        "has_sandbox_token": st["has_sandbox_token"],
        "sandbox_storage": st["sandbox_storage"],
        "message": msg,
        "state": st,
    })


_OPT_CACHE: dict[str, tuple[float, dict]] = {}


@app.get("/api/options/contracts")
def api_option_contracts():
    sym = (request.args.get("symbol") or "").strip().upper()
    if not sym:
        return jsonify({"ok": False, "error": "symbol is required"}), 400
    force = request.args.get("force") == "1"
    now_m = time.monotonic()
    if not force and sym in _OPT_CACHE:
        ts_c, cached = _OPT_CACHE[sym]
        if now_m - ts_c < 12.0:
            return jsonify({**cached, "has_sandbox_token": bool(_sandbox_token()), "mode": state["mode"]})
    with lock:
        cur_prov = provider
        ukey = keys.get(sym) or sym
        spot = ltp.get(sym)
        if spot is None and candles.get(sym):
            spot = candles[sym][-1][4]
    try:
        data = cur_prov.option_chain_two_expiries(ukey, sym, spot_px=spot, window=5)
        _OPT_CACHE[sym] = (now_m, data)
        return jsonify({**data, "has_sandbox_token": bool(_sandbox_token()), "mode": state["mode"]})
    except TokenRejectedError as e:
        return jsonify({"ok": False, "error": str(e)}), 401
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


def _limit_triggered(side: str, cur_px: float | None, limit_px: float) -> bool:
    if cur_px is None or cur_px <= 0 or limit_px <= 0:
        return False
    return (cur_px <= limit_px) if side == "BUY" else (cur_px >= limit_px)


def _enrich_orders_and_summary(orders: list[dict], ltp_map: dict[str, float]) -> tuple[dict, list[str]]:
    """Sync pending LIMIT fills against LTP, compute open & closed P&L, and aggregate consolidated summary."""
    just_filled: list[str] = []
    unrealized = 0.0
    realized = 0.0
    open_cnt = 0
    pending_cnt = 0
    closed_cnt = 0

    for o in orders:
        st = o["status"]
        cur_px = ltp_map.get(o["instrument_token"])

        # Promote pending LIMIT order to FILLED only when market reaches limit price
        if st == "OPEN" and o.get("order_type") == "LIMIT" and _limit_triggered(o["side"], cur_px, o["order_price"]):
            HE.update_sandbox_order_status(o["order_id"], "FILLED")
            o["status"] = "FILLED"
            st = "FILLED"
            just_filled.append(o["order_id"])

        if st in ("FILLED", "PLACED"):
            open_cnt += 1
            o["current_ltp"] = round(float(cur_px), 2) if cur_px is not None else None
            if cur_px is not None and o["order_price"]:
                diff = (cur_px - o["order_price"]) if o["side"] == "BUY" else (o["order_price"] - cur_px)
                pnl = round(diff * o["quantity"], 2)
                o["pnl"] = pnl
                unrealized += pnl
            else:
                o["pnl"] = None
        elif st == "OPEN":
            pending_cnt += 1
            o["current_ltp"] = round(float(cur_px), 2) if cur_px is not None else None
            o["pnl"] = None
        elif st == "CLOSED":
            o["current_ltp"] = o.get("exit_price")
            if o.get("realized_pnl") is not None:
                closed_cnt += 1
                rpnl = round(float(o["realized_pnl"]), 2)
                o["pnl"] = rpnl
                realized += rpnl
            else:
                o["pnl"] = None
        else:
            o["current_ltp"] = None
            o["pnl"] = None

    summary = {
        "open_count": open_cnt,
        "pending_count": pending_cnt,
        "closed_count": closed_cnt,
        "unrealized_pnl": round(unrealized, 2),
        "realized_pnl": round(realized, 2),
        "total_pnl": round(realized + unrealized, 2),
    }
    return summary, just_filled


@app.get("/api/sandbox/orders")
def api_sandbox_orders():
    orders = HE.list_sandbox_orders(limit=100)
    live = request.args.get("live", "1") != "0"
    active_tokens = [
        o["instrument_token"] for o in orders
        if o["status"] in ("OPEN", "FILLED", "PLACED") and o.get("instrument_token")
    ]
    ltp_map: dict[str, float] = {}
    if live and active_tokens:
        with lock:
            cur_prov = provider
        try:
            ltp_map = cur_prov.quotes_ltp(active_tokens)
        except Exception:
            ltp_map = {}

    summary, _ = _enrich_orders_and_summary(orders, ltp_map)
    return jsonify({
        "orders": orders,
        "summary": summary,
        "has_sandbox_token": bool(_sandbox_token()),
        "mode": state["mode"],
    })


@app.get("/api/sandbox/positions/ltp")
def api_sandbox_positions_ltp():
    """Lightweight refresh: fetches live LTP ONLY for active/pending placed option contracts."""
    orders = HE.list_sandbox_orders(limit=100)
    active = [
        o for o in orders
        if o["status"] in ("OPEN", "FILLED", "PLACED") and o.get("instrument_token")
    ]
    tokens = list(dict.fromkeys(o["instrument_token"] for o in active))
    ltp_map: dict[str, float] = {}
    if tokens:
        with lock:
            cur_prov = provider
        try:
            ltp_map = cur_prov.quotes_ltp(tokens)
        except TokenRejectedError as e:
            return jsonify({"ok": False, "error": str(e)}), 401
        except Exception:
            ltp_map = {}

    summary, just_filled = _enrich_orders_and_summary(orders, ltp_map)
    positions = {}
    for o in active:
        positions[o["order_id"]] = {
            "status": o["status"],
            "current_ltp": o.get("current_ltp"),
            "pnl": o.get("pnl"),
        }

    return jsonify({
        "positions": positions,
        "just_filled": just_filled,
        "summary": summary,
        "active_count": len(active),
        "updated_at": datetime.now(IST).strftime("%H:%M:%S"),
    })


@app.post("/api/sandbox/order")
def api_sandbox_place_order():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    sym = (body.get("symbol") or "").strip().upper()
    inst_tok = (body.get("instrument_token") or "").strip()
    tsym = (body.get("trading_symbol") or inst_tok).strip()
    expiry = (body.get("expiry") or "").strip()
    strike = float(body.get("strike") or 0)
    opt_type = (body.get("option_type") or "CE").strip().upper()
    side = (body.get("side") or "BUY").strip().upper()
    lots = max(1, int(body.get("lots") or 1))
    lot_size = max(1, int(body.get("lot_size") or 1))
    quantity = lots * lot_size
    product = (body.get("product") or "I").strip().upper()
    order_type = (body.get("order_type") or "MARKET").strip().upper()
    limit_px = float(body.get("price") or 0)
    ref_ltp = float(body.get("ltp") or 0)
    tag = (body.get("tag") or "cb-opt").strip()

    if not inst_tok or side not in ("BUY", "SELL") or opt_type not in ("CE", "PE"):
        return jsonify({"ok": False, "error": "Select a valid option contract and side."}), 400
    if order_type == "LIMIT" and limit_px <= 0:
        return jsonify({"ok": False, "error": "Enter a valid positive limit price."}), 400

    use_real_sandbox = (state["mode"] == "upstox" and not inst_tok.startswith("MOCK_"))
    with lock:
        cur_prov = provider
    live_opt_px = ref_ltp
    try:
        q = cur_prov.quotes_ltp([inst_tok])
        if q.get(inst_tok):
            live_opt_px = float(q[inst_tok])
    except Exception:
        pass

    if order_type == "MARKET":
        order_price = live_opt_px if live_opt_px > 0 else ref_ltp
        init_status = "FILLED"
    else:
        order_price = limit_px
        init_status = "FILLED" if _limit_triggered(side, live_opt_px, limit_px) else "OPEN"

    if use_real_sandbox:
        sb_tok = _sandbox_token()
        if not sb_tok:
            return jsonify({"ok": False, "error": "Save your Upstox Sandbox Token in Setup -> Sandbox Options API first."}), 400
        try:
            sb_client = UpstoxSandboxClient(sb_tok)
            res = sb_client.place_order(
                instrument_token=inst_tok,
                side=side,
                quantity=quantity,
                product=product,
                order_type=order_type,
                price=limit_px,
                tag=tag,
            )
            oid = res.get("order_id") or f"SB-{int(time.time() * 1000)}"
            details = sb_client.get_order_details(oid)
            if isinstance(details, dict):
                st_raw = str(details.get("status") or "").lower()
                if "complete" in st_raw or "fill" in st_raw:
                    init_status = "FILLED"
                elif "open" in st_raw or "pending" in st_raw or "trig" in st_raw:
                    init_status = "OPEN"
                elif "reject" in st_raw:
                    init_status = "REJECTED"
                avg_px = float(details.get("average_price") or 0)
                if avg_px > 0:
                    order_price = avg_px
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 400
        saved = HE.record_sandbox_order({
            "order_id": oid,
            "mode": "upstox_sandbox",
            "underlying": sym,
            "trading_symbol": tsym,
            "instrument_token": inst_tok,
            "expiry": expiry,
            "strike": strike,
            "option_type": opt_type,
            "side": side,
            "lots": lots,
            "lot_size": lot_size,
            "quantity": quantity,
            "product": product,
            "order_type": order_type,
            "order_price": order_price,
            "status": init_status,
            "tag": tag,
            "raw": res.get("raw") or {},
        })
        return jsonify({"ok": True, "order": saved})

    # Mock / paper simulation mode
    saved = HE.record_sandbox_order({
        "order_id": f"MOCK-{int(time.time() * 1000)}",
        "mode": "mock_sandbox",
        "underlying": sym,
        "trading_symbol": tsym,
        "instrument_token": inst_tok,
        "expiry": expiry,
        "strike": strike,
        "option_type": opt_type,
        "side": side,
        "lots": lots,
        "lot_size": lot_size,
        "quantity": quantity,
        "product": product,
        "order_type": order_type,
        "order_price": order_price,
        "status": init_status,
        "tag": tag,
        "raw": {"simulated": True},
    })
    return jsonify({"ok": True, "order": saved})


@app.post("/api/sandbox/order/cancel")
def api_sandbox_cancel():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    oid = (body.get("order_id") or "").strip()
    if not oid:
        return jsonify({"ok": False, "error": "order_id is required"}), 400
    existing = HE.get_sandbox_order(oid)
    if not existing:
        return jsonify({"ok": False, "error": "Order not found"}), 404
    if existing["mode"] == "upstox_sandbox":
        sb_tok = _sandbox_token()
        if not sb_tok:
            return jsonify({"ok": False, "error": "Sandbox token required to cancel Upstox sandbox order."}), 400
        try:
            UpstoxSandboxClient(sb_tok).cancel_order(existing["order_id"])
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 400
    updated = HE.update_sandbox_order_status(oid, "CANCELLED")
    return jsonify({"ok": True, "order": updated})


@app.post("/api/sandbox/order/squareoff")
def api_sandbox_squareoff():
    if not _can_write():
        return jsonify({"ok": False, "error": "Forbidden — sign in or configure DASHBOARD_PASSWORD."}), 403
    body = request.get_json(silent=True) or {}
    oid = (body.get("order_id") or "").strip()
    if not oid:
        return jsonify({"ok": False, "error": "order_id is required"}), 400
    existing = HE.get_sandbox_order(oid)
    if not existing:
        return jsonify({"ok": False, "error": "Order not found"}), 404
    if existing["status"] not in ("FILLED", "PLACED"):
        return jsonify({"ok": False, "error": f"Cannot exit order with status {existing['status']}."}), 400
    exit_side = "SELL" if existing["side"] == "BUY" else "BUY"
    with lock:
        cur_prov = provider
    try:
        ltp_map = cur_prov.quotes_ltp([existing["instrument_token"]])
    except Exception:
        ltp_map = {}
    exit_px = float(ltp_map.get(existing["instrument_token"]) or existing["order_price"])

    if existing["mode"] == "upstox_sandbox" and not existing["instrument_token"].startswith("MOCK_"):
        sb_tok = _sandbox_token()
        if not sb_tok:
            return jsonify({"ok": False, "error": "Sandbox token required."}), 400
        try:
            res = UpstoxSandboxClient(sb_tok).place_order(
                instrument_token=existing["instrument_token"],
                side=exit_side,
                quantity=existing["quantity"],
                product=existing["product"],
                order_type="MARKET",
                price=0.0,
                tag="sqoff",
            )
            exit_id = res.get("order_id") or f"SBX-{int(time.time() * 1000)}"
            raw = res.get("raw") or {}
        except Exception as e:
            return jsonify({"ok": False, "error": str(e)}), 400
    else:
        exit_id = f"MOCK-SQ-{int(time.time() * 1000)}"
        raw = {"simulated_squareoff": oid}

    diff = (exit_px - existing["order_price"]) if existing["side"] == "BUY" else (existing["order_price"] - exit_px)
    realized = round(diff * existing["quantity"], 2)
    HE.update_sandbox_order_status(oid, "CLOSED", exit_price=exit_px, realized_pnl=realized)
    exit_order = HE.record_sandbox_order({
        "order_id": exit_id,
        "mode": existing["mode"],
        "underlying": existing["underlying"],
        "trading_symbol": existing["trading_symbol"],
        "instrument_token": existing["instrument_token"],
        "expiry": existing["expiry"],
        "strike": existing["strike"],
        "option_type": existing["option_type"],
        "side": exit_side,
        "lots": existing["lots"],
        "lot_size": existing["lot_size"],
        "quantity": existing["quantity"],
        "product": existing["product"],
        "order_type": "MARKET",
        "order_price": exit_px,
        "status": "CLOSED",
        "tag": "sqoff",
        "raw": raw,
    })
    return jsonify({"ok": True, "exit_order": exit_order, "realized_pnl": realized, "exit_price": round(exit_px, 2)})


@app.get("/api/watchlist")
def api_watchlist():
    if state["mode"] == "mock" and not candles and not state["syncing"]:
        full_sync()
    if request.args.get("live", "1") == "1":
        sync_ltp()
    prefs = get_prefs()
    cb_start, cb_end = _cb_window_from_prefs(prefs)
    rows = []
    with lock:
        cur_syms = list(symbols)
        for s in cur_syms:
            bars = candles.get(s) or []
            p_hl = prev_hl.get(s)
            live_px = ltp.get(s)
            rows.append(compute_symbol_metrics(s, bars, p_hl, live_px, cb_start, cb_end))
    auto_list = [r for r in rows if r["auto_matched"]]
    auto_list.sort(key=lambda r: (r["cb_ts"] or 0, abs(r.get("post15_pct") or r.get("post10_pct") or 0)), reverse=True)
    top10_bull, top10_bear = HE.rank_gradual_leaders(rows, limit=10)
    return jsonify({
        "rows": rows,
        "auto_count": len(auto_list),
        "top5_bull": top10_bull[:5],
        "top5_bear": top10_bear[:5],
        "top10_bull": top10_bull,
        "top10_bear": top10_bear,
        "state": _state_for_request(),
        "prefs": prefs,
        "now": datetime.now(IST).isoformat(timespec="seconds"),
    })


@app.get("/api/candles/<symbol>")
def api_candles(symbol):
    sym = symbol.upper()
    prefs = get_prefs()
    prev_arg = request.args.get("prev")
    include_prev = (prev_arg == "1") if prev_arg in ("0", "1") else bool(prefs.get("chart_prev_session", True))
    with lock:
        bars = [list(x) for x in (candles.get(sym) or [])]
        p_hl = prev_hl.get(sym)
        live_px = ltp.get(sym)
        cur_prov = provider
        cur_key = keys.get(sym)
    # On-demand fetch for serverless / cold start so clicking any stock loads immediately
    if not bars and cur_key and not state["token_error"] and (state["mode"] != "upstox" or _fetch_enabled()):
        _sync_symbol_one(sym, cur_prov, cur_key, fetch_pd=(p_hl is None))
        with lock:
            bars = [list(x) for x in (candles.get(sym) or [])]
            p_hl = prev_hl.get(sym)
            live_px = ltp.get(sym)
    meta = compute_symbol_metrics(sym, bars, p_hl, live_px)
    session_start_ts = bars[0][0] if bars else None
    out_bars = bars
    if include_prev and bars:
        cur_day = str(datetime.fromtimestamp(bars[-1][0], IST).date())
        prev_prov = cur_prov if (state["mode"] != "upstox" or _fetch_enabled()) else None
        prev_bars = HE.get_previous_session_bars(sym, cur_day, provider=prev_prov, inst_key=cur_key, prev_hl=p_hl)
        if prev_bars:
            seen = {b[0] for b in bars}
            out_bars = [b for b in prev_bars if b[0] not in seen] + bars
    return jsonify({
        "symbol": sym,
        "candles": out_bars,
        "meta": meta,
        "session_start_ts": session_start_ts,
        "include_prev": include_prev,
    })


@app.get("/api/chart/stream")
def api_chart_stream():
    if _dashboard_password() and not _is_authed():
        return jsonify({"ok": False, "error": "Authentication required"}), 401
    sym = (request.args.get("symbol") or "").strip().upper()
    if not sym:
        return jsonify({"ok": False, "error": "symbol is required"}), 400
    if IS_SERVERLESS:
        def unsupported():
            yield "event: ws_status\ndata: " + json.dumps({"status": "unsupported", "mode": state["mode"]}) + "\n\n"
        return Response(unsupported(), mimetype="text/event-stream")
    with lock:
        cur_key = keys.get(sym) or (sym if state["mode"] == "mock" else None)
    if not cur_key:
        return jsonify({"ok": False, "error": f"Unknown symbol: {sym}"}), 404

    cid, q = chart_feed.add_client(sym, cur_key)

    def gen():
        try:
            while True:
                try:
                    ev, payload = q.get(timeout=15)
                    yield f"event: {ev}\ndata: {json.dumps(payload)}\n\n"
                except queue.Empty:
                    yield ": keepalive\n\n"
        finally:
            chart_feed.remove_client(cid)

    return Response(
        gen(),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/refresh")
def api_refresh():
    if _dashboard_password() and not _is_authed():
        return jsonify({"ok": False, "error": "Authentication required"}), 401
    if state["mode"] == "upstox" and not _fetch_enabled():
        return jsonify({"ok": True, "paused": True, "skipped": "fetch_paused", "state": _state_for_request()})
    body = request.get_json(silent=True) or {}
    run_sync = IS_SERVERLESS or request.args.get("sync") == "1" or body.get("sync")
    if run_sync:
        offset = int(request.args.get("offset") or body.get("offset") or 0)
        limit = int(request.args.get("limit") or body.get("limit") or 15)
        return jsonify(_run_sync_batch(offset=offset, limit=limit))
    threading.Thread(target=full_sync, daemon=True).start()
    return jsonify({"ok": True, "state": _state_for_request()})


# ---------- History, EOD Analysis & Replay Endpoints ----------
@app.get("/history")
def history_page():
    return send_from_directory(app.static_folder, "history.html")


@app.get("/api/history/dates")
def api_history_dates():
    _persist_today_to_history()
    dates = HE.list_dates()
    if not dates and state["mode"] == "mock":
        with lock:
            cur_syms = list(symbols)
        dates = HE.seed_mock_history(cur_syms, num_days=7)
    return jsonify({
        "dates": dates,
        "has_data": bool(dates),
        "today": str(datetime.now(IST).date()),
        "mode": state["mode"],
        "prefs": get_prefs(),
    })


@app.get("/api/history/eod")
def api_history_eod():
    day = request.args.get("date", "").strip()
    if not day:
        dates = HE.list_dates()
        day = dates[0] if dates else ""
    if not day:
        return jsonify({"error": "No historical dates saved yet. Click Sync Past Days."}), 404
    cb_start, cb_end = _cb_window_from_prefs()
    data = HE.get_eod_day(day, cb_start=cb_start, cb_end=cb_end)
    if not data:
        return jsonify({"error": f"No data for {day}"}), 404
    return jsonify(data)


@app.get("/api/history/replay")
def api_history_replay():
    day = (request.args.get("date") or request.args.get("day") or "").strip()
    minute = int(request.args.get("m") or request.args.get("minute") or "45")
    if not day:
        dates = HE.list_dates()
        day = dates[0] if dates else ""
    if not day:
        return jsonify({"error": "No historical dates saved yet."}), 404
    cb_start, cb_end = _cb_window_from_prefs()
    return jsonify(HE.replay_frame(day, minute, cb_start=cb_start, cb_end=cb_end))


@app.get("/api/history/candles")
def api_history_candles():
    day = (request.args.get("date") or request.args.get("day") or "").strip()
    sym = (request.args.get("sym") or request.args.get("symbol") or "").strip().upper()
    m_arg = request.args.get("m")
    if m_arg is None or m_arg == "":
        m_arg = request.args.get("minute") if request.args.get("minute") not in (None, "") else request.args.get("cutoff")
    cutoff = int(m_arg) if (m_arg is not None and m_arg != "") else None
    if not day or not sym:
        return jsonify({"error": "date and sym are required"}), 400
    prefs = get_prefs()
    prev_arg = request.args.get("prev")
    include_prev = (prev_arg == "1") if prev_arg in ("0", "1") else bool(prefs.get("chart_prev_session", True))
    cb_start, cb_end = _cb_window_from_prefs(prefs)
    return jsonify(
        HE.get_stock_history_candles(
            day, sym, cutoff_min=cutoff, cb_start=cb_start, cb_end=cb_end, include_prev=include_prev
        )
    )


@app.post("/api/history/sync")
def api_history_sync():
    if _dashboard_password() and not _is_authed():
        return jsonify({"ok": False, "error": "Authentication required"}), 401
    if not history_sync_lock.acquire(blocking=False):
        return jsonify({"ok": True, "skipped": "already_syncing", "days": HE.list_dates()})
    try:
        body = request.get_json(silent=True) or {}
        days = max(1, min(30, int(body.get("days", 10))))
        source = body.get("source", "auto")
        with lock:
            cur_syms = list(symbols)
            cur_prov = provider
            cur_keys = dict(keys)
        total = len(cur_syms)
        offset = body.get("offset")
        limit = body.get("limit")
        if offset is not None or (IS_SERVERLESS and getattr(cur_prov, "name", "mock") != "mock"):
            off = max(0, min(int(offset or 0), total))
            lim = max(1, min(int(limit or 25), 50))
            batch_syms = cur_syms[off:off + lim]
            res = HE.sync_history(batch_syms, cur_prov, cur_keys, days=days, source=source)
            nxt = min(total, off + len(batch_syms))
            res.update({"offset": off, "next_offset": nxt, "total": total, "done": nxt >= total})
        else:
            res = HE.sync_history(cur_syms, cur_prov, cur_keys, days=days, source=source)
            res.update({"offset": 0, "next_offset": total, "total": total, "done": True})
        if body.get("force"):
            for d in res.get("days", []):
                HE.compute_day_once(d, force=True)
        res.setdefault("failed", 0)
        return jsonify(res)
    finally:
        history_sync_lock.release()


_bg_lock = threading.Lock()
_bg_started = False


def start_background_sync():
    global _bg_started
    if os.environ.get("LD_DISABLE_BG") == "1" or IS_SERVERLESS:
        return
    with _bg_lock:
        if _bg_started:
            return
        _bg_started = True
        threading.Thread(target=background_loop, daemon=True).start()


init_provider()
start_background_sync()

if __name__ == "__main__":
    print(f"Live Dashboard ({state['mode']}, {len(symbols)} F&O symbols) -> http://{HOST}:{PORT}", flush=True)
    app.run(host=HOST, port=PORT, threaded=True)
