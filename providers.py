"""Market data providers (Upstox v3/v2 + Mock) and F&O universe / token management."""
import csv
import gzip
import io
import json
import os
import random
import tempfile
import threading
import time
import urllib.parse
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import requests
from requests.adapters import HTTPAdapter

IST = ZoneInfo("Asia/Kolkata")
ROOT = Path(__file__).resolve().parent
IS_SERVERLESS = bool(os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV") or os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))


def _resolve_data_dir() -> Path:
    """Use DATA_DIR if configured, else ./data when writable, falling back to /tmp for read-only serverless hosts."""
    env_dir = (os.environ.get("DATA_DIR") or "").strip()
    if env_dir:
        p = Path(env_dir).expanduser().resolve()
        p.mkdir(parents=True, exist_ok=True)
        return p
    local_p = ROOT / "data"
    try:
        local_p.mkdir(parents=True, exist_ok=True)
        probe = local_p / ".write_probe"
        probe.touch(exist_ok=True)
        probe.unlink(missing_ok=True)
        return local_p
    except OSError:
        tmp_p = Path(tempfile.gettempdir()) / "live_dashboard_data"
        tmp_p.mkdir(parents=True, exist_ok=True)
        return tmp_p


DATA = _resolve_data_dir()
SETTINGS_PATH = DATA / "settings.json"
INSTRUMENTS_PATH = DATA / "instruments_nse.json"
FNO_CACHE_PATH = DATA / "fno_symbols.json"
WATCHLIST_CSV = ROOT / "watchlist.csv"

UPSTOX_BASE = "https://api.upstox.com"
UPSTOX_SANDBOX_BASE = "https://api-sandbox.upstox.com"
FO_CONTRACTS_PATH = DATA / "fo_contracts_nse.json"
INSTRUMENTS_URL = "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz"
NSE_FNO_URL = (
    "https://www.nseindia.com/api/NextApi/apiClient/marketWatchApi"
    "?functionName=getIndicesData&symbol=" + urllib.parse.quote("SECURITIES IN F&O")
)


def parse_ts(s: str) -> int:
    return int(datetime.fromisoformat(s).timestamp())


def load_settings() -> dict:
    try:
        data = json.loads(SETTINGS_PATH.read_text())
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def save_settings(patch: dict) -> dict:
    DATA.mkdir(parents=True, exist_ok=True)
    cur = load_settings()
    cur.update(patch)
    tmp = SETTINGS_PATH.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(cur, f, indent=2)
    os.replace(tmp, SETTINGS_PATH)
    return cur


def load_fno_symbols() -> list[str]:
    """Load NSE F&O equity symbols (live NSE cache, fallback to watchlist.csv)."""
    if FNO_CACHE_PATH.exists() and time.time() - FNO_CACHE_PATH.stat().st_mtime < 20 * 3600:
        try:
            cached = json.loads(FNO_CACHE_PATH.read_text())
            if isinstance(cached, list) and len(cached) > 50:
                return cached
        except Exception:
            pass
    try:
        r = requests.get(NSE_FNO_URL, headers={"User-Agent": "Mozilla/5.0"}, timeout=12)
        if r.ok:
            rows = r.json().get("data", {}).get("data", [])
            syms = sorted({row["symbol"].strip().upper() for row in rows if row.get("series") == "EQ" and row.get("symbol")})
            if len(syms) > 50:
                FNO_CACHE_PATH.write_text(json.dumps(syms))
                return syms
    except Exception:
        pass
    if FNO_CACHE_PATH.exists():
        try:
            cached = json.loads(FNO_CACHE_PATH.read_text())
            if isinstance(cached, list) and cached:
                return cached
        except Exception:
            pass
    if WATCHLIST_CSV.exists():
        with WATCHLIST_CSV.open() as f:
            return [row["symbol"].strip().upper() for row in csv.DictReader(f) if row.get("symbol", "").strip()]
    return []


def validate_upstox_token(token: str) -> tuple[bool, str]:
    """Validate an Upstox Access or Analytics token against Nifty 50 LTP."""
    token = (token or "").strip()
    if not token:
        return False, "Token cannot be empty."
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    try:
        r = requests.get(
            f"{UPSTOX_BASE}/v3/market-quote/ltp",
            params={"instrument_key": "NSE_INDEX|Nifty 50"},
            headers=headers,
            timeout=15,
        )
        if r.status_code in (401, 403):
            return False, f"Upstox rejected the token (HTTP {r.status_code}). Generate a fresh token and try again."
        if not r.ok:
            return False, f"Upstox returned HTTP {r.status_code}: {r.text[:160]}"
        data = r.json().get("data") or {}
        if not data:
            return False, "Upstox accepted the token but returned no quote data."
        return True, "Connected to Upstox."
    except requests.RequestException as e:
        return False, f"Could not reach Upstox ({type(e).__name__})."


class TokenRejectedError(RuntimeError):
    """Raised when Upstox returns 401/403 so the background loop pauses cleanly."""


class UpstoxProvider:
    name = "upstox"

    def __init__(self, token: str, rate_per_sec: float = 8.0):
        self.token = token.strip()
        self.s = requests.Session()
        adapter = HTTPAdapter(pool_connections=16, pool_maxsize=16)
        self.s.mount("https://", adapter)
        self.s.headers.update({"Authorization": f"Bearer {self.token}", "Accept": "application/json"})
        self.key_to_symbol: dict[str, str] = {}
        self._gap = 1.0 / max(1.0, float(rate_per_sec))
        self._next = 0.0
        self._rl = threading.Lock()
        self._daily_ok = 0

    def _throttle(self):
        with self._rl:
            now = time.monotonic()
            wait = self._next - now
            self._next = max(now, self._next) + self._gap
        if wait > 0:
            time.sleep(wait)

    def _get(self, path: str, **params):
        last = None
        attempts = 3 if IS_SERVERLESS else 5
        req_timeout = 8 if IS_SERVERLESS else 20
        for attempt in range(attempts):
            self._throttle()
            try:
                r = self.s.get(UPSTOX_BASE + path, params=params or None, timeout=req_timeout)
            except requests.RequestException as e:
                last = e
                time.sleep(0.5 if IS_SERVERLESS else (1 + attempt))
                continue
            if r.status_code == 429:
                last = RuntimeError("rate limited (429)")
                time.sleep((0.7 if IS_SERVERLESS else 2.0) * (attempt + 1))
                continue
            if r.status_code in (401, 403):
                raise TokenRejectedError(f"Upstox token rejected ({r.status_code}). Update your token in Upstox Setup.")
            if r.status_code >= 400:
                raise RuntimeError(f"HTTP {r.status_code} {r.text[:160]}")
            return r.json()
        raise RuntimeError(f"failed after retries: {last}")

    def load_instruments(self, symbols: list[str]) -> tuple[dict[str, str], list[str]]:
        need_eq = not (INSTRUMENTS_PATH.exists() and time.time() - INSTRUMENTS_PATH.stat().st_mtime < 86400)
        need_fo = not (FO_CONTRACTS_PATH.exists() and time.time() - FO_CONTRACTS_PATH.stat().st_mtime < 86400)
        if not need_eq and not need_fo:
            mp = json.loads(INSTRUMENTS_PATH.read_text())
        else:
            raw = requests.get(INSTRUMENTS_URL, timeout=60).content
            data = json.loads(gzip.GzipFile(fileobj=io.BytesIO(raw)).read())
            mp = {
                d["trading_symbol"]: d["instrument_key"]
                for d in data
                if d.get("segment") == "NSE_EQ" and d.get("instrument_type") == "EQ" and d.get("trading_symbol")
            }
            INSTRUMENTS_PATH.write_text(json.dumps(mp))
            sym_set = set(symbols)
            fo_map: dict[str, dict[str, dict]] = {}
            for d in data:
                if d.get("segment") != "NSE_FO" or d.get("instrument_type") not in ("CE", "PE"):
                    continue
                und = (d.get("asset_symbol") or d.get("underlying_symbol") or "").strip().upper()
                if sym_set and und not in sym_set:
                    continue
                ik = d.get("instrument_key")
                if not ik or not und:
                    continue
                exp_raw = d.get("expiry")
                if isinstance(exp_raw, (int, float)) and exp_raw > 1e11:
                    exp_str = str(datetime.fromtimestamp(exp_raw / 1000.0, IST).date())
                else:
                    exp_str = str(exp_raw or "")[:10]
                fo_map.setdefault(und, {})[ik] = {
                    "instrument_key": ik,
                    "trading_symbol": d.get("trading_symbol") or "",
                    "expiry": exp_str,
                    "strike_price": float(d.get("strike_price") or 0),
                    "instrument_type": d.get("instrument_type"),
                    "lot_size": int(d.get("lot_size") or d.get("minimum_lot") or 1),
                }
            FO_CONTRACTS_PATH.write_text(json.dumps(fo_map))
        out, missing = {}, []
        for s in symbols:
            if s in mp:
                out[s] = mp[s]
            else:
                missing.append(s)
        self.key_to_symbol = {v: k for k, v in out.items()}
        return out, missing

    def quotes_ltp(self, inst_keys: list[str]) -> dict[str, float]:
        """Batch live last_price keyed directly by exact instrument_key (for options / Watch History)."""
        keys = [k for k in dict.fromkeys(inst_keys) if k and not k.startswith("MOCK_")]
        out: dict[str, float] = {}
        for i in range(0, len(keys), 200):
            chunk = keys[i:i + 200]
            try:
                j = self._get("/v3/market-quote/ohlc", instrument_key=",".join(chunk), interval="1d")
            except TokenRejectedError:
                raise
            except Exception:
                j = self._get("/v2/market-quote/ltp", instrument_key=",".join(chunk))
            for k, v in (j.get("data") or {}).items():
                if not isinstance(v, dict):
                    continue
                ik = v.get("instrument_token") or k
                if ik and v.get("last_price") is not None:
                    out[ik] = float(v["last_price"])
        return out

    def option_chain_two_expiries(
        self,
        underlying_key: str,
        symbol: str,
        spot_px: float | None = None,
        window: int = 5,
    ) -> dict:
        """Fetch next 2 expiries and ATM-centered stock option contracts (CE & PE) from Upstox."""
        today_str = str(datetime.now(IST).date())
        contract_by_key: dict[str, dict] = {}
        expiries_set: set[str] = set()

        try:
            res_c = self._get("/v2/option/contract", instrument_key=underlying_key)
            for c in res_c.get("data") or []:
                ik = c.get("instrument_key")
                exp = str(c.get("expiry") or "")[:10]
                if not ik or not exp or exp < today_str:
                    continue
                expiries_set.add(exp)
                contract_by_key[ik] = {
                    "instrument_key": ik,
                    "trading_symbol": c.get("trading_symbol") or "",
                    "expiry": exp,
                    "strike_price": float(c.get("strike_price") or 0),
                    "instrument_type": c.get("instrument_type") or "",
                    "lot_size": int(c.get("lot_size") or c.get("minimum_lot") or 1),
                }
        except TokenRejectedError:
            raise
        except Exception:
            pass

        if not contract_by_key and FO_CONTRACTS_PATH.exists():
            try:
                cached_fo = json.loads(FO_CONTRACTS_PATH.read_text()).get(symbol.upper(), {})
                for ik, info in cached_fo.items():
                    exp = str(info.get("expiry") or "")[:10]
                    if exp >= today_str:
                        expiries_set.add(exp)
                        contract_by_key[ik] = info
            except Exception:
                pass

        expiries = sorted(expiries_set)[:2]
        rows: list[dict] = []
        resolved_spot = spot_px

        for exp in expiries:
            chain_items = []
            try:
                res_oc = self._get("/v2/option/chain", instrument_key=underlying_key, expiry_date=exp)
                chain_items = res_oc.get("data") or []
            except TokenRejectedError:
                raise
            except Exception:
                chain_items = []

            if not chain_items:
                # Fallback build from static contracts + live quotes
                by_strike: dict[float, dict] = {}
                c_keys = []
                for ik, info in contract_by_key.items():
                    if info.get("expiry") == exp:
                        st = float(info.get("strike_price") or 0)
                        bkt = by_strike.setdefault(st, {"expiry": exp, "strike_price": st, "call_options": None, "put_options": None})
                        side_key = "call_options" if info.get("instrument_type") == "CE" else "put_options"
                        bkt[side_key] = {"instrument_key": ik, "market_data": {}}
                        c_keys.append(ik)
                if by_strike:
                    strikes_sorted = sorted(by_strike.keys())
                    if resolved_spot:
                        atm_idx = min(range(len(strikes_sorted)), key=lambda i: abs(strikes_sorted[i] - resolved_spot))
                        picked = strikes_sorted[max(0, atm_idx - window):atm_idx + window + 1]
                    else:
                        mid = len(strikes_sorted) // 2
                        picked = strikes_sorted[max(0, mid - window):mid + window + 1]
                    sub_keys = []
                    for st in picked:
                        for sk in ("call_options", "put_options"):
                            if by_strike[st][sk]:
                                sub_keys.append(by_strike[st][sk]["instrument_key"])
                    ltp_map = self.quotes_ltp(sub_keys) if sub_keys else {}
                    for st in picked:
                        it = by_strike[st]
                        for sk in ("call_options", "put_options"):
                            if it[sk]:
                                ik = it[sk]["instrument_key"]
                                it[sk]["market_data"] = {"ltp": ltp_map.get(ik, 0.0), "oi": 0}
                    chain_items = [by_strike[st] for st in picked]

            if not chain_items:
                continue

            if resolved_spot is None:
                for it in chain_items:
                    if it.get("underlying_spot_price"):
                        resolved_spot = float(it["underlying_spot_price"])
                        break

            chain_items.sort(key=lambda x: float(x.get("strike_price") or 0))
            if resolved_spot:
                atm_idx = min(range(len(chain_items)), key=lambda i: abs(float(chain_items[i].get("strike_price") or 0) - resolved_spot))
            else:
                atm_idx = len(chain_items) // 2
            sliced = chain_items[max(0, atm_idx - window):atm_idx + window + 1]

            for idx, it in enumerate(sliced):
                strike = float(it.get("strike_price") or 0)
                st_lbl = int(strike) if strike.is_integer() else strike
                ce_raw = it.get("call_options") or {}
                pe_raw = it.get("put_options") or {}
                ce_ik = ce_raw.get("instrument_key")
                pe_ik = pe_raw.get("instrument_key")
                ce_meta = contract_by_key.get(ce_ik, {})
                pe_meta = contract_by_key.get(pe_ik, {})
                lot = int(ce_meta.get("lot_size") or pe_meta.get("lot_size") or 1)
                ce_md = ce_raw.get("market_data") or {}
                pe_md = pe_raw.get("market_data") or {}
                rows.append({
                    "expiry": exp,
                    "strike": strike,
                    "is_atm": sliced[idx] is sliced[atm_idx - max(0, atm_idx - window)],
                    "lot_size": lot,
                    "ce": {
                        "instrument_key": ce_ik,
                        "trading_symbol": ce_meta.get("trading_symbol") or f"{symbol.upper()} {exp} {st_lbl} CE",
                        "ltp": round(float(ce_md.get("ltp") or 0), 2),
                        "oi": int(ce_md.get("oi") or 0),
                        "lot_size": lot,
                    } if ce_ik else None,
                    "pe": {
                        "instrument_key": pe_ik,
                        "trading_symbol": pe_meta.get("trading_symbol") or f"{symbol.upper()} {exp} {st_lbl} PE",
                        "ltp": round(float(pe_md.get("ltp") or 0), 2),
                        "oi": int(pe_md.get("oi") or 0),
                        "lot_size": lot,
                    } if pe_ik else None,
                })

        return {
            "symbol": symbol.upper(),
            "underlying_key": underlying_key,
            "spot": round(float(resolved_spot), 2) if resolved_spot else None,
            "expiries": expiries,
            "rows": rows,
            "source": "upstox",
        }

    def intraday_5m(self, key: str, fallback_if_empty: bool = False) -> list[list]:
        ek = urllib.parse.quote(key, safe="")
        j = self._get(f"/v3/historical-candle/intraday/{ek}/minutes/5")
        rows = j.get("data", {}).get("candles", [])
        if not rows and fallback_if_empty:
            today = datetime.now(IST).date()
            frm = today - timedelta(days=7)
            jh = self._get(f"/v3/historical-candle/{ek}/minutes/5/{today}/{frm}")
            rows = jh.get("data", {}).get("candles", [])
        c = [[parse_ts(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5])] for r in rows]
        c.sort(key=lambda x: x[0])
        if c and fallback_if_empty:
            latest_d = datetime.fromtimestamp(c[-1][0], IST).date()
            c = [x for x in c if datetime.fromtimestamp(x[0], IST).date() == latest_d]
        return c

    def _daily_attempts(self, key: str, days: int):
        today = datetime.now(IST).date()
        yest = today - timedelta(days=1)
        ek = urllib.parse.quote(key, safe="")
        f = lambda d, n: d - timedelta(days=n)
        return [
            f"/v3/historical-candle/{ek}/days/1/{yest}/{f(yest, days)}",
            f"/v3/historical-candle/{ek}/days/1/{yest}/{f(yest, 6)}",
            f"/v2/historical-candle/{ek}/day/{yest}/{f(yest, days)}",
            f"/v3/historical-candle/{ek}/days/1/{today}/{f(today, days)}",
        ]

    def daily(self, key: str, days: int = 12) -> list[list]:
        attempts = self._daily_attempts(key, days)
        order = [self._daily_ok] + [i for i in range(len(attempts)) if i != self._daily_ok]
        errors = []
        for i in order:
            try:
                j = self._get(attempts[i])
                rows = j.get("data", {}).get("candles", [])
                if rows:
                    self._daily_ok = i
                    c = [[parse_ts(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5])] for r in rows]
                    c.sort(key=lambda x: x[0])
                    return c
                errors.append(f"variant {i}: empty")
            except TokenRejectedError:
                raise
            except Exception as e:
                errors.append(f"variant {i}: {e}")
        raise RuntimeError(" | ".join(errors))

    def ltp(self, keys: list[str]) -> dict[str, float]:
        """Batch live prices via v3 OHLC (or v2 LTP fallback), up to 400 symbols per request."""
        out: dict[str, float] = {}
        for i in range(0, len(keys), 400):
            chunk = keys[i:i + 400]
            try:
                j = self._get("/v3/market-quote/ohlc", instrument_key=",".join(chunk), interval="1d")
            except TokenRejectedError:
                raise
            except Exception:
                j = self._get("/v2/market-quote/ltp", instrument_key=",".join(chunk))
            for v in (j.get("data") or {}).values():
                if not isinstance(v, dict):
                    continue
                sym = self.key_to_symbol.get(v.get("instrument_token"))
                if sym and v.get("last_price") is not None:
                    out[sym] = float(v["last_price"])
        return out


class MockProvider:
    """Realistic IST simulated F&O session for testing without an Upstox token."""
    name = "mock"

    def __init__(self):
        self._cache_day = None
        self._candles: dict[str, list[list]] = {}
        self._daily: dict[str, list[list]] = {}

    def load_instruments(self, symbols: list[str]) -> tuple[dict[str, str], list[str]]:
        return {s: s for s in symbols}, []

    def _build_session(self, sym: str):
        day = datetime.now(IST).date()
        if self._cache_day != day:
            self._candles.clear()
            self._daily.clear()
            self._cache_day = day
        if sym in self._candles:
            return
        rng = random.Random(f"{sym}:{day}")
        base = rng.uniform(180, 3200)
        # Assign distinct intraday archetypes so Auto Watchlist shows realistic CB setups after 10:00
        archetype = rng.random()
        drift_post10 = 0.0
        pre10_vol = 0.0024
        post10_vol = 0.0009
        if archetype < 0.14:
            drift_post10 = rng.uniform(0.0004, 0.0009)     # steady bullish trend after 10:00
            pre10_vol = 0.0014
            post10_vol = 0.0007
        elif archetype < 0.28:
            drift_post10 = -rng.uniform(0.0004, 0.0009)    # steady bearish trend after 10:00
            pre10_vol = 0.0014
            post10_vol = 0.0007

        now = datetime.now(IST)
        start = now.replace(hour=9, minute=15, second=0, microsecond=0)
        # If outside live hours, simulate a full session up to 15:25 so CB & indicators are visible
        if now.weekday() >= 5 or now.hour < 9 or (now.hour == 9 and now.minute < 15) or now.hour >= 16:
            end = start.replace(hour=15, minute=25)
        else:
            end = min(now, start.replace(hour=15, minute=25))

        t = start
        px = base
        bars = []
        pre10_hi = base
        pre10_lo = base
        while t <= end:
            after_10 = (t.hour, t.minute) > (10, 0)
            if not after_10:
                step = rng.gauss(0, pre10_vol)
            elif drift_post10 != 0.0:
                step = drift_post10 + rng.gauss(0, post10_vol)
            else:
                # Mean-reverting sideways chop after 10:00 inside the 09:15-10:00 range
                mid = (pre10_hi + pre10_lo) / 2
                step = (mid - px) / max(px, 1.0) * 0.25 + rng.gauss(0, post10_vol * 0.7)
            o = px
            c = max(5.0, o * (1 + step))
            if not drift_post10 and after_10:
                c = min(pre10_hi * 0.998, max(pre10_lo * 1.002, c))
            h = max(o, c) * (1 + abs(rng.gauss(0, 0.0007)))
            l = min(o, c) * (1 - abs(rng.gauss(0, 0.0007)))
            if not drift_post10 and after_10:
                h = min(pre10_hi * 0.999, h)
                l = max(pre10_lo * 1.001, l)
            if not after_10:
                pre10_hi = max(pre10_hi, h)
                pre10_lo = min(pre10_lo, l)
            vol = rng.randint(18000, 140000) if after_10 and drift_post10 else rng.randint(6000, 50000)
            bars.append([int(t.timestamp()), round(o, 2), round(h, 2), round(l, 2), round(c, 2), vol])
            px = c
            t += timedelta(minutes=5)

        self._candles[sym] = bars
        # Build prior day H/L slightly inside or near today's range so PD break scenarios appear naturally
        pd_c = base * (1 + rng.gauss(0, 0.004))
        pd_h = max(base, pd_c) * (1 + rng.uniform(0.002, 0.008))
        pd_l = min(base, pd_c) * (1 - rng.uniform(0.002, 0.008))
        yest = start.replace(hour=0, minute=0) - timedelta(days=1)
        while yest.weekday() >= 5:
            yest -= timedelta(days=1)
        self._daily[sym] = [[int(yest.timestamp()), round(pd_c * 0.998, 2), round(pd_h, 2), round(pd_l, 2), round(pd_c, 2), 1_200_000]]

    def intraday_5m(self, key: str) -> list[list]:
        self._build_session(key)
        return [list(b) for b in self._candles[key]]

    def daily(self, key: str, days: int = 12) -> list[list]:
        self._build_session(key)
        return [list(b) for b in self._daily[key]]

    def ltp(self, keys: list[str]) -> dict[str, float]:
        out = {}
        for k in keys:
            self._build_session(k)
            bars = self._candles[k]
            if bars:
                out[k] = round(bars[-1][4] * (1 + random.gauss(0, 0.0004)), 2)
        return out

    @staticmethod
    def _next_two_monthly_expiries() -> list[str]:
        today = datetime.now(IST).date()
        expiries = []
        y, m = today.year, today.month
        for _ in range(4):
            nxt_m = m + 1 if m < 12 else 1
            nxt_y = y if m < 12 else y + 1
            d = datetime(nxt_y, nxt_m, 1, tzinfo=IST).date() - timedelta(days=1)
            while d.weekday() != 3:  # Thursday
                d -= timedelta(days=1)
            if d >= today:
                expiries.append(str(d))
                if len(expiries) == 2:
                    break
            y, m = nxt_y, nxt_m
        return expiries

    @staticmethod
    def _mock_step(spot: float) -> float:
        if spot < 100:
            return 2.5
        if spot < 300:
            return 5.0
        if spot < 800:
            return 10.0
        if spot < 1600:
            return 20.0
        if spot < 3500:
            return 50.0
        return 100.0

    def _mock_option_price(self, sym: str, spot: float, strike: float, opt_type: str, exp_idx: int) -> float:
        intrinsic = max(0.0, spot - strike) if opt_type == "CE" else max(0.0, strike - spot)
        dist = abs(spot - strike) / max(spot, 1.0)
        time_val = spot * (0.018 + 0.009 * exp_idx) * max(0.08, 1.0 - dist * 10.0)
        jitter = random.Random(f"opt:{sym}:{strike}:{opt_type}:{int(time.time() // 15)}").uniform(0.985, 1.015)
        return round(max(0.5, (intrinsic + time_val) * jitter), 2)

    def option_chain_two_expiries(
        self,
        underlying_key: str,
        symbol: str,
        spot_px: float | None = None,
        window: int = 5,
    ) -> dict:
        sym = symbol.upper()
        self._build_session(sym)
        spot = spot_px or (self._candles.get(sym, [[0, 0, 0, 0, 1000.0]])[-1][4])
        step = self._mock_step(spot)
        atm = round(spot / step) * step
        lot_size = int(max(100, round(500000 / max(spot, 50) / 25) * 25))
        expiries = self._next_two_monthly_expiries()
        rows = []
        for ei, exp in enumerate(expiries):
            exp_tag = datetime.fromisoformat(exp).strftime("%d%b").upper()
            for k in range(-window, window + 1):
                strike = round(atm + k * step, 2)
                st_lbl = int(strike) if float(strike).is_integer() else strike
                ce_ltp = self._mock_option_price(sym, spot, strike, "CE", ei)
                pe_ltp = self._mock_option_price(sym, spot, strike, "PE", ei)
                rows.append({
                    "expiry": exp,
                    "strike": strike,
                    "is_atm": k == 0,
                    "lot_size": lot_size,
                    "ce": {
                        "instrument_key": f"MOCK_FO|{sym}|{exp}|{st_lbl}|CE",
                        "trading_symbol": f"{sym} {exp_tag} {st_lbl} CE",
                        "ltp": ce_ltp,
                        "oi": random.Random(f"oi:{sym}:{exp}:{st_lbl}:CE").randint(50000, 950000),
                        "lot_size": lot_size,
                    },
                    "pe": {
                        "instrument_key": f"MOCK_FO|{sym}|{exp}|{st_lbl}|PE",
                        "trading_symbol": f"{sym} {exp_tag} {st_lbl} PE",
                        "ltp": pe_ltp,
                        "oi": random.Random(f"oi:{sym}:{exp}:{st_lbl}:PE").randint(50000, 950000),
                        "lot_size": lot_size,
                    },
                })
        return {
            "symbol": sym,
            "underlying_key": underlying_key,
            "spot": round(float(spot), 2),
            "expiries": expiries,
            "rows": rows,
            "source": "mock",
        }

    def quotes_ltp(self, inst_keys: list[str]) -> dict[str, float]:
        out = {}
        for ik in inst_keys:
            parts = ik.split("|")
            if len(parts) == 5 and parts[0] == "MOCK_FO":
                _, sym, exp, st_s, opt_type = parts
                self._build_session(sym)
                spot = self._candles.get(sym, [[0, 0, 0, 0, 1000.0]])[-1][4]
                exp_idx = 0 if exp == (self._next_two_monthly_expiries() or [exp])[0] else 1
                out[ik] = self._mock_option_price(sym, spot, float(st_s), opt_type, exp_idx)
        return out


class UpstoxSandboxClient:
    """Order execution client strictly bound to https://api-sandbox.upstox.com."""

    def __init__(self, sandbox_token: str):
        self.token = (sandbox_token or "").strip()
        self.s = requests.Session()
        self.s.headers.update({
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        })

    def place_order(
        self,
        instrument_token: str,
        side: str,
        quantity: int,
        product: str = "I",
        order_type: str = "MARKET",
        price: float = 0.0,
        tag: str = "live-dash",
    ) -> dict:
        if not self.token:
            raise RuntimeError("Upstox Sandbox Token is required. Save it in Setup -> Sandbox API.")
        payload = {
            "quantity": int(quantity),
            "product": product if product in ("I", "D") else "I",
            "validity": "DAY",
            "price": float(price) if order_type == "LIMIT" else 0.0,
            "tag": str(tag or "live-dash")[:20],
            "instrument_token": instrument_token,
            "order_type": order_type if order_type in ("MARKET", "LIMIT") else "MARKET",
            "transaction_type": side.upper(),
            "disclosed_quantity": 0,
            "trigger_price": 0,
            "is_amo": False,
        }
        last_err = None
        for path in ("/v3/order/place", "/v2/order/place"):
            try:
                r = self.s.post(UPSTOX_SANDBOX_BASE + path, json=payload, timeout=20)
            except requests.RequestException as e:
                last_err = str(e)
                continue
            if r.status_code in (401, 403):
                raise TokenRejectedError(f"Sandbox token rejected ({r.status_code}). Generate a fresh Sandbox token.")
            body = {}
            try:
                body = r.json()
            except Exception:
                pass
            if r.ok:
                data = body.get("data") or {}
                oids = data.get("order_ids") or ([data["order_id"]] if data.get("order_id") else [])
                return {"order_id": oids[0] if oids else "", "order_ids": oids, "raw": body}
            if r.status_code in (404, 405):
                last_err = f"HTTP {r.status_code}"
                continue
            msgs = "; ".join(str(e.get("message") or e) for e in (body.get("errors") or []))
            raise RuntimeError(msgs or f"Sandbox HTTP {r.status_code}: {r.text[:180]}")
        raise RuntimeError(last_err or "Sandbox order request failed")

    def cancel_order(self, order_id: str) -> dict:
        if not self.token:
            raise RuntimeError("Upstox Sandbox Token is required.")
        r = self.s.delete(
            UPSTOX_SANDBOX_BASE + "/v2/order/cancel",
            params={"order_id": order_id},
            timeout=20,
        )
        if r.status_code in (401, 403):
            raise TokenRejectedError(f"Sandbox token rejected ({r.status_code}).")
        if not r.ok:
            raise RuntimeError(f"Sandbox cancel failed ({r.status_code}): {r.text[:180]}")
        return r.json()

    def get_order_details(self, order_id: str) -> dict | None:
        if not self.token or not order_id:
            return None
        try:
            r = self.s.get(
                UPSTOX_SANDBOX_BASE + "/v2/order/details",
                params={"order_id": order_id},
                timeout=10,
            )
            if r.ok:
                return (r.json() or {}).get("data")
        except Exception:
            pass
        return None
