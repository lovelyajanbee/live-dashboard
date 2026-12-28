"""History & EOD Analysis Engine: SQLite storage, one-time EOD calculation, and minute-by-minute replay."""
import json
import random
import sqlite3
import threading
import time
import urllib.parse
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from datetime import date as Date, datetime, timedelta
from pathlib import Path

import requests

from providers import DATA, IST, UpstoxProvider, parse_ts

DB_PATH = DATA / "history.db"
CB_START = (9, 15)
CB_END = (10, 0)
FIRST_START = (9, 15)
FIRST_END = (9, 30)
CANDLE_SECS = 300

_DB_LOCK = threading.Lock()
_REPLAY_DAY_CACHE: OrderedDict[str, dict] = OrderedDict()
_REPLAY_FRAME_CACHE: OrderedDict[tuple[str, int], dict] = OrderedDict()


def _conn() -> sqlite3.Connection:
    con = sqlite3.connect(DB_PATH, timeout=30, check_same_thread=False)
    con.row_factory = sqlite3.Row
    return con


def init_db():
    with _DB_LOCK, _conn() as con:
        con.executescript(
            """
            CREATE TABLE IF NOT EXISTS bars_5m (
                symbol TEXT NOT NULL,
                day TEXT NOT NULL,
                ts INTEGER NOT NULL,
                open REAL NOT NULL,
                high REAL NOT NULL,
                low REAL NOT NULL,
                close REAL NOT NULL,
                volume REAL NOT NULL DEFAULT 0,
                PRIMARY KEY (symbol, ts)
            );
            CREATE INDEX IF NOT EXISTS idx_bars5_day ON bars_5m (day, symbol, ts);

            CREATE TABLE IF NOT EXISTS bars_1d (
                symbol TEXT NOT NULL,
                day TEXT NOT NULL,
                open REAL NOT NULL,
                high REAL NOT NULL,
                low REAL NOT NULL,
                close REAL NOT NULL,
                volume REAL NOT NULL DEFAULT 0,
                PRIMARY KEY (symbol, day)
            );
            CREATE INDEX IF NOT EXISTS idx_bars1d_sym ON bars_1d (symbol, day);

            CREATE TABLE IF NOT EXISTS eod_summary (
                day TEXT NOT NULL,
                symbol TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY (day, symbol)
            );

            CREATE TABLE IF NOT EXISTS eod_day_meta (
                day TEXT PRIMARY KEY,
                computed_at TEXT NOT NULL,
                total_stocks INTEGER NOT NULL,
                bull_cb_10_11 INTEGER NOT NULL,
                bear_cb_10_11 INTEGER NOT NULL,
                top3_bull_json TEXT NOT NULL,
                top3_bear_json TEXT NOT NULL,
                timeline_counts_json TEXT NOT NULL,
                cb_window TEXT NOT NULL DEFAULT '09:15-10:00',
                calc_ver INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS sandbox_orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                order_id TEXT NOT NULL,
                mode TEXT NOT NULL,
                created_at TEXT NOT NULL,
                underlying TEXT NOT NULL,
                trading_symbol TEXT NOT NULL,
                instrument_token TEXT NOT NULL,
                expiry TEXT NOT NULL,
                strike REAL NOT NULL,
                option_type TEXT NOT NULL,
                side TEXT NOT NULL,
                lots INTEGER NOT NULL,
                lot_size INTEGER NOT NULL,
                quantity INTEGER NOT NULL,
                product TEXT NOT NULL,
                order_type TEXT NOT NULL,
                order_price REAL NOT NULL,
                exit_price REAL,
                realized_pnl REAL,
                status TEXT NOT NULL,
                tag TEXT NOT NULL DEFAULT '',
                raw_json TEXT NOT NULL DEFAULT '{}'
            );
            CREATE INDEX IF NOT EXISTS idx_sb_created ON sandbox_orders (created_at DESC);
            """
        )
        cols = {r["name"] for r in con.execute("PRAGMA table_info(eod_day_meta)").fetchall()}
        if "cb_window" not in cols:
            con.execute("ALTER TABLE eod_day_meta ADD COLUMN cb_window TEXT NOT NULL DEFAULT '09:15-10:00'")
        if "calc_ver" not in cols:
            con.execute("ALTER TABLE eod_day_meta ADD COLUMN calc_ver INTEGER NOT NULL DEFAULT 1")
        sb_cols = {r["name"] for r in con.execute("PRAGMA table_info(sandbox_orders)").fetchall()}
        if "exit_price" not in sb_cols:
            con.execute("ALTER TABLE sandbox_orders ADD COLUMN exit_price REAL")
        if "realized_pnl" not in sb_cols:
            con.execute("ALTER TABLE sandbox_orders ADD COLUMN realized_pnl REAL")


init_db()


def parse_hhmm(val: str | tuple | None, default: tuple[int, int]) -> tuple[int, int]:
    if isinstance(val, (tuple, list)) and len(val) == 2:
        return int(val[0]), int(val[1])
    if isinstance(val, str) and ":" in val:
        try:
            h, m = val.strip().split(":", 1)
            hh, mm = int(h), int(m)
            if (9, 15) <= (hh, mm) <= (15, 25):
                return hh, mm
        except ValueError:
            pass
    return default


def fmt_hhmm(t: tuple[int, int]) -> str:
    return f"{t[0]:02d}:{t[1]:02d}"


def _hm(ts: int) -> tuple[int, int]:
    d = datetime.fromtimestamp(ts, IST)
    return (d.hour, d.minute)


def _minute_of_session(ts: int) -> int:
    d = datetime.fromtimestamp(ts, IST)
    return (d.hour - 9) * 60 + d.minute - 15


CALC_VER = 5


def _gradual_metrics(
    bars: list[list],
    direction_hint: str | None = None,
    cb_end: tuple[int, int] = CB_END,
    live_px: float | None = None,
) -> dict:
    """Post-15m (09:30+) scoring:
    - post15_pct: signed % move from 09:30 close (09:25 bar close) to current price.
    - gradual_score: positive-only monotonic high-water mark from 09:30+ (never decreases if % drops)."""
    if not bars:
        return {"post10_pct": None, "post15_pct": None, "gradual_score": 0.0}

    last_c = float(live_px) if (live_px is not None and live_px > 0) else bars[-1][4]

    pre10 = [b for b in bars if _hm(b[0]) < cb_end]
    post10 = [b for b in bars if _hm(b[0]) >= cb_end]
    post10_pct = None
    if pre10 and post10 and pre10[-1][4]:
        c10 = pre10[-1][4]
        post10_pct = round((last_c - c10) / c10 * 100.0, 2)

    bars15 = [b for b in bars if _hm(b[0]) < FIRST_END]
    now_ts = time.time()
    c15_ready = bool(
        bars15
        and (
            any(_hm(b[0]) >= FIRST_END for b in bars)
            or (live_px is not None and live_px > 0 and _hm(bars15[-1][0]) == (9, 25) and now_ts >= bars15[-1][0] + CANDLE_SECS)
        )
    )
    c15 = bars15[-1][4] if c15_ready else None
    post15_pct = round((last_c - c15) / c15 * 100.0, 2) if (c15 and c15_ready) else None

    score = 0.0
    if c15 and c15_ready:
        after15 = [b for b in bars if _hm(b[0]) >= FIRST_END]
        if direction_hint == "up":
            vals = [((b[2] - c15) / c15 * 100.0) for b in after15]
            if after15 or (live_px is not None and live_px > 0):
                vals.append((last_c - c15) / c15 * 100.0)
            score = round(max([0.0] + vals), 2)
        elif direction_hint == "down":
            vals = [((c15 - b[3]) / c15 * 100.0) for b in after15]
            if after15 or (live_px is not None and live_px > 0):
                vals.append((c15 - last_c) / c15 * 100.0)
            score = round(max([0.0] + vals), 2)
        else:
            vals = [((b[2] - c15) / c15 * 100.0) for b in after15] + [((c15 - b[3]) / c15 * 100.0) for b in after15]
            if post15_pct is not None:
                vals.append(abs(post15_pct))
            score = round(max([0.0] + vals), 2)

    return {
        "post10_pct": post10_pct,
        "post15_pct": post15_pct,
        "gradual_score": score,
    }


def analyze_bars(
    sym: str,
    bars: list[list],
    prev_hl: dict | None,
    cutoff_min: int | None = None,
    live_px: float | None = None,
    require_closed_cb: bool = False,
    cb_start: tuple[int, int] = CB_START,
    cb_end: tuple[int, int] = CB_END,
) -> dict | None:
    """Analyze a symbol's 5m bars (full EOD, replay up to cutoff_min, or live with live_px)."""
    if cutoff_min is not None:
        bars = [b for b in bars if _minute_of_session(b[0]) + 5 <= max(cutoff_min, 5)]
    if not bars:
        return None
    if cb_start > cb_end:
        cb_start = CB_START

    day_open = bars[0][1]
    last_c = float(live_px) if live_px is not None else bars[-1][4]
    ph = prev_hl.get("high") if prev_hl else None
    pl = prev_hl.get("low") if prev_hl else None
    pc = prev_hl.get("close") if prev_hl else None

    # First 15m range (09:15, 09:20, 09:25) active once >= 09:30 bar exists
    w15 = [b for b in bars if FIRST_START <= _hm(b[0]) < FIRST_END]
    has_after15 = any(_hm(b[0]) >= FIRST_END for b in bars)
    fh = max(b[2] for b in w15) if (w15 and has_after15) else None
    fl = min(b[3] for b in w15) if (w15 and has_after15) else None

    # Consolidation range (configurable cb_start - cb_end inclusive, default 09:15 - 10:00)
    wcb = [b for b in bars if cb_start <= _hm(b[0]) <= cb_end]
    cb_hi = max(b[2] for b in wcb) if wcb else None
    cb_lo = min(b[3] for b in wcb) if wcb else None
    cb_start_ts = wcb[0][0] if wcb else None
    cb_end_ts = wcb[-1][0] if wcb else None

    now_ts = time.time()

    # Determine 15m breakout side and discard if price later closes beyond the opposite 15m bound (fakeout)
    first_side = None
    broke_up = False
    broke_dn = False
    if fh is not None and fl is not None:
        for b in bars:
            if _hm(b[0]) >= FIRST_END and (not require_closed_cb or now_ts >= b[0] + CANDLE_SECS):
                if b[4] > fh:
                    broke_up = True
                    if first_side is None:
                        first_side = "up"
                elif b[4] < fl:
                    broke_dn = True
                    if first_side is None:
                        first_side = "down"
    discarded = bool(broke_up and broke_dn)

    # First 5m candle closing beyond CB range strictly after cb_end (no CB counted if discarded)
    cb = None
    if not discarded and cb_hi is not None and cb_lo is not None:
        for b in bars:
            if _hm(b[0]) > cb_end and (not require_closed_cb or now_ts >= b[0] + CANDLE_SECS):
                if b[4] > cb_hi:
                    cb = {"side": "up", "time": b[0], "level": cb_hi, "close": b[4]}
                    break
                if b[4] < cb_lo:
                    cb = {"side": "down", "time": b[0], "level": cb_lo, "close": b[4]}
                    break

    def side_of(px, hi, lo):
        if px is None or hi is None or lo is None:
            return None
        return "up" if px > hi else "down" if px < lo else None

    # Exact first time PD break and 15m break occurred
    pd_first_time = None
    first15_first_time = None
    for b in bars:
        if pd_first_time is None and ph is not None and pl is not None:
            if b[4] > ph or b[4] < pl:
                pd_first_time = datetime.fromtimestamp(b[0], IST).strftime("%H:%M")
        if first15_first_time is None and fh is not None and fl is not None and _hm(b[0]) >= FIRST_END:
            if b[4] > fh or b[4] < fl:
                first15_first_time = datetime.fromtimestamp(b[0], IST).strftime("%H:%M")

    pd_break = side_of(last_c, ph, pl)
    first_break = side_of(last_c, fh, fl)
    pd_at_cb = side_of(cb["close"], ph, pl) if cb else None
    first_at_cb = side_of(cb["close"], fh, fl) if cb else None
    cb_side = cb["side"] if cb else None
    cb_time_str = datetime.fromtimestamp(cb["time"], IST).strftime("%H:%M") if cb else None
    cb_end_mins = cb_end[0] * 60 + cb_end[1]
    cb_m = (_hm(cb["time"])[0] * 60 + _hm(cb["time"])[1]) if cb else -1
    cb_in_10_15 = bool(cb and cb_end_mins < cb_m <= cb_end_mins + 15)
    cb_in_10_11 = bool(cb and cb_end_mins < cb_m <= cb_end_mins + 60)
    aligned_at_cb = bool(cb_side and pd_at_cb == cb_side and first_at_cb == cb_side)

    # Logic evaluation: did our CB + PD + 15m condition work on this stock?
    dir_expected = "up" if (last_c - (pc or day_open)) >= 0 else "down"
    if discarded:
        logic_status = "missed"
    elif aligned_at_cb and cb_side == dir_expected:
        logic_status = "worked"
    elif cb_side == dir_expected or (pd_break == dir_expected and first_break == dir_expected):
        logic_status = "partial"
    else:
        logic_status = "missed"

    base_ref = pc or day_open
    eod_pct = round((last_c - base_ref) / base_ref * 100.0, 2) if base_ref else None
    open_pct = round((last_c - day_open) / day_open * 100.0, 2) if day_open else None
    gm = _gradual_metrics(bars, first_side or cb_side, cb_end=cb_end, live_px=live_px)

    return {
        "symbol": sym,
        "open": round(day_open, 2),
        "close": round(last_c, 2),
        "high": round(max(b[2] for b in bars), 2),
        "low": round(min(b[3] for b in bars), 2),
        "prev_high": round(ph, 2) if ph is not None else None,
        "prev_low": round(pl, 2) if pl is not None else None,
        "prev_close": round(pc, 2) if pc is not None else None,
        "first_high": round(fh, 2) if fh is not None else None,
        "first_low": round(fl, 2) if fl is not None else None,
        "first_side": first_side,
        "discarded": discarded,
        "cb_high": round(cb_hi, 2) if cb_hi is not None else None,
        "cb_low": round(cb_lo, 2) if cb_lo is not None else None,
        "cb_start_ts": cb_start_ts,
        "cb_end_ts": cb_end_ts,
        "cb": cb_side,
        "cb_time": cb_time_str,
        "cb_ts": cb["time"] if cb else None,
        "cb_level": round(cb["level"], 2) if cb else None,
        "cb_in_10_15": cb_in_10_15,
        "cb_in_10_11": cb_in_10_11,
        "pd_time": pd_first_time,
        "first_time": first15_first_time,
        "pd_break": pd_break,
        "first_break": first_break,
        "pd_at_cb": pd_at_cb,
        "first_at_cb": first_at_cb,
        "aligned_at_cb": aligned_at_cb,
        "logic_status": logic_status,
        "chg_pct": eod_pct,
        "open_pct": open_pct,
        **gm,
        "bars": len(bars),
    }


def rank_gradual_leaders(items: list[dict], limit: int = 5) -> tuple[list[dict], list[dict]]:
    """Return (top_bull, top_bear) by first 15m breakout side (no opposite reversal) and positive 9:30+ score."""
    bull_pool = [
        x for x in items
        if not x.get("discarded")
        and x.get("first_side") == "up"
        and (x.get("post15_pct") or 0) > 0
    ]
    bull_pool.sort(key=lambda x: (x.get("gradual_score") or abs(x.get("post15_pct") or 0), x.get("chg_pct") or 0), reverse=True)

    bear_pool = [
        x for x in items
        if not x.get("discarded")
        and x.get("first_side") == "down"
        and (x.get("post15_pct") or 0) < 0
    ]
    bear_pool.sort(key=lambda x: (x.get("gradual_score") or abs(x.get("post15_pct") or 0), -(x.get("chg_pct") or 0)), reverse=True)

    return bull_pool[:limit], bear_pool[:limit]


def persist_session_snapshot(candles_by_sym: dict[str, list], prev_hl_by_sym: dict[str, dict]) -> str | None:
    """Persist today's available 5m candles and prior-day H/L into history.db so today is inspectable in /history."""
    rows_5 = []
    rows_1 = []
    session_days = set()
    for sym, bars in candles_by_sym.items():
        if not bars:
            continue
        for ts, o, h, l, c, v in bars:
            d = str(datetime.fromtimestamp(ts, IST).date())
            session_days.add(d)
            rows_5.append((sym, d, int(ts), float(o), float(h), float(l), float(c), float(v)))
        phl = prev_hl_by_sym.get(sym)
        if phl and phl.get("date") and phl.get("high") is not None and phl.get("low") is not None:
            pd_ts = int(datetime.fromisoformat(f"{phl['date']}T09:15:00+05:30").timestamp())
            cl = float(phl.get("close") or phl["high"])
            rows_1.append((sym, phl["date"], cl, float(phl["high"]), float(phl["low"]), cl, 0.0))

    if not rows_5:
        return None
    latest_day = max(session_days)
    with _DB_LOCK, _conn() as con:
        con.executemany(
            "INSERT OR REPLACE INTO bars_5m (symbol, day, ts, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            rows_5,
        )
        if rows_1:
            con.executemany(
                "INSERT OR IGNORE INTO bars_1d (symbol, day, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)",
                rows_1,
            )
        con.commit()
    compute_day_once(latest_day, force=True)
    return latest_day


def compute_day_once(
    day: str,
    force: bool = False,
    cb_start: tuple[int, int] = CB_START,
    cb_end: tuple[int, int] = CB_END,
) -> dict | None:
    """Compute and cache EOD summary + Top 3 Bullish/Bearish + CB window counts ONCE per completed day.
    Recomputes automatically if CB window changed or new bars arrive for today."""
    today_str = str(datetime.now(IST).date())
    win_str = f"{fmt_hhmm(cb_start)}-{fmt_hhmm(cb_end)}"
    with _DB_LOCK, _conn() as con:
        if not force:
            existing = con.execute("SELECT * FROM eod_day_meta WHERE day = ?", (day,)).fetchone()
            if existing:
                meta = _row_to_meta_dict(existing)
                sample = (meta.get("top5_bull") or meta.get("top5_bear") or [{}])[0]
                has_new_schema = (not sample) or ("logic_status" in sample and "post15_pct" in sample)
                same_window = meta.get("cb_window") == win_str
                same_ver = meta.get("calc_ver") == CALC_VER
                if has_new_schema and same_window and same_ver and day != today_str:
                    return meta
                if has_new_schema and same_window and same_ver and day == today_str:
                    latest_bar = con.execute("SELECT MAX(ts) AS mx FROM bars_5m WHERE day = ?", (day,)).fetchone()
                    mx_ts = latest_bar["mx"] if latest_bar else None
                    if mx_ts and datetime.fromtimestamp(mx_ts, IST).isoformat(timespec="seconds") <= meta["computed_at"]:
                        return meta

        rows_5m = con.execute(
            "SELECT symbol, ts, open, high, low, close, volume FROM bars_5m WHERE day = ? ORDER BY symbol, ts",
            (day,),
        ).fetchall()
        if not rows_5m:
            return None

        by_sym: dict[str, list[list]] = {}
        for r in rows_5m:
            by_sym.setdefault(r["symbol"], []).append([r["ts"], r["open"], r["high"], r["low"], r["close"], r["volume"]])

        prev_rows = con.execute(
            """
            SELECT b1.symbol, b1.high, b1.low, b1.close
            FROM bars_1d b1
            INNER JOIN (
                SELECT symbol, MAX(day) AS prev_day FROM bars_1d WHERE day < ? GROUP BY symbol
            ) p ON b1.symbol = p.symbol AND b1.day = p.prev_day
            """,
            (day,),
        ).fetchall()
        prev_map = {r["symbol"]: {"high": r["high"], "low": r["low"], "close": r["close"]} for r in prev_rows}

        summaries = []
        timeline: dict[str, dict[str, int]] = {}
        bull_10_11 = 0
        bear_10_11 = 0

        min_bars = 1 if day == today_str else 12
        for sym, bars in by_sym.items():
            if len(bars) < min_bars:
                continue
            item = analyze_bars(sym, bars, prev_map.get(sym), cutoff_min=None, cb_start=cb_start, cb_end=cb_end)
            if not item:
                continue
            summaries.append(item)
            if item["cb"] and item["cb_time"]:
                bucket = timeline.setdefault(item["cb_time"], {"up": 0, "down": 0})
                bucket[item["cb"]] += 1
                if item["cb_in_10_11"]:
                    if item["cb"] == "up":
                        bull_10_11 += 1
                    else:
                        bear_10_11 += 1

        top5_bull, top5_bear = rank_gradual_leaders(summaries, limit=5)

        timeline_sorted = [
            {"time": t, "up": timeline[t]["up"], "down": timeline[t]["down"]}
            for t in sorted(timeline.keys())
        ]

        computed_at = datetime.now(IST).isoformat(timespec="seconds")
        con.execute("DELETE FROM eod_summary WHERE day = ?", (day,))
        con.executemany(
            "INSERT INTO eod_summary (day, symbol, payload_json) VALUES (?, ?, ?)",
            [(day, s["symbol"], json.dumps(s)) for s in summaries],
        )
        con.execute(
            """
            INSERT OR REPLACE INTO eod_day_meta
            (day, computed_at, total_stocks, bull_cb_10_11, bear_cb_10_11, top3_bull_json, top3_bear_json, timeline_counts_json, cb_window, calc_ver)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                day,
                computed_at,
                len(summaries),
                bull_10_11,
                bear_10_11,
                json.dumps(top5_bull),
                json.dumps(top5_bear),
                json.dumps(timeline_sorted),
                win_str,
                CALC_VER,
            ),
        )
        con.commit()

    _REPLAY_DAY_CACHE.pop(day, None)
    for k in [k for k in _REPLAY_FRAME_CACHE if k[0] == day]:
        _REPLAY_FRAME_CACHE.pop(k, None)

    return {
        "day": day,
        "computed_at": computed_at,
        "cb_window": win_str,
        "total_stocks": len(summaries),
        "bull_cb_10_11": bull_10_11,
        "bear_cb_10_11": bear_10_11,
        "top5_bull": top5_bull,
        "top5_bear": top5_bear,
        "timeline": timeline_sorted,
    }


def _row_to_meta_dict(row) -> dict:
    keys = row.keys()
    top5_bull = json.loads(row["top3_bull_json"])
    top5_bear = json.loads(row["top3_bear_json"])
    return {
        "day": row["day"],
        "computed_at": row["computed_at"],
        "cb_window": row["cb_window"] if "cb_window" in keys else "09:15-10:00",
        "calc_ver": row["calc_ver"] if "calc_ver" in keys else 1,
        "total_stocks": row["total_stocks"],
        "bull_cb_10_11": row["bull_cb_10_11"],
        "bear_cb_10_11": row["bear_cb_10_11"],
        "top5_bull": top5_bull,
        "top5_bear": top5_bear,
        "timeline": json.loads(row["timeline_counts_json"]),
    }


def list_dates() -> list[str]:
    with _DB_LOCK, _conn() as con:
        rows = con.execute(
            "SELECT day FROM bars_5m GROUP BY day HAVING COUNT(DISTINCT symbol) >= 20 ORDER BY day DESC"
        ).fetchall()
        if not rows:
            rows = con.execute(
                "SELECT day FROM bars_5m GROUP BY day HAVING COUNT(DISTINCT symbol) >= 1 ORDER BY day DESC"
            ).fetchall()
    return [r["day"] for r in rows]


def load_latest_session_bars() -> tuple[str | None, dict[str, list], dict[str, dict]]:
    """Load the latest saved day's 5m candles and prior-day High/Low from SQLite for warm fallback."""
    dates = list_dates()
    if not dates:
        return None, {}, {}
    day = dates[0]
    by_sym: dict[str, list] = {}
    prev_map: dict[str, dict] = {}
    with _DB_LOCK, _conn() as con:
        rows_5m = con.execute(
            "SELECT symbol, ts, open, high, low, close, volume FROM bars_5m WHERE day = ? ORDER BY symbol, ts",
            (day,),
        ).fetchall()
        for r in rows_5m:
            by_sym.setdefault(r["symbol"], []).append([r["ts"], r["open"], r["high"], r["low"], r["close"], r["volume"]])
        prev_rows = con.execute(
            """
            SELECT b1.symbol, b1.day AS prev_day, b1.high, b1.low, b1.close
            FROM bars_1d b1
            INNER JOIN (
                SELECT symbol, MAX(day) AS prev_day FROM bars_1d WHERE day < ? GROUP BY symbol
            ) p ON b1.symbol = p.symbol AND b1.day = p.prev_day
            """,
            (day,),
        ).fetchall()
        for r in prev_rows:
            prev_map[r["symbol"]] = {
                "for": day,
                "date": r["prev_day"],
                "high": r["high"],
                "low": r["low"],
                "close": r["close"],
            }
    return day, by_sym, prev_map


def get_eod_day(day: str, cb_start: tuple[int, int] = CB_START, cb_end: tuple[int, int] = CB_END) -> dict | None:
    meta = compute_day_once(day, force=False, cb_start=cb_start, cb_end=cb_end)
    if not meta:
        return None
    with _DB_LOCK, _conn() as con:
        rows = con.execute("SELECT payload_json FROM eod_summary WHERE day = ?", (day,)).fetchall()
    items = [json.loads(r["payload_json"]) for r in rows]
    items.sort(key=lambda x: abs(x.get("gradual_score") or 0), reverse=True)
    return {**meta, "stocks": items}


def _query_prev_session_db(sym: str, before_day: str) -> list[list]:
    with _DB_LOCK, _conn() as con:
        row = con.execute(
            "SELECT MAX(day) AS prev_day FROM bars_5m WHERE symbol = ? AND day < ?",
            (sym, before_day),
        ).fetchone()
        if not row or not row["prev_day"]:
            return []
        prev_day = row["prev_day"]
        rows = con.execute(
            "SELECT ts, open, high, low, close, volume FROM bars_5m WHERE symbol = ? AND day = ? ORDER BY ts",
            (sym, prev_day),
        ).fetchall()
    return [[r["ts"], r["open"], r["high"], r["low"], r["close"], r["volume"]] for r in rows]


def _synth_mock_prev_session(sym: str, before_day: str, prev_hl: dict | None) -> list[list]:
    d = Date.fromisoformat(before_day) - timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    rng = random.Random(f"prev:{sym}:{d}")
    start = datetime(d.year, d.month, d.day, 9, 15, tzinfo=IST)
    close_target = float((prev_hl or {}).get("close") or (prev_hl or {}).get("high") or rng.uniform(250, 2500))
    px = close_target * (1 + rng.gauss(0, 0.006))
    bars = []
    for k in range(75):
        t = start + timedelta(minutes=5 * k)
        o = px
        c = close_target if k == 74 else max(5.0, o * (1 + (close_target - o) / max(close_target, 1.0) * 0.08 + rng.gauss(0, 0.0014)))
        h = max(o, c) * (1 + abs(rng.gauss(0, 0.0007)))
        l = min(o, c) * (1 - abs(rng.gauss(0, 0.0007)))
        bars.append([int(t.timestamp()), round(o, 2), round(h, 2), round(l, 2), round(c, 2), rng.randint(8000, 60000)])
        px = c
    return bars


def get_previous_session_bars(
    symbol: str,
    before_day: str,
    provider=None,
    inst_key: str | None = None,
    prev_hl: dict | None = None,
) -> list[list]:
    """Return 5m bars for the trading session immediately before `before_day`."""
    sym = symbol.upper()
    prev_bars = _query_prev_session_db(sym, before_day)
    if prev_bars:
        return prev_bars
    if isinstance(provider, UpstoxProvider) and inst_key:
        try:
            b5, b1 = _fetch_upstox_symbol(provider, inst_key, days=7)
            if b5:
                _store_bars(sym, b5, b1)
            prev_bars = _query_prev_session_db(sym, before_day)
            if prev_bars:
                return prev_bars
        except Exception:
            pass
    if getattr(provider, "name", None) == "mock":
        return _synth_mock_prev_session(sym, before_day, prev_hl)
    return []


def get_stock_history_candles(
    day: str,
    symbol: str,
    cutoff_min: int | None = None,
    cb_start: tuple[int, int] = CB_START,
    cb_end: tuple[int, int] = CB_END,
    include_prev: bool = False,
) -> dict:
    sym = symbol.upper()
    with _DB_LOCK, _conn() as con:
        bars_rows = con.execute(
            "SELECT ts, open, high, low, close, volume FROM bars_5m WHERE day = ? AND symbol = ? ORDER BY ts",
            (day, sym),
        ).fetchall()
        prev_row = con.execute(
            "SELECT high, low, close FROM bars_1d WHERE symbol = ? AND day < ? ORDER BY day DESC LIMIT 1",
            (sym, day),
        ).fetchone()
    bars = [[r["ts"], r["open"], r["high"], r["low"], r["close"], r["volume"]] for r in bars_rows]
    prev_hl = {"high": prev_row["high"], "low": prev_row["low"], "close": prev_row["close"]} if prev_row else None
    meta = analyze_bars(sym, bars, prev_hl, cutoff_min=cutoff_min, cb_start=cb_start, cb_end=cb_end)
    if cutoff_min is not None:
        bars = [b for b in bars if _minute_of_session(b[0]) + 5 <= max(cutoff_min, 5)]
    session_start_ts = bars[0][0] if bars else None
    if include_prev and bars:
        prev_bars = _query_prev_session_db(sym, day)
        if prev_bars:
            bars = prev_bars + bars
    return {"day": day, "symbol": sym, "candles": bars, "meta": meta, "session_start_ts": session_start_ts}


# ---------- Minute-by-Minute Replay (Reference Replay Pattern) ----------
def _prep_replay_day(day: str) -> dict:
    if day in _REPLAY_DAY_CACHE:
        _REPLAY_DAY_CACHE.move_to_end(day)
        return _REPLAY_DAY_CACHE[day]

    with _DB_LOCK, _conn() as con:
        rows_5m = con.execute(
            "SELECT symbol, ts, open, high, low, close, volume FROM bars_5m WHERE day = ? ORDER BY symbol, ts",
            (day,),
        ).fetchall()
        prev_rows = con.execute(
            """
            SELECT b1.symbol, b1.high, b1.low, b1.close
            FROM bars_1d b1
            INNER JOIN (
                SELECT symbol, MAX(day) AS prev_day FROM bars_1d WHERE day < ? GROUP BY symbol
            ) p ON b1.symbol = p.symbol AND b1.day = p.prev_day
            """,
            (day,),
        ).fetchall()

    by_sym: dict[str, list[list]] = {}
    for r in rows_5m:
        by_sym.setdefault(r["symbol"], []).append([r["ts"], r["open"], r["high"], r["low"], r["close"], r["volume"]])
    prev_map = {r["symbol"]: {"high": r["high"], "low": r["low"], "close": r["close"]} for r in prev_rows}

    prepared = {"by_sym": by_sym, "prev": prev_map}
    _REPLAY_DAY_CACHE[day] = prepared
    while len(_REPLAY_DAY_CACHE) > 4:
        _REPLAY_DAY_CACHE.popitem(last=False)
    return prepared


def replay_frame(
    day: str,
    minute: int,
    cb_start: tuple[int, int] = CB_START,
    cb_end: tuple[int, int] = CB_END,
) -> dict:
    minute = max(5, min(375, (int(minute) // 5) * 5))
    key = (day, minute, cb_start, cb_end)
    if key in _REPLAY_FRAME_CACHE:
        _REPLAY_FRAME_CACHE.move_to_end(key)
        return _REPLAY_FRAME_CACHE[key]

    prep = _prep_replay_day(day)
    by_sym = prep["by_sym"]
    prev_map = prep["prev"]

    stocks = []
    cb_bull_10_11 = 0
    cb_bear_10_11 = 0
    timeline: dict[str, dict[str, int]] = {}

    for sym, bars in by_sym.items():
        item = analyze_bars(sym, bars, prev_map.get(sym), cutoff_min=minute, cb_start=cb_start, cb_end=cb_end)
        if not item:
            continue
        stocks.append(item)
        if item["cb"] and item["cb_time"]:
            bkt = timeline.setdefault(item["cb_time"], {"up": 0, "down": 0})
            bkt[item["cb"]] += 1
            if item["cb_in_10_11"]:
                if item["cb"] == "up":
                    cb_bull_10_11 += 1
                else:
                    cb_bear_10_11 += 1

    bull_sorted, bear_sorted = rank_gradual_leaders(stocks, limit=10)

    hh, mm = divmod(555 + minute, 60)
    out = {
        "day": day,
        "minute": minute,
        "time_str": f"{hh:02d}:{mm:02d}",
        "cb_window": f"{fmt_hhmm(cb_start)}-{fmt_hhmm(cb_end)}",
        "total_stocks": len(stocks),
        "bull_cb_10_11": cb_bull_10_11,
        "bear_cb_10_11": cb_bear_10_11,
        "top5_bull": bull_sorted[:5],
        "top5_bear": bear_sorted[:5],
        "top10_bull": bull_sorted[:10],
        "top10_bear": bear_sorted[:10],
        "top_bull": bull_sorted[:10],
        "top_bear": bear_sorted[:10],
        "timeline": [{"time": t, "up": timeline[t]["up"], "down": timeline[t]["down"]} for t in sorted(timeline)],
        "stocks": sorted(stocks, key=lambda x: abs(x.get("gradual_score") or (x.get("chg_pct") or 0)), reverse=True),
    }

    _REPLAY_FRAME_CACHE[key] = out
    while len(_REPLAY_FRAME_CACHE) > 120:
        _REPLAY_FRAME_CACHE.popitem(last=False)
    return out


# ---------- Ingestion (Upstox Historical / Yahoo Public / Mock Fallback) ----------
def _store_bars(sym: str, bars_5m: list[list], bars_1d: list[list]):
    rows_5 = []
    for ts, o, h, l, c, v in bars_5m:
        day = str(datetime.fromtimestamp(ts, IST).date())
        rows_5.append((sym, day, ts, o, h, l, c, v))
    rows_1 = []
    for ts, o, h, l, c, v in bars_1d:
        day = str(datetime.fromtimestamp(ts, IST).date())
        rows_1.append((sym, day, o, h, l, c, v))
    with _DB_LOCK, _conn() as con:
        if rows_5:
            con.executemany(
                "INSERT OR REPLACE INTO bars_5m (symbol, day, ts, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                rows_5,
            )
        if rows_1:
            con.executemany(
                "INSERT OR REPLACE INTO bars_1d (symbol, day, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)",
                rows_1,
            )
        con.commit()


def _fetch_yahoo_symbol(sym: str, days: int = 10) -> tuple[list[list], list[list]]:
    y = urllib.parse.quote(f"{sym}.NS")
    ua = {"User-Agent": "Mozilla/5.0"}
    r5 = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{y}?interval=5m&range={max(5, days)}d", headers=ua, timeout=15)
    r1 = requests.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{y}?interval=1d&range=3mo", headers=ua, timeout=15)
    bars_5m, bars_1d = [], []
    if r5.ok:
        res = (r5.json().get("chart", {}).get("result") or [None])[0]
        if res and res.get("timestamp"):
            q = res["indicators"]["quote"][0]
            for ts, o, h, l, c, v in zip(res["timestamp"], q["open"], q["high"], q["low"], q["close"], q.get("volume") or []):
                if None in (o, h, l, c):
                    continue
                hm_t = _hm(int(ts))
                if (9, 15) <= hm_t < (15, 30):
                    bars_5m.append([int(ts), float(o), float(h), float(l), float(c), float(v or 0)])
    if r1.ok:
        res = (r1.json().get("chart", {}).get("result") or [None])[0]
        if res and res.get("timestamp"):
            q = res["indicators"]["quote"][0]
            for ts, o, h, l, c, v in zip(res["timestamp"], q["open"], q["high"], q["low"], q["close"], q.get("volume") or []):
                if None in (o, h, l, c):
                    continue
                bars_1d.append([int(ts), float(o), float(h), float(l), float(c), float(v or 0)])
    return bars_5m, bars_1d


def _fetch_upstox_symbol(prov: UpstoxProvider, key: str, days: int = 10) -> tuple[list[list], list[list]]:
    today = datetime.now(IST).date()
    frm = today - timedelta(days=max(days * 2, 15))
    ek = urllib.parse.quote(key, safe="")
    bars_5m, bars_1d = [], []
    j5 = prov._get(f"/v3/historical-candle/{ek}/minutes/5/{today}/{frm}")
    for r in j5.get("data", {}).get("candles", []):
        ts = parse_ts(r[0])
        if (9, 15) <= _hm(ts) < (15, 30):
            bars_5m.append([ts, float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5])])
    for r in prov.daily(key, days=max(days * 2, 20)):
        bars_1d.append(r)
    return bars_5m, bars_1d


def seed_mock_history(symbols: list[str], num_days: int = 7) -> list[str]:
    """Generate realistic multi-day F&O history when running in Demo / Mock mode."""
    d = datetime.now(IST).date() - timedelta(days=1)
    days = []
    while len(days) < num_days:
        if d.weekday() < 5:
            days.append(d)
        d -= timedelta(days=1)
    days.sort()

    for sym in symbols:
        rng = random.Random(f"hist:{sym}")
        px = rng.uniform(220, 3400)
        bars_5m, bars_1d = [], []
        for day in days:
            start = datetime(day.year, day.month, day.day, 9, 15, tzinfo=IST)
            # Pick session behavior: gradual bull, gradual bear, or sideways after 10:00
            roll = rng.random()
            drift = rng.uniform(0.0004, 0.0009) if roll < 0.16 else (-rng.uniform(0.0004, 0.0009) if roll < 0.32 else 0.0)
            pre_hi = px
            pre_lo = px
            day_o = px
            day_h = px
            day_l = px
            for k in range(75):
                t = start + timedelta(minutes=5 * k)
                after_10 = (t.hour, t.minute) > (10, 0)
                if not after_10:
                    step = rng.gauss(0, 0.0020)
                elif drift != 0.0:
                    step = drift + rng.gauss(0, 0.0009)
                else:
                    mid = (pre_hi + pre_lo) / 2
                    step = (mid - px) / max(px, 1.0) * 0.25 + rng.gauss(0, 0.0007)
                o = px
                c = max(5.0, o * (1 + step))
                if not drift and after_10:
                    c = min(pre_hi * 0.998, max(pre_lo * 1.002, c))
                h = max(o, c) * (1 + abs(rng.gauss(0, 0.0006)))
                l = min(o, c) * (1 - abs(rng.gauss(0, 0.0006)))
                if not drift and after_10:
                    h = min(pre_hi * 0.999, h)
                    l = max(pre_lo * 1.001, l)
                if not after_10:
                    pre_hi = max(pre_hi, h)
                    pre_lo = min(pre_lo, l)
                day_h = max(day_h, h)
                day_l = min(day_l, l)
                vol = rng.randint(15000, 120000) if after_10 and drift else rng.randint(5000, 45000)
                bars_5m.append([int(t.timestamp()), round(o, 2), round(h, 2), round(l, 2), round(c, 2), vol])
                px = c
            bars_1d.append([int(start.timestamp()), round(day_o, 2), round(day_h, 2), round(day_l, 2), round(px, 2), 1_500_000])
        _store_bars(sym, bars_5m, bars_1d)

    out_days = [x.isoformat() for x in reversed(days)]
    for day_str in out_days:
        compute_day_once(day_str, force=False)
    return out_days


def sync_history(symbols: list[str], provider, keys: dict[str, str], days: int = 10, source: str = "auto") -> dict:
    """Fetch past bars (Upstox -> Yahoo -> Mock) and precompute EOD summaries ONCE per day."""
    mode = getattr(provider, "name", "mock")
    if mode == "mock" and source != "yahoo":
        done_days = seed_mock_history(symbols, num_days=min(days, 7))
        return {"ok": True, "source": "mock", "days": done_days, "computed": len(done_days)}

    def worker(sym):
        try:
            if mode == "upstox" and isinstance(provider, UpstoxProvider) and sym in keys and source != "yahoo":
                b5, b1 = _fetch_upstox_symbol(provider, keys[sym], days=days)
            else:
                b5, b1 = _fetch_yahoo_symbol(sym, days=days)
                time.sleep(0.08)
            if b5:
                _store_bars(sym, b5, b1)
            return True
        except Exception:
            return False

    workers = 4 if mode == "upstox" else 4
    with ThreadPoolExecutor(max_workers=workers) as ex:
        ok_count = sum(1 for ok in ex.map(worker, symbols) if ok)

    all_days = list_dates()
    computed = 0
    for d in all_days:
        if compute_day_once(d, force=False):
            computed += 1
    return {"ok": True, "source": "upstox" if mode == "upstox" and source != "yahoo" else "yahoo", "symbols_synced": ok_count, "days": all_days, "computed": computed}


# ---------- Sandbox Option Orders Ledger ----------
def record_sandbox_order(order: dict) -> dict:
    created_at = order.get("created_at") or datetime.now(IST).isoformat(timespec="seconds")
    exit_px = round(float(order["exit_price"]), 2) if order.get("exit_price") is not None else None
    realized = round(float(order["realized_pnl"]), 2) if order.get("realized_pnl") is not None else None
    row_vals = (
        str(order.get("order_id") or ""),
        str(order.get("mode") or "mock"),
        created_at,
        str(order.get("underlying") or "").upper(),
        str(order.get("trading_symbol") or ""),
        str(order.get("instrument_token") or ""),
        str(order.get("expiry") or ""),
        float(order.get("strike") or 0),
        str(order.get("option_type") or "CE").upper(),
        str(order.get("side") or "BUY").upper(),
        int(order.get("lots") or 1),
        int(order.get("lot_size") or 1),
        int(order.get("quantity") or 1),
        str(order.get("product") or "I").upper(),
        str(order.get("order_type") or "MARKET").upper(),
        round(float(order.get("order_price") or 0), 2),
        exit_px,
        realized,
        str(order.get("status") or "PLACED").upper(),
        str(order.get("tag") or "live-dash"),
        json.dumps(order.get("raw") or {}),
    )
    with _DB_LOCK, _conn() as con:
        cur = con.execute(
            """
            INSERT INTO sandbox_orders
            (order_id, mode, created_at, underlying, trading_symbol, instrument_token, expiry, strike,
             option_type, side, lots, lot_size, quantity, product, order_type, order_price, exit_price, realized_pnl, status, tag, raw_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            row_vals,
        )
        con.commit()
        row = con.execute("SELECT * FROM sandbox_orders WHERE id = ?", (cur.lastrowid,)).fetchone()
    d = dict(row)
    d.pop("raw_json", None)
    return d


def list_sandbox_orders(limit: int = 100) -> list[dict]:
    with _DB_LOCK, _conn() as con:
        rows = con.execute(
            "SELECT * FROM sandbox_orders ORDER BY id DESC LIMIT ?",
            (int(limit),),
        ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d.pop("raw_json", None)
        out.append(d)
    return out


def get_sandbox_order(order_id: str) -> dict | None:
    with _DB_LOCK, _conn() as con:
        row = con.execute(
            "SELECT * FROM sandbox_orders WHERE order_id = ? OR CAST(id AS TEXT) = ? ORDER BY id DESC LIMIT 1",
            (str(order_id), str(order_id)),
        ).fetchone()
    if not row:
        return None
    d = dict(row)
    d.pop("raw_json", None)
    return d


def update_sandbox_order_status(
    order_id: str,
    status: str,
    order_price: float | None = None,
    exit_price: float | None = None,
    realized_pnl: float | None = None,
) -> dict | None:
    sets = ["status = ?"]
    vals: list = [status.upper()]
    if order_price is not None:
        sets.append("order_price = ?")
        vals.append(round(float(order_price), 2))
    if exit_price is not None:
        sets.append("exit_price = ?")
        vals.append(round(float(exit_price), 2))
    if realized_pnl is not None:
        sets.append("realized_pnl = ?")
        vals.append(round(float(realized_pnl), 2))
    vals.extend([str(order_id), str(order_id)])
    with _DB_LOCK, _conn() as con:
        con.execute(
            f"UPDATE sandbox_orders SET {', '.join(sets)} WHERE order_id = ? OR CAST(id AS TEXT) = ?",
            tuple(vals),
        )
        con.commit()
    return get_sandbox_order(order_id)
