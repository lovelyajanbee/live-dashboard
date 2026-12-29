const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const f2 = v => (v == null || !isFinite(v) ? "–" : Number(v).toFixed(2));
const pctStr = v => (v == null || !isFinite(v) ? "–" : `${v > 0 ? "+" : ""}${Number(v).toFixed(2)}%`);
const fmtVol = v => (v >= 1e5 ? (v / 1e5).toFixed(1) + "L" : v >= 1e3 ? (v / 1e3).toFixed(1) + "K" : String(Math.round(v || 0)));

const jget = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch { return d; } };
const jset = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

// Persisted Preferences (synchronized between localStorage and backend data/settings.json)
let prefs = jget("ld-prefs", {
  theme: "light",
  auto_refresh: true,
  alerts: { enabled: false, sound: false, desktop: false, condition: "aligned_last" },
  layers: { cb: true, pd: true, f15: true, vwap: true, ema: false, vol: true },
  active_list: "all",      // "all" | "bull" | "bear"
  filters: { cb: "all", pd: "all", f15: "all", aligned: false },
  sort_key: "cb_sort",
  sort_dir: -1,
  top_n: 5,
  cb_start: "09:15",
  cb_end: "10:00",
  chart_prev_session: true,
  order_dock_open: true,
  pos_refresh_sec: 30,
  custom_lists: { Bull: [], Bear: [] },
});

function normalizeFixedLists(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = { Bull: [], Bear: [] };
  ["Bull", "Bear"].forEach(name => {
    let vals = src[name];
    if (!Array.isArray(vals)) {
      const k = Object.keys(src).find(x => x.trim().toLowerCase() === name.toLowerCase());
      vals = k ? src[k] : [];
    }
    const seen = new Set();
    out[name] = (Array.isArray(vals) ? vals : []).reduce((acc, s) => {
      const sym = String(s || "").trim().toUpperCase();
      if (sym && !seen.has(sym)) { seen.add(sym); acc.push(sym); }
      return acc;
    }, []);
  });
  return out;
}

function normalizeActiveList(val) {
  const v = String(val || "").trim().toLowerCase();
  if (v === "bull" || v === "custom:bull") return "bull";
  if (v === "bear" || v === "custom:bear") return "bear";
  return "all";
}

prefs.custom_lists = normalizeFixedLists(prefs.custom_lists);
prefs.active_list = normalizeActiveList(prefs.active_list);

let rows = [];
let bySymbol = {};
let shownSymbols = [];
let selectedSym = jget("ld-sel", null);
let lastCandleSync = null;
let knownCb = new Set();
let cbInitialized = false;
let currentBars = [];
let currentMeta = null;
let currentSessionStartTs = null;
let searchText = jget("ld-search", "");

let replayActive = false;
let replayDay = null;
let replayMinute = 45;
let replayTimer = null;
let replayDates = [];

function savePrefs(patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (["alerts", "layers", "filters"].includes(k) && typeof v === "object" && v !== null) {
      prefs[k] = { ...(prefs[k] || {}), ...v };
    } else if (k === "custom_lists") {
      prefs.custom_lists = normalizeFixedLists(v);
    } else if (k === "active_list") {
      prefs.active_list = normalizeActiveList(v);
    } else {
      prefs[k] = v;
    }
  }
  jset("ld-prefs", prefs);
  try { localStorage.setItem("ld-theme", prefs.theme === "dark" ? "dark" : "light"); } catch {}
  fetch("/api/prefs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }).catch(() => {});
}

function hydrateFromServerPrefs(sp) {
  if (!sp || typeof sp !== "object") return;
  prefs = {
    ...prefs,
    ...sp,
    alerts: { ...prefs.alerts, ...(sp.alerts || {}) },
    layers: { ...prefs.layers, ...(sp.layers || {}) },
    filters: { ...prefs.filters, ...(sp.filters || {}) },
    custom_lists: normalizeFixedLists(sp.custom_lists || prefs.custom_lists),
    active_list: normalizeActiveList(sp.active_list || prefs.active_list),
  };
  jset("ld-prefs", prefs);
  try { localStorage.setItem("ld-theme", prefs.theme === "dark" ? "dark" : "light"); } catch {}
  applyPrefsToUI();
}

// ---------- Theme ----------
function isDark() { return document.documentElement.classList.contains("dark"); }
function chartPalette() {
  return isDark()
    ? { bg: "#07090d", text: "#7e8799", grid: "rgba(255,255,255,0.045)", line: "rgba(255,255,255,0.1)", up: "#22d184", down: "#ff4d6d" }
    : { bg: "#ffffff", text: "#647084", grid: "#eff2f6", line: "#d9dee6", up: "#1f9d5c", down: "#d6455d" };
}
function applyThemeUI() {
  const dark = isDark();
  const isMob = window.innerWidth <= 860;
  $("themeBtn").textContent = isMob ? (dark ? "☀" : "☾") : (dark ? "☀ Light" : "☾ Dark");
  $("themeBtn").title = dark ? "Switch to Light theme" : "Switch to Dark theme";
  const metaTc = document.querySelector('meta[name="theme-color"]');
  if (metaTc) metaTc.setAttribute("content", dark ? "#070a0f" : "#eef1f5");
  const p = chartPalette();
  if (chart) {
    chart.applyOptions({
      layout: { background: { color: p.bg }, textColor: p.text },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      timeScale: { borderColor: p.line },
      rightPriceScale: { borderColor: p.line },
    });
    candleSeries.applyOptions({ upColor: p.up, downColor: p.down, wickUpColor: p.up, wickDownColor: p.down });
  }
}
$("themeBtn").onclick = () => {
  document.documentElement.classList.toggle("dark");
  savePrefs({ theme: isDark() ? "dark" : "light" });
  applyThemeUI();
};

// ---------- TradingView Lightweight Charts (Reference-style) ----------
const pal = chartPalette();
const chart = LightweightCharts.createChart($("chart"), {
  layout: { background: { color: pal.bg }, textColor: pal.text, fontFamily: "JetBrains Mono", fontSize: 11 },
  grid: { vertLines: { color: pal.grid }, horzLines: { color: pal.grid } },
  crosshair: { mode: 0 },
  rightPriceScale: { borderColor: pal.line },
  timeScale: {
    borderColor: pal.line,
    timeVisible: true,
    secondsVisible: false,
    rightOffset: 6,
    tickMarkFormatter: ts => new Date(ts * 1000).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }),
  },
  localization: {
    timeFormatter: ts => new Date(ts * 1000).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }),
  },
});

const candleSeries = chart.addCandlestickSeries({
  upColor: pal.up, downColor: pal.down, borderVisible: false, wickUpColor: pal.up, wickDownColor: pal.down,
});
const volSeries = chart.addHistogramSeries({ priceFormat: { type: "volume" }, priceScaleId: "vol" });
chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
const vwapSeries = chart.addLineSeries({ color: "#3b82f6", lineWidth: 1.5, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });
const ema9Series = chart.addLineSeries({ color: "#f59e0b", lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
const ema21Series = chart.addLineSeries({ color: "#a855f7", lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });

new ResizeObserver(() => {
  chart.applyOptions({ width: $("chart").clientWidth, height: $("chart").clientHeight });
}).observe($("chart"));

let pdLines = [];

function recenter() {
  chart.priceScale("right").applyOptions({ autoScale: true });
  chart.timeScale().fitContent();
}
$("recenterBtn").onclick = recenter;

function updateLegend(bar) {
  if (!bar) { $("legend").innerHTML = ""; return; }
  const chg = bar.open ? ((bar.close - bar.open) / bar.open) * 100 : 0;
  const cls = bar.close >= bar.open ? "up" : "down";
  $("legend").innerHTML =
    `<span>O ${f2(bar.open)}</span><span>H ${f2(bar.high)}</span><span>L ${f2(bar.low)}</span>` +
    `<span class="${cls}">C ${f2(bar.close)} (${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%)</span>` +
    `<span>V ${fmtVol(bar.volume)}</span>`;
}

chart.subscribeCrosshairMove(param => {
  const c = param?.seriesData?.get(candleSeries);
  if (c) {
    const v = param.seriesData.get(volSeries);
    updateLegend({ ...c, volume: v ? v.value : 0 });
  } else if (currentBars.length) {
    updateLegend(currentBars[currentBars.length - 1]);
  }
});

// Synced canvas overlay (CB consolidation box, breakout level, 15m OR zone)
function drawOverlayLoop() {
  const cv = $("chartOverlay");
  const wrap = $("chart");
  const dpr = window.devicePixelRatio || 1;
  const W = wrap.clientWidth;
  const H = wrap.clientHeight;
  if (W && H) {
    if (cv.width !== W * dpr || cv.height !== H * dpr) {
      cv.width = W * dpr; cv.height = H * dpr;
      cv.style.width = W + "px"; cv.style.height = H + "px";
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    if (currentMeta && currentBars.length) {
      const ts = chart.timeScale();
      const pw = ts.width();
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, pw, Math.max(0, H - 26));
      ctx.clip();

      const lay = prefs.layers || {};
      const xSess = currentSessionStartTs ? (ts.timeToCoordinate(currentSessionStartTs) ?? 0) : 0;
      if (currentSessionStartTs && currentBars.length && currentBars[0].time < currentSessionStartTs && xSess > 4) {
        ctx.save();
        ctx.setLineDash([3, 4]);
        ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(xSess, 0);
        ctx.lineTo(xSess, H - 26);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = "rgba(148, 163, 184, 0.8)";
        ctx.font = "600 9.5px JetBrains Mono, monospace";
        ctx.fillText("TODAY", xSess + 4, 12);
        ctx.restore();
      }
      if (lay.cb && currentMeta.cb && currentMeta.cb_level != null && currentMeta.cb_ts) {
        const yBrk = candleSeries.priceToCoordinate(currentMeta.cb_level);
        const xBrk = ts.timeToCoordinate(currentMeta.cb_ts);
        if (yBrk != null && xBrk != null) {
          const idx = currentBars.findIndex(b => b.time === currentMeta.cb_ts);
          let step = 8;
          if (idx >= 0 && idx + 1 < currentBars.length) {
            const xn = ts.timeToCoordinate(currentBars[idx + 1].time);
            if (xn != null) step = Math.abs(xn - xBrk);
          } else if (idx > 0) {
            const xp = ts.timeToCoordinate(currentBars[idx - 1].time);
            if (xp != null) step = Math.abs(xBrk - xp);
          }
          const halfW = Math.max(4, Math.min(24, step)) * 1.5;
          const col = currentMeta.cb === "up" ? "#22d184" : "#ff4d6d";
          ctx.strokeStyle = col;
          ctx.lineWidth = 2;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(xBrk - halfW, yBrk);
          ctx.lineTo(xBrk + halfW, yBrk);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
  }
  requestAnimationFrame(drawOverlayLoop);
}
requestAnimationFrame(drawOverlayLoop);

function renderChartData(fit = false) {
  const lay = prefs.layers || {};
  candleSeries.setData(currentBars);
  volSeries.setData(
    lay.vol
      ? currentBars.map(b => ({ time: b.time, value: b.volume, color: b.close >= b.open ? "rgba(34,209,132,0.35)" : "rgba(255,77,109,0.35)" }))
      : []
  );
  vwapSeries.setData(lay.vwap && currentBars.length ? window.ChartOverlays.vwap(currentBars) : []);
  ema9Series.setData(lay.ema && currentBars.length ? window.ChartOverlays.ema(currentBars, 9) : []);
  ema21Series.setData(lay.ema && currentBars.length ? window.ChartOverlays.ema(currentBars, 21) : []);

  pdLines.forEach(l => candleSeries.removePriceLine(l));
  pdLines = [];
  if (lay.pd && currentMeta) {
    if (currentMeta.prev_high != null) pdLines.push(candleSeries.createPriceLine({ price: currentMeta.prev_high, color: "#a855f7", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "PDH" }));
    if (currentMeta.prev_low != null) pdLines.push(candleSeries.createPriceLine({ price: currentMeta.prev_low, color: "#fb923c", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "PDL" }));
  }
  if (lay.f15 && currentMeta) {
    if (currentMeta.first_high != null) pdLines.push(candleSeries.createPriceLine({ price: currentMeta.first_high, color: "#3b82f6", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "15m H" }));
    if (currentMeta.first_low != null) pdLines.push(candleSeries.createPriceLine({ price: currentMeta.first_low, color: "#0ea5e9", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "15m L" }));
  }

  const markers = [];
  if (lay.cb && currentMeta?.cb_ts) {
    const up = currentMeta.cb === "up";
    markers.push({
      time: currentMeta.cb_ts,
      position: up ? "belowBar" : "aboveBar",
      color: up ? "#22d184" : "#ff4d6d",
      shape: up ? "arrowUp" : "arrowDown",
      text: `CB ${currentMeta.cb_time}`,
    });
  }
  candleSeries.setMarkers(markers);

  if (currentBars.length) updateLegend(currentBars[currentBars.length - 1]);
  renderChartHeader();
  if (fit) recenter();
}

function renderChartHeader() {
  const m = currentMeta;
  if (!m) return;
  $("chartSym").textContent = m.symbol;
  const cls = (m.chg_pct || 0) >= 0 ? "up" : "down";
  const pxVal = m.ltp != null ? m.ltp : m.close;
  $("chartPrice").innerHTML = `₹${f2(pxVal)} <span class="${cls}">${pctStr(m.chg_pct)}</span>`;
  const badges = [];
  if (m.cb) badges.push(`<span class="tag-sm ${m.cb}">CB ${m.cb === "up" ? "▲" : "▼"} ${m.cb_time}</span>`);
  if (m.pd_break) badges.push(`<span class="tag-sm ${m.pd_break}">PD ${m.pd_break === "up" ? "▲" : "▼"}</span>`);
  if (m.first_break) badges.push(`<span class="tag-sm ${m.first_break}">15m ${m.first_break === "up" ? "▲" : "▼"}</span>`);
  $("chartBadges").innerHTML = badges.join("");

  $("kvPdh").textContent = f2(m.prev_high);
  $("kvPdl").textContent = f2(m.prev_low);
  $("kv15h").textContent = f2(m.first_high);
  $("kv15l").textContent = f2(m.first_low);
  $("kvCb").textContent = m.cb_high != null ? `${f2(m.cb_low)} – ${f2(m.cb_high)}` : "–";
  $("kvAtCb").textContent = m.cb
    ? `PD ${m.pd_at_cb || "–"} · 15m ${m.first_at_cb || "–"}`
    : `Waiting >${prefs.cb_end || "10:00"}`;

  if ($("mkPdh")) {
    $("mkPdh").textContent = f2(m.prev_high);
    $("mkPdl").textContent = f2(m.prev_low);
    $("mk15h").textContent = f2(m.first_high);
    $("mk15l").textContent = f2(m.first_low);
    $("mkCb").textContent = m.cb ? `${m.cb === "up" ? "▲" : "▼"} ${m.cb_time}` : "–";
  }
}

const isMobileViewport = () => window.innerWidth <= 860;
let mobileView = "watchlist";

function setMobileView(view) {
  mobileView = view;
  document.body.dataset.mobView = view;
  document.querySelectorAll("#mobileNav .mnav-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.mnav === view);
  });
  if (view === "chart") {
    requestAnimationFrame(() => {
      const wrap = $("chart");
      if (wrap && wrap.clientWidth && wrap.clientHeight) {
        chart.applyOptions({ width: wrap.clientWidth, height: wrap.clientHeight });
        if (currentBars.length) recenter();
      }
    });
  } else if (view === "options") {
    if (selectedSym && !replayActive && typeof loadOptionContracts === "function") {
      loadOptionContracts(selectedSym, false);
    }
    if (typeof loadSandboxOrders === "function") loadSandboxOrders(false);
  }
}

document.querySelectorAll("#mobileNav .mnav-btn").forEach(btn => {
  btn.onclick = () => setMobileView(btn.dataset.mnav);
});
window.addEventListener("resize", () => {
  applyThemeUI();
  if (isMobileViewport() && mobileView === "chart") {
    const wrap = $("chart");
    if (wrap && wrap.clientWidth && wrap.clientHeight) {
      chart.applyOptions({ width: wrap.clientWidth, height: wrap.clientHeight });
    }
  }
});

// ---------- Direct Browser -> Upstox Market Data Feed V3 WebSocket (LTPC, active chart only) ----------
let directWs = null;
let wsTargetSym = null;
let wsTargetKey = null;
let wsSubbedKey = null;
let wsReconnectTimer = null;
let wsBackoffMs = 2000;
let wsTokenSaved = "";
try { wsTokenSaved = (localStorage.getItem("ld-ws-token") || "").trim(); } catch {}
let wsEnabled = false;
try { wsEnabled = localStorage.getItem("ld-ws-enabled") === "1" && !!wsTokenSaved; } catch {}

function syncWsSwitchUI(enabled = wsEnabled) {
  const on = !!enabled;
  const btn = $("wsSwitchBtn");
  if (btn) {
    btn.classList.toggle("on", on);
    btn.classList.toggle("off", !on);
    btn.setAttribute("aria-pressed", String(on));
  }
  if ($("wsSwitchTxt")) $("wsSwitchTxt").textContent = on ? "WS ON" : "WS OFF";
  if ($("wsEnabledChk")) $("wsEnabledChk").checked = on;
}

function setWsBadge(st) {
  const b = $("wsBadge");
  if (!b) return;
  if (replayActive || !st) {
    b.hidden = true;
    return;
  }
  b.hidden = false;
  const s = st.status || "idle";
  b.className = "ws-badge " + (s === "connected" ? "live" : s === "paused" ? "paused" : s === "error" ? "err" : "");
  b.textContent = s === "connected" ? "WS LTPC" : s === "connecting" ? "WS…" : s === "paused" ? "WS OFF" : s === "error" ? "WS Err" : "WS";
  b.title = st.error ? `WS Error: ${st.error}` : `Direct Browser Upstox V3 LTPC (${st.symbol || "active chart"})`;
}

// Zero-dependency Protobuf wire decoder for MarketDataFeedV3 FeedResponse -> LTPC
function _pbVarint(u8, pos) {
  let val = 0n, shift = 0n;
  while (pos < u8.length) {
    const b = u8[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, pos];
    shift += 7n;
  }
  throw new Error("Truncated varint");
}
function _pbFields(u8, start = 0, end = u8.length) {
  const out = [];
  let pos = start;
  while (pos < end) {
    const [tag, p1] = _pbVarint(u8, pos);
    pos = p1;
    const fno = Number(tag >> 3n), wt = Number(tag & 7n);
    if (wt === 0) {
      const [v, p2] = _pbVarint(u8, pos);
      pos = p2;
      out.push([fno, wt, v]);
    } else if (wt === 1) {
      if (pos + 8 > end) break;
      out.push([fno, wt, pos]);
      pos += 8;
    } else if (wt === 2) {
      const [ln, p2] = _pbVarint(u8, pos);
      const len = Number(ln);
      pos = p2;
      if (pos + len > end) break;
      out.push([fno, wt, [pos, pos + len]]);
      pos += len;
    } else if (wt === 5) {
      if (pos + 4 > end) break;
      out.push([fno, wt, pos]);
      pos += 4;
    } else break;
  }
  return out;
}
function _pbDecodeLtpc(u8, dv, start, end) {
  const res = {};
  for (const [fno, wt, val] of _pbFields(u8, start, end)) {
    if (fno === 1 && wt === 1) res.ltp = dv.getFloat64(val, true);
    else if (fno === 2 && wt === 0) res.ltt = Number(val);
    else if (fno === 3 && wt === 0) res.ltq = Number(val);
    else if (fno === 4 && wt === 1) res.cp = dv.getFloat64(val, true);
  }
  return res;
}
function decodeUpstoxFeedResponse(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  const td = new TextDecoder("utf-8");
  let curTs = 0;
  const feeds = {};
  for (const [fno, wt, val] of _pbFields(u8)) {
    if (fno === 3 && wt === 0) curTs = Number(val);
    else if (fno === 2 && wt === 2) {
      let key = "", ltpc = null;
      for (const [mf, mw, mv] of _pbFields(u8, val[0], val[1])) {
        if (mf === 1 && mw === 2) key = td.decode(u8.subarray(mv[0], mv[1]));
        else if (mf === 2 && mw === 2) {
          for (const [ff, fw, fv] of _pbFields(u8, mv[0], mv[1])) {
            if (ff === 1 && fw === 2) { ltpc = _pbDecodeLtpc(u8, dv, fv[0], fv[1]); break; }
            if (ff === 2 && fw === 2) {
              for (const [sf, sw, sv] of _pbFields(u8, fv[0], fv[1])) {
                if ((sf === 1 || sf === 2) && sw === 2) {
                  for (const [lf, lw, lv] of _pbFields(u8, sv[0], sv[1])) {
                    if (lf === 1 && lw === 2) { ltpc = _pbDecodeLtpc(u8, dv, lv[0], lv[1]); break; }
                  }
                }
              }
            }
          }
        }
      }
      if (key && ltpc && ltpc.ltp != null) feeds[key] = ltpc;
    }
  }
  return { curTs, feeds };
}

function sendWsCtrl(ws, method, instKey) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !instKey) return;
  const msg = JSON.stringify({
    guid: Math.random().toString(36).slice(2, 14),
    method,
    data: { mode: "ltpc", instrumentKeys: [instKey] },
  });
  ws.send(new TextEncoder().encode(msg));
}

function closeChartStream(keepBadgePaused = false) {
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (directWs) {
    const ws = directWs;
    directWs = null;
    try { if (wsSubbedKey) sendWsCtrl(ws, "unsub", wsSubbedKey); } catch {}
    wsSubbedKey = null;
    try { ws.close(); } catch {}
  }
  wsSubbedKey = null;
  setWsBadge(keepBadgePaused ? { status: "paused" } : null);
}

function applyChartLiveTick(tick) {
  if (!tick || replayActive || tick.symbol !== selectedSym || !currentBars.length) return;
  const px = Number(tick.ltp);
  if (!isFinite(px) || px <= 0) return;

  const last = currentBars[currentBars.length - 1];
  const rawTs = Number(tick.ltt || 0);
  const tickSec = rawTs > 1e11 ? Math.floor(rawTs / 1000) : (rawTs > 0 ? Math.floor(rawTs) : Math.floor(Date.now() / 1000));
  const barTime = Math.floor(tickSec / 300) * 300;

  let activeBar = last;
  if (barTime > last.time && (barTime - last.time) <= 3600) {
    activeBar = { time: barTime, open: px, high: px, low: px, close: px, volume: 0 };
    currentBars.push(activeBar);
  } else {
    activeBar.close = px;
    if (px > activeBar.high) activeBar.high = px;
    if (px < activeBar.low) activeBar.low = px;
  }
  candleSeries.update({
    time: activeBar.time,
    open: activeBar.open,
    high: activeBar.high,
    low: activeBar.low,
    close: activeBar.close,
  });
  updateLegend(activeBar);

  if (currentMeta && currentMeta.symbol === selectedSym) {
    currentMeta.ltp = px;
    currentMeta.close = px;
    const base = Number(currentMeta.prev_close || tick.cp || 0);
    if (base > 0) currentMeta.chg_pct = ((px - base) / base) * 100;
    renderChartHeader();
  }
  if (bySymbol[selectedSym]) {
    bySymbol[selectedSym].ltp = px;
    if (currentMeta && currentMeta.chg_pct != null) bySymbol[selectedSym].chg_pct = currentMeta.chg_pct;
  }
}

async function authorizeUpstoxWs(token) {
  const resp = await fetch("https://api.upstox.com/v3/feed/market-data-feed/authorize", {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (resp.status === 401 || resp.status === 403) {
    const err = new Error(`WebSocket token rejected (HTTP ${resp.status})`);
    err.fatal = true;
    throw err;
  }
  if (!resp.ok) throw new Error(`Authorize failed (HTTP ${resp.status})`);
  const j = await resp.json();
  const uri = j?.data?.authorizedRedirectUri || j?.data?.authorized_redirect_uri;
  if (!uri) throw new Error("Missing WebSocket redirect URI");
  return uri;
}

async function ensureDirectWsConnected() {
  if (!wsEnabled || !wsTokenSaved || !wsTargetKey || replayActive || document.hidden) return;
  if (directWs && (directWs.readyState === WebSocket.OPEN || directWs.readyState === WebSocket.CONNECTING)) {
    if (directWs.readyState === WebSocket.OPEN && wsSubbedKey !== wsTargetKey) {
      if (wsSubbedKey) sendWsCtrl(directWs, "unsub", wsSubbedKey);
      sendWsCtrl(directWs, "sub", wsTargetKey);
      wsSubbedKey = wsTargetKey;
      setWsBadge({ status: "connected", symbol: wsTargetSym });
    }
    return;
  }
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  setWsBadge({ status: "connecting", symbol: wsTargetSym });
  try {
    const uri = await authorizeUpstoxWs(wsTokenSaved);
    if (!wsEnabled || replayActive || document.hidden) return;
    const ws = new WebSocket(uri);
    ws.binaryType = "arraybuffer";
    directWs = ws;
    ws.onopen = () => {
      if (directWs !== ws) return;
      wsBackoffMs = 2000;
      if (wsTargetKey) {
        sendWsCtrl(ws, "sub", wsTargetKey);
        wsSubbedKey = wsTargetKey;
      }
      setWsBadge({ status: "connected", symbol: wsTargetSym });
    };
    ws.onmessage = ev => {
      if (directWs !== ws || !(ev.data instanceof ArrayBuffer)) return;
      try {
        const { curTs, feeds } = decodeUpstoxFeedResponse(ev.data);
        const vals = wsTargetKey ? feeds[wsTargetKey] : null;
        if (vals && vals.ltp != null) {
          applyChartLiveTick({
            symbol: wsTargetSym,
            ltp: Math.round(vals.ltp * 100) / 100,
            ltt: vals.ltt || curTs || Date.now(),
            cp: vals.cp ? Math.round(vals.cp * 100) / 100 : null,
          });
        }
      } catch {}
    };
    ws.onerror = () => {
      if (directWs === ws) setWsBadge({ status: "error", error: "WebSocket connection error", symbol: wsTargetSym });
    };
    ws.onclose = () => {
      if (directWs === ws) {
        directWs = null;
        wsSubbedKey = null;
        if (wsEnabled && wsTokenSaved && !replayActive && !document.hidden) {
          setWsBadge({ status: "connecting", symbol: wsTargetSym });
          const delay = wsBackoffMs;
          wsBackoffMs = Math.min(30000, wsBackoffMs * 2);
          wsReconnectTimer = setTimeout(() => ensureDirectWsConnected(), delay);
        } else {
          setWsBadge({ status: wsEnabled ? "idle" : "paused", symbol: wsTargetSym });
        }
      }
    };
  } catch (err) {
    setWsBadge({ status: "error", error: err?.message || "WS auth failed", symbol: wsTargetSym });
    if (!err?.fatal && wsEnabled && !replayActive && !document.hidden) {
      const delay = wsBackoffMs;
      wsBackoffMs = Math.min(30000, wsBackoffMs * 2);
      wsReconnectTimer = setTimeout(() => ensureDirectWsConnected(), delay);
    }
  }
}

function connectChartStream(sym, instKey) {
  wsTargetSym = sym;
  if (instKey) wsTargetKey = instKey;
  if (!sym || !wsTargetKey || replayActive || document.hidden) {
    closeChartStream(false);
    return;
  }
  if (!wsEnabled || !wsTokenSaved) {
    closeChartStream(true);
    return;
  }
  ensureDirectWsConnected();
}

async function selectSymbol(sym, fit = true, openChartOnMobile = false) {
  selectedSym = sym;
  jset("ld-sel", sym);
  document.querySelectorAll("#wlBody tr").forEach(tr => tr.classList.toggle("sel", tr.dataset.s === sym));
  if (openChartOnMobile && isMobileViewport()) setMobileView("chart");
  try {
    const prevFlag = prefs.chart_prev_session !== false ? "1" : "0";
    const url = replayActive && replayDay
      ? `/api/history/candles?date=${encodeURIComponent(replayDay)}&sym=${encodeURIComponent(sym)}&m=${replayMinute}&prev=${prevFlag}`
      : `/api/candles/${encodeURIComponent(sym)}?prev=${prevFlag}`;
    const res = await (await fetch(url)).json();
    if (selectedSym !== sym) return;
    currentBars = (res.candles || []).map(r => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] }));
    currentMeta = res.meta || bySymbol[sym] || null;
    if (currentMeta && currentMeta.ltp == null && currentMeta.close != null) currentMeta.ltp = currentMeta.close;
    currentSessionStartTs = res.session_start_ts || null;
    renderChartData(fit);
    if (!replayActive) connectChartStream(sym, res.instrument_key || sym);
    else closeChartStream(false);
    if (!replayActive && typeof loadOptionContracts === "function" && (!isMobileViewport() || mobileView === "options")) {
      loadOptionContracts(sym, false);
    }
  } catch (e) {
    console.error(e);
  }
}

function syncLayerPills() {
  const lay = prefs.layers || {};
  document.querySelectorAll("#layerPills .pill-btn[data-layer]").forEach(b => {
    b.classList.toggle("on", !!lay[b.dataset.layer]);
  });
  $("prevSessBtn").classList.toggle("on", prefs.chart_prev_session !== false);
}
$("layerPills").onclick = e => {
  const prevBtn = e.target.closest("#prevSessBtn");
  if (prevBtn) {
    const nextVal = !(prefs.chart_prev_session !== false);
    savePrefs({ chart_prev_session: nextVal });
    syncLayerPills();
    $("chartPrevSel").checked = nextVal;
    if (selectedSym) selectSymbol(selectedSym, true);
    return;
  }
  const b = e.target.closest(".pill-btn[data-layer]");
  if (!b) return;
  const k = b.dataset.layer;
  savePrefs({ layers: { [k]: !prefs.layers[k] } });
  syncLayerPills();
  renderChartData(false);
};

// ---------- Fixed Bull & Bear Watchlists + Click-Only Dropdown Menus ----------
function fixedLists() {
  prefs.custom_lists = normalizeFixedLists(prefs.custom_lists);
  return prefs.custom_lists;
}

function setActiveTab(mode) {
  savePrefs({ active_list: normalizeActiveList(mode) });
  closeAllWatchlistMenus();
  applyTabUI();
  renderWatchlist();
}

function applyTabUI() {
  const mode = normalizeActiveList(prefs.active_list);
  const lists = fixedLists();
  $("tabAll").classList.toggle("active", mode === "all");
  $("tabBull").classList.toggle("active", mode === "bull");
  $("tabBear").classList.toggle("active", mode === "bear");
  $("bullCount").textContent = lists.Bull.length;
  $("bearCount").textContent = lists.Bear.length;
}

$("tabAll").onclick = () => setActiveTab("all");
$("tabBull").onclick = () => setActiveTab("bull");
$("tabBear").onclick = () => setActiveTab("bear");

function toggleSymbolInFixedList(listName, sym) {
  if (listName !== "Bull" && listName !== "Bear") return;
  sym = String(sym || "").trim().toUpperCase();
  if (!sym) return;
  const lists = fixedLists();
  const next = { Bull: [...lists.Bull], Bear: [...lists.Bear] };
  const idx = next[listName].indexOf(sym);
  if (idx >= 0) next[listName].splice(idx, 1);
  else next[listName].push(sym);
  savePrefs({ custom_lists: next });
  applyTabUI();
  renderWatchlist();
}

// Click-only dropdown state
let rowMenuSym = null;

function closeSaveMenu() {
  const menu = $("saveMenu");
  const btn = $("saveMenuBtn");
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function closeRowListMenu() {
  rowMenuSym = null;
  const menu = $("rowListMenu");
  if (menu) menu.hidden = true;
}

function closeAllWatchlistMenus() {
  closeSaveMenu();
  closeRowListMenu();
}

function openSaveMenu() {
  closeRowListMenu();
  const menu = $("saveMenu");
  const btn = $("saveMenuBtn");
  if (!menu || !btn) return;
  const cnt = shownSymbols.length;
  $("saveMenuTitle").textContent = `Save ${cnt} filtered stock${cnt === 1 ? "" : "s"}`;
  menu.querySelectorAll("[data-save-action^='add-'], [data-save-action^='replace-']").forEach(el => {
    el.disabled = cnt === 0;
  });
  menu.hidden = false;
  btn.setAttribute("aria-expanded", "true");
}

if ($("saveMenuBtn")) {
  $("saveMenuBtn").onclick = e => {
    e.stopPropagation();
    const menu = $("saveMenu");
    if (menu && menu.hidden) openSaveMenu();
    else closeSaveMenu();
  };
}

if ($("saveMenu")) {
  $("saveMenu").onclick = e => {
    e.stopPropagation();
    const item = e.target.closest("[data-save-action]");
    if (!item || item.disabled) return;
    const action = item.dataset.saveAction;
    const lists = fixedLists();
    const next = { Bull: [...lists.Bull], Bear: [...lists.Bear] };
    if (action === "add-bull") {
      next.Bull = [...new Set([...next.Bull, ...shownSymbols])];
      pushInfoToast(`Added ${shownSymbols.length} filtered stock${shownSymbols.length === 1 ? "" : "s"} to Bull`);
    } else if (action === "add-bear") {
      next.Bear = [...new Set([...next.Bear, ...shownSymbols])];
      pushInfoToast(`Added ${shownSymbols.length} filtered stock${shownSymbols.length === 1 ? "" : "s"} to Bear`);
    } else if (action === "replace-bull") {
      next.Bull = [...new Set(shownSymbols)];
      pushInfoToast(`Replaced Bull with ${next.Bull.length} filtered stock${next.Bull.length === 1 ? "" : "s"}`);
    } else if (action === "replace-bear") {
      next.Bear = [...new Set(shownSymbols)];
      pushInfoToast(`Replaced Bear with ${next.Bear.length} filtered stock${next.Bear.length === 1 ? "" : "s"}`);
    } else if (action === "clear-bull") {
      next.Bull = [];
      pushInfoToast("Cleared Bull watchlist");
    } else if (action === "clear-bear") {
      next.Bear = [];
      pushInfoToast("Cleared Bear watchlist");
    }
    savePrefs({ custom_lists: next });
    closeSaveMenu();
    applyTabUI();
    renderWatchlist();
  };
}

function updateRowListMenuChecks() {
  if (!rowMenuSym) return;
  const lists = fixedLists();
  $("rowListMenuTitle").textContent = rowMenuSym;
  $("rlmBullChk").textContent = lists.Bull.includes(rowMenuSym) ? "✓" : "";
  $("rlmBearChk").textContent = lists.Bear.includes(rowMenuSym) ? "✓" : "";
}

function openRowListMenu(sym, anchorEl) {
  closeSaveMenu();
  const menu = $("rowListMenu");
  if (!menu || !anchorEl) return;
  if (rowMenuSym === sym && !menu.hidden) {
    closeRowListMenu();
    return;
  }
  rowMenuSym = sym;
  updateRowListMenuChecks();
  menu.hidden = false;
  const rect = anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth || 152;
  const mh = menu.offsetHeight || 104;
  let left = rect.left;
  let top = rect.bottom + 4;
  if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
  if (left < 8) left = 8;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

if ($("rowListMenu")) {
  $("rowListMenu").onclick = e => e.stopPropagation();
}
if ($("rlmBullBtn")) {
  $("rlmBullBtn").onclick = () => {
    if (!rowMenuSym) return;
    toggleSymbolInFixedList("Bull", rowMenuSym);
    updateRowListMenuChecks();
    closeRowListMenu();
  };
}
if ($("rlmBearBtn")) {
  $("rlmBearBtn").onclick = () => {
    if (!rowMenuSym) return;
    toggleSymbolInFixedList("Bear", rowMenuSym);
    updateRowListMenuChecks();
    closeRowListMenu();
  };
}

document.addEventListener("click", e => {
  if (!e.target.closest("#saveMenuWrap") && !e.target.closest("#rowListMenu") && !e.target.closest("[data-star]")) {
    closeAllWatchlistMenus();
  }
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape") closeAllWatchlistMenus();
});
document.querySelector(".wl-scroll")?.addEventListener("scroll", closeRowListMenu, { passive: true });

// ---------- Watchlist Filtering & Column Sorting ----------
const brkTag = v => (v === "up" ? '<span class="tag-sm up">▲</span>' : v === "down" ? '<span class="tag-sm down">▼</span>' : '<span class="tag-sm flat">–</span>');
const dirVal = v => (v === "up" ? 2 : v === "down" ? 1 : 0);

function sortValue(r, key) {
  if (key === "cb_sort") {
    if (!r.cb) return null;
    return (r.cb === "up" ? 1e12 : -1e12) + (r.cb_ts || 0);
  }
  if (key === "pd_break" || key === "first_break") {
    return r[key] ? dirVal(r[key]) : null;
  }
  if (key === "logic_status") {
    return r.logic_status === "worked" ? 3 : r.logic_status === "partial" ? 2 : 1;
  }
  if (key === "gradual_score") {
    return Math.abs(r.gradual_score || 0);
  }
  return r[key];
}

function filteredRows() {
  const q = $("searchInput").value.trim().toUpperCase();
  const mode = normalizeActiveList(prefs.active_list);
  const lists = fixedLists();
  const bullSet = new Set(lists.Bull);
  const bearSet = new Set(lists.Bear);
  const fl = prefs.filters || {};

  let list = rows.filter(r => {
    if (mode === "bull" && !bullSet.has(r.symbol)) return false;
    if (mode === "bear" && !bearSet.has(r.symbol)) return false;
    if (q && !r.symbol.includes(q)) return false;
    if (fl.cb && fl.cb !== "all" && r.cb !== fl.cb) return false;
    if (fl.pd && fl.pd !== "all" && r.pd_break !== fl.pd) return false;
    if (fl.f15 && fl.f15 !== "all" && r.first_break !== fl.f15) return false;
    if (fl.aligned && !r.aligned_live && !r.aligned_at_cb) return false;
    return true;
  });

  const sk = prefs.sort_key || "cb_sort";
  const sd = prefs.sort_dir || -1;
  list.sort((a, b) => {
    const va = sortValue(a, sk);
    const vb = sortValue(b, sk);
    if (va == null && vb == null) return a.symbol.localeCompare(b.symbol);
    if (va == null) return 1;
    if (vb == null) return -1;
    if (va === vb) return a.symbol.localeCompare(b.symbol);
    return (va > vb ? 1 : -1) * sd;
  });
  return list;
}

function renderSortHeaders() {
  const sk = prefs.sort_key || "cb_sort";
  const sd = prefs.sort_dir || -1;
  document.querySelectorAll("#wlTable th[data-sort]").forEach(th => {
    const base = th.dataset.label || th.textContent.replace(/[▲▼\s]+$/, "");
    th.dataset.label = base;
    const active = th.dataset.sort === sk;
    th.classList.toggle("sorted", active);
    th.textContent = active ? `${base} ${sd > 0 ? "▲" : "▼"}` : base;
  });
}

function renderWatchlist(flashSet = new Set()) {
  const lists = fixedLists();
  const bullSet = new Set(lists.Bull);
  const bearSet = new Set(lists.Bear);
  $("allCount").textContent = rows.length;
  $("bullCount").textContent = lists.Bull.length;
  $("bearCount").textContent = lists.Bear.length;

  const list = filteredRows();
  shownSymbols = list.map(r => r.symbol);
  const mode = normalizeActiveList(prefs.active_list);
  $("shownInfo").textContent = `${list.length}`;
  renderSortHeaders();

  const tbody = $("wlBody");
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted" style="text-align:center;padding:22px 8px">${
      mode === "bull"
        ? "Bull watchlist is empty. Filter stocks in All F&amp;O and click the save icon (or ☆ on a row)."
        : mode === "bear"
          ? "Bear watchlist is empty. Filter stocks in All F&amp;O and click the save icon (or ☆ on a row)."
          : "No symbols match current filters."
    }</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(r => {
    const chgCls = (r.chg_pct || 0) >= 0 ? "up" : "down";
    const p930Cls = (r.post15_pct || 0) >= 0 ? "up" : "down";
    const scrVal = Math.abs(r.gradual_score ?? r.post15_pct ?? 0);
    const cbCell = r.cb
      ? `<span class="tag-sm ${r.cb}">${r.cb === "up" ? "▲" : "▼"} ${r.cb_time}</span>`
      : '<span class="muted">–</span>';
    const st = r.logic_status || "missed";
    const lgIcon = st === "worked" ? "✓" : st === "partial" ? "◐" : "✗";
    const inBull = bullSet.has(r.symbol);
    const inBear = bearSet.has(r.symbol);
    const starCls = inBull && inBear ? "in-both" : inBull ? "in-bull" : inBear ? "in-bear" : "";
    const starTitle = inBull && inBear ? "In Bull & Bear (click to change)" : inBull ? "In Bull (click to change)" : inBear ? "In Bear (click to change)" : "Save to Bull or Bear";
    return `<tr data-s="${esc(r.symbol)}" class="${r.symbol === selectedSym ? "sel" : ""} ${flashSet.has(r.symbol) ? "new-flash" : ""}">
      <td class="sym-cell"><button class="star-btn ${starCls}" data-star="${esc(r.symbol)}" type="button" title="${starTitle}" aria-haspopup="menu">${inBull || inBear ? "★" : "☆"}</button><span class="sym-name">${esc(r.symbol)}</span></td>
      <td class="num">${f2(r.ltp)}</td>
      <td class="num ${chgCls}">${pctStr(r.chg_pct)}</td>
      <td class="num ${p930Cls} desktop-col">${pctStr(r.post15_pct)}</td>
      <td class="num ${p930Cls}">${f2(scrVal)}</td>
      <td>${cbCell}</td>
      <td class="ctr desktop-col">${brkTag(r.pd_break)}</td>
      <td class="ctr desktop-col">${brkTag(r.first_break)}</td>
      <td class="ctr desktop-col"><span class="logic-badge ${st}" title="${esc(st.toUpperCase())}">${lgIcon}</span></td>
    </tr>`;
  }).join("");

  tbody.querySelectorAll("tr[data-s]").forEach(tr => {
    tr.onclick = e => {
      const star = e.target.closest("[data-star]");
      if (star) { e.stopPropagation(); openRowListMenu(star.dataset.star, star); return; }
      selectSymbol(tr.dataset.s, true, true);
    };
  });
}

document.querySelectorAll(".fchip[data-fg]").forEach(btn => {
  btn.onclick = () => {
    const g = btn.dataset.fg;
    const v = btn.dataset.fv;
    savePrefs({ filters: { [g]: v } });
    applyFilterUI();
    renderWatchlist();
  };
});
$("onlyAligned").onchange = () => {
  savePrefs({ filters: { aligned: $("onlyAligned").checked } });
  renderWatchlist();
};
$("resetFiltersBtn").onclick = () => {
  $("searchInput").value = "";
  searchText = "";
  jset("ld-search", "");
  savePrefs({ filters: { cb: "all", pd: "all", f15: "all", aligned: false } });
  applyFilterUI();
  renderWatchlist();
};
$("searchInput").oninput = () => {
  searchText = $("searchInput").value;
  jset("ld-search", searchText);
  renderWatchlist();
};

document.querySelectorAll("#wlTable th[data-sort]").forEach(th => {
  th.onclick = () => {
    const k = th.dataset.sort;
    const nextDir = prefs.sort_key === k ? -(prefs.sort_dir || -1) : (k === "symbol" ? 1 : -1);
    savePrefs({ sort_key: k, sort_dir: nextDir });
    renderWatchlist();
  };
});

function applyFilterUI() {
  const fl = prefs.filters || {};
  document.querySelectorAll(".fchip[data-fg]").forEach(b => {
    b.classList.toggle("active", (fl[b.dataset.fg] || "all") === b.dataset.fv);
  });
  $("onlyAligned").checked = !!fl.aligned;
  $("searchInput").value = searchText || "";
}

// Collapse watchlist
let wlCollapsed = jget("ld-wl-col", false);
function applyCollapse() {
  $("wlPanel").classList.toggle("collapsed", wlCollapsed);
  $("workspace").classList.toggle("wl-collapsed", wlCollapsed);
  $("wlCollapse").textContent = wlCollapsed ? "▶" : "◀";
}
$("wlCollapse").onclick = () => { wlCollapsed = !wlCollapsed; jset("ld-wl-col", wlCollapsed); applyCollapse(); };
$("wlExpandMobile").onclick = () => {
  wlCollapsed = false;
  jset("ld-wl-col", false);
  applyCollapse();
  if (isMobileViewport()) setMobileView("watchlist");
};
applyCollapse();

// Keyboard Up/Down navigation
document.addEventListener("keydown", e => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const tag = document.activeElement?.tagName;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
  if (!shownSymbols.length) return;
  e.preventDefault();
  const idx = shownSymbols.indexOf(selectedSym);
  const next = Math.max(0, Math.min(shownSymbols.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
  selectSymbol(shownSymbols[next], true);
  document.querySelector(`#wlBody tr[data-s="${CSS.escape(shownSymbols[next])}"]`)?.scrollIntoView({ block: "nearest" });
});

// ---------- Alerts (Configurable from Setup) ----------
function beep() {
  if (!prefs.alerts?.sound) return;
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    osc.frequency.value = 880;
    osc.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.16);
  } catch {}
}

function pushInfoToast(text) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = text;
  $("toastContainer").prepend(el);
  setTimeout(() => el.remove(), 4500);
}

function pushAlertToast(r) {
  const el = document.createElement("div");
  el.className = `toast ${r.cb}`;
  el.innerHTML = `<strong>${esc(r.symbol)}</strong> · CB ${r.cb === "up" ? "▲" : "▼"} at ${esc(r.cb_time)}<br><span class="muted">LTP ₹${f2(r.ltp)} (${pctStr(r.chg_pct)})</span>`;
  el.onclick = () => { selectSymbol(r.symbol, true, true); el.remove(); };
  $("toastContainer").prepend(el);
  setTimeout(() => el.remove(), 8000);
}

function alertMatchesCondition(r, cond) {
  if (!r || !r.cb) return false;
  if (cond === "aligned_last") {
    return Boolean(r.aligned_live && r.cb_in_last_candle);
  }
  if (cond === "aligned") {
    return Boolean(r.aligned_live || r.aligned_at_cb);
  }
  return true;
}

function triggerAlertsFor(newRows) {
  const al = prefs.alerts || {};
  if (!al.enabled && !al.desktop) return;
  const cond = al.condition || "aligned_last";
  const matched = newRows.filter(r => alertMatchesCondition(r, cond));
  if (!matched.length) return;
  if (al.enabled) {
    matched.forEach(r => pushAlertToast(r));
    beep();
  }
  if (al.desktop && "Notification" in window && Notification.permission === "granted") {
    const label = cond === "aligned_last" ? "PD+15m+CB · Last Candle" : (cond === "aligned" ? "PD+15m+CB Aligned" : "CB Breakout");
    matched.slice(0, 5).forEach(r => {
      const n = new Notification(`${r.symbol} CB ${r.cb === "up" ? "▲" : "▼"}`, {
        body: `${label} @ ${r.cb_time} · LTP ₹${f2(r.ltp)} (${pctStr(r.chg_pct)})`,
        tag: `ld-cb-${r.symbol}`,
      });
      n.onclick = () => {
        try { window.focus(); } catch {}
        selectSymbol(r.symbol, true, true);
        n.close();
      };
    });
  }
}

// ---------- Data Polling (Backend Cache Only) ----------
let nextSyncAtMs = 0;

function syncFetchSwitchUI(enabled) {
  const on = enabled !== false;
  const btn = $("fetchSwitchBtn");
  if (btn) {
    btn.classList.toggle("on", on);
    btn.classList.toggle("off", !on);
    btn.setAttribute("aria-pressed", String(on));
  }
  if ($("fetchSwitchTxt")) $("fetchSwitchTxt").textContent = on ? "Fetch ON" : "Fetch OFF";
  if ($("fetchEnabledChk")) $("fetchEnabledChk").checked = on;
}

function renderStatus(st) {
  if (!st) return;
  syncWsSwitchUI(wsEnabled);
  const isUpstox = st.mode === "upstox";
  const fetchOn = st.fetch_enabled !== false;
  syncFetchSwitchUI(fetchOn);
  const hasErr = !!(st.token_error || st.last_error);
  $("statusDot").className = "dot " + (hasErr ? "err" : (isUpstox && !fetchOn) ? "paused" : isUpstox ? "live" : "");
  $("statusText").textContent = isUpstox
    ? (st.token_error ? "Upstox Token Error" : !fetchOn ? `Upstox OFF · ${st.symbols_count} F&O` : `Upstox · ${st.symbols_count} F&O`)
    : `Demo · ${st.symbols_count} F&O`;
  const cTime = st.last_candle_sync ? st.last_candle_sync.slice(11, 16) : "–";
  const nTime = st.next_sync_at ? st.next_sync_at.slice(11, 16) : "–";
  if (st.next_sync_at) {
    const parsed = Date.parse(st.next_sync_at);
    if (isFinite(parsed)) nextSyncAtMs = parsed;
  }
  const mktTag = st.market_open ? "" : " (Closed)";
  $("syncMeta").textContent = st.syncing
    ? "Backend syncing…"
    : (isUpstox && !fetchOn)
      ? `Fetching OFF · ${st.candles_loaded || 0} cached · PD ${st.pd_loaded}/${st.pd_total}`
      : `5m ${cTime} → ${nTime}${mktTag} · PD ${st.pd_loaded}/${st.pd_total}`;
  $("modeUpstox").classList.toggle("active", st.mode === "upstox");
  $("modeMock").classList.toggle("active", st.mode === "mock");
}

let latestTopBull = [];
let latestTopBear = [];

function renderLiveLeaders() {
  const n = prefs.top_n === 10 ? 10 : 5;
  $("top5Btn").classList.toggle("primary", n === 5);
  $("top10Btn").classList.toggle("primary", n === 10);

  const mk = (list, side) => {
    const slice = (list || []).slice(0, n);
    if (!slice.length) return '<div class="muted" style="font-size:11px">Waiting for post-15m breakout…</div>';
    return slice.map((r, i) => {
      const st = r.logic_status || "missed";
      const lg = st === "worked" ? "✓" : st === "partial" ? "◐" : "✗";
      const cbTxt = r.cb ? `CB ${r.cb === "up" ? "▲" : "▼"} ${r.cb_time}` : "Pre-CB";
      const scr = Math.abs(r.gradual_score ?? r.post15_pct ?? 0);
      return `<button class="live-top-item ${side}" data-lsym="${esc(r.symbol)}" type="button">
        <div class="lti-top"><span>#${i + 1}</span><strong>${esc(r.symbol)}</strong><span class="logic-badge ${st}">${lg}</span><span class="${side === "bull" ? "up" : "down"}">${pctStr(r.chg_pct)}</span></div>
        <div class="lti-bot"><span>9:30+: ${pctStr(r.post15_pct)} · Scr ${f2(scr)}</span><span>${cbTxt}</span></div>
      </button>`;
    }).join("");
  };

  $("liveTopBull").innerHTML = mk(latestTopBull, "bull");
  $("liveTopBear").innerHTML = mk(latestTopBear, "bear");
  document.querySelectorAll("[data-lsym]").forEach(b => {
    b.onclick = () => selectSymbol(b.dataset.lsym, true, true);
  });
}

$("top5Btn").onclick = () => { savePrefs({ top_n: 5 }); renderLiveLeaders(); };
$("top10Btn").onclick = () => { savePrefs({ top_n: 10 }); renderLiveLeaders(); };

function stopLiveReplayTimer() {
  if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
  if ($("lrPlayBtn")) $("lrPlayBtn").textContent = "▶ Play";
}

function fmtReplayClock(m) {
  const tot = 555 + m;
  const hh = String(Math.floor(tot / 60)).padStart(2, "0");
  const mm = String(tot % 60).padStart(2, "0");
  return `${hh}:${mm} · ${m}m`;
}

async function loadLiveReplayFrame(minute) {
  if (!replayActive || !replayDay) return;
  replayMinute = Number(minute);
  $("lrSlider").value = replayMinute;
  $("lrClock").textContent = fmtReplayClock(replayMinute);
  try {
    const res = await (await fetch(`/api/history/replay?date=${encodeURIComponent(replayDay)}&m=${replayMinute}`)).json();
    if (!replayActive) return;
    if (res.error) return;
    rows = (res.stocks || []).map(r => ({
      ...r,
      ltp: r.close,
      both_up: r.pd_break === "up" && r.first_break === "up",
      both_down: r.pd_break === "down" && r.first_break === "down",
    }));
    bySymbol = Object.fromEntries(rows.map(r => [r.symbol, r]));
    latestTopBull = res.top10_bull || res.top_bull || [];
    latestTopBear = res.top10_bear || res.top_bear || [];
    $("syncMeta").textContent = `Replay ${res.day} @ ${res.time_str}`;
    renderLiveLeaders();
    renderWatchlist();
    if (!selectedSym || !bySymbol[selectedSym]) {
      const first = shownSymbols[0] || rows[0]?.symbol;
      if (first) await selectSymbol(first, true);
    } else {
      await selectSymbol(selectedSym, false);
    }
  } catch (e) {
    console.error(e);
  }
}

async function refreshReplayDates(forceRefresh = false) {
  const sel = $("lrDateSel");
  if (sel) sel.innerHTML = '<option value="">Loading…</option>';
  try {
    const resp = await fetch(`/api/history/dates${forceRefresh ? "?refresh=1" : ""}`);
    const d = await resp.json().catch(() => null);
    if (!resp.ok || !d) {
      if (sel) sel.innerHTML = '<option value="">Load failed</option>';
      $("syncMeta").textContent = d?.error || `History load failed (HTTP ${resp.status})`;
      return [];
    }
    replayDates = Array.isArray(d.dates) ? d.dates : [];
    if (!replayDates.length) {
      replayDay = null;
      if (sel) sel.innerHTML = '<option value="">No history dates</option>';
      $("syncMeta").textContent = "No history dates — click ⟳ Sync";
      return [];
    }
    if (sel) {
      sel.innerHTML = replayDates.map(day => `<option value="${esc(day)}">${esc(day)}</option>`).join("");
    }
    if (!replayDay || !replayDates.includes(replayDay)) replayDay = replayDates[0];
    if (sel) sel.value = replayDay;
    return replayDates;
  } catch (e) {
    if (sel) sel.innerHTML = '<option value="">Load failed</option>';
    $("syncMeta").textContent = "History fetch error";
    return [];
  }
}

async function enterLiveReplay() {
  replayActive = true;
  closeChartStream();
  $("liveReplayBtn").classList.add("primary");
  $("liveReplayBar").hidden = false;
  document.body.classList.add("live-replay-on");
  $("statusDot").className = "dot ok";
  $("statusText").textContent = "Replay Mode";

  const dates = await refreshReplayDates(false);
  if (dates.length && replayDay) {
    $("lrDateSel").value = replayDay;
    await loadLiveReplayFrame(replayMinute);
  }
}

if ($("lrSyncBtn")) {
  $("lrSyncBtn").onclick = async () => {
    const btn = $("lrSyncBtn");
    btn.disabled = true;
    btn.textContent = "Syncing…";
    $("syncMeta").textContent = "Syncing replay history…";
    try {
      let offset = 0;
      let totalSynced = 0;
      let lastRes = null;
      while (true) {
        const resp = await fetch("/api/history/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ days: 10, source: "auto", offset, limit: 25 }),
        });
        const r = await resp.json().catch(() => null);
        if (!resp.ok || !r || r.ok === false) {
          pushInfoToast(r?.error || `History sync failed (HTTP ${resp.status})`);
          break;
        }
        if (r.skipped === "already_syncing") {
          pushInfoToast("History sync is already running.");
          break;
        }
        lastRes = r;
        totalSynced += Number(r.symbols_synced || 0);
        if (r.done !== false || !r.next_offset || r.next_offset <= offset) break;
        offset = r.next_offset;
        btn.textContent = `${offset}/${r.total}…`;
        $("syncMeta").textContent = `History sync ${offset}/${r.total}…`;
      }
      if (lastRes) {
        const msg = lastRes.source === "mock"
          ? `Seeded ${lastRes.days?.length || 0} mock replay day(s)`
          : `Synced ${totalSynced} symbols (${lastRes.days?.length || 0} days)`;
        pushInfoToast(msg);
      }
      const dates = await refreshReplayDates(true);
      if (dates.length && replayDay && replayActive) {
        await loadLiveReplayFrame(replayMinute);
      }
    } catch {
      pushInfoToast("Failed to sync replay history.");
    } finally {
      btn.disabled = false;
      btn.textContent = "⟳ Sync";
    }
  };
}

async function exitLiveReplay() {
  stopLiveReplayTimer();
  replayActive = false;
  $("liveReplayBtn").classList.remove("primary");
  $("liveReplayBar").hidden = true;
  document.body.classList.remove("live-replay-on");
  await pollWatchlist();
  if (selectedSym) await selectSymbol(selectedSym, true);
}

$("liveReplayBtn").onclick = () => {
  if (replayActive) exitLiveReplay();
  else enterLiveReplay();
};
$("lrExitBtn").onclick = exitLiveReplay;
$("lrDateSel").onchange = () => {
  stopLiveReplayTimer();
  replayDay = $("lrDateSel").value;
  loadLiveReplayFrame($("lrSlider").value);
};
$("lrSlider").oninput = () => {
  stopLiveReplayTimer();
  loadLiveReplayFrame($("lrSlider").value);
};
document.querySelectorAll("[data-lrjump]").forEach(b => {
  b.onclick = () => {
    stopLiveReplayTimer();
    loadLiveReplayFrame(Number(b.dataset.lrjump));
  };
});
$("lrPlayBtn").onclick = () => {
  if (replayTimer) { stopLiveReplayTimer(); return; }
  let cur = Number($("lrSlider").value);
  if (cur >= 375) cur = 5;
  $("lrPlayBtn").textContent = "⏸ Pause";
  const delay = Number($("lrSpeedSel").value) || 220;
  replayTimer = setInterval(() => {
    cur += 5;
    if (cur > 375) { stopLiveReplayTimer(); return; }
    loadLiveReplayFrame(cur);
  }, delay);
};

let firstLoad = true;
let autoBatchStarted = false;
let batchSyncRunning = false;
async function pollWatchlist() {
  if (replayActive) return;
  try {
    const res = await (await fetch("/api/watchlist")).json();
    if (firstLoad && res.prefs) {
      firstLoad = false;
      hydrateFromServerPrefs(res.prefs);
    }
    rows = res.rows || [];
    latestTopBull = res.top10_bull || res.top5_bull || [];
    latestTopBear = res.top10_bear || res.top5_bear || [];
    bySymbol = Object.fromEntries(rows.map(r => [r.symbol, r]));
    renderStatus(res.state);
    if (typeof syncSandboxBadge === "function") syncSandboxBadge(res.state);
    renderLiveLeaders();

    const newFlashes = new Set();
    const curCb = rows.filter(r => !!r.cb);
    if (!cbInitialized) {
      curCb.forEach(r => knownCb.add(r.symbol));
      cbInitialized = true;
    } else {
      const newlyAdded = curCb.filter(r => !knownCb.has(r.symbol));
      if (newlyAdded.length) {
        newlyAdded.forEach(r => { knownCb.add(r.symbol); newFlashes.add(r.symbol); });
        triggerAlertsFor(newlyAdded);
      }
    }

    renderWatchlist(newFlashes);

    const activeRow = bySymbol[selectedSym];
    if (activeRow && activeRow.ltp && currentBars.length) {
      const last = currentBars[currentBars.length - 1];
      last.close = activeRow.ltp;
      last.high = Math.max(last.high, activeRow.ltp);
      last.low = Math.min(last.low, activeRow.ltp);
      candleSeries.update({ time: last.time, open: last.open, high: last.high, low: last.low, close: last.close });
      currentMeta = activeRow;
      renderChartHeader();
    }

    if (res.state?.last_candle_sync && res.state.last_candle_sync !== lastCandleSync) {
      lastCandleSync = res.state.last_candle_sync;
      if (selectedSym && bySymbol[selectedSym]) await selectSymbol(selectedSym, false);
      if (typeof loadSandboxOrders === "function") loadSandboxOrders(false);
    }

    if (!selectedSym || !bySymbol[selectedSym]) {
      const first = shownSymbols[0] || rows[0]?.symbol;
      if (first) selectSymbol(first, true);
    }

    // In serverless hosts (Vercel), kick off foreground batch sync on cold start automatically
    if (
      res.state?.serverless &&
      res.state?.mode === "upstox" &&
      res.state?.fetch_enabled !== false &&
      !res.state?.token_error &&
      (res.state?.candles_loaded || 0) === 0 &&
      !autoBatchStarted &&
      !batchSyncRunning
    ) {
      autoBatchStarted = true;
      triggerBackendManualSync($("refreshBtn"), "⟳ Sync", true);
    }
  } catch (e) {
    $("statusDot").className = "dot err";
    $("statusText").textContent = "Server offline";
  }
}

async function triggerBackendManualSync(btnEl, defaultLbl, silentAuto = false) {
  if (batchSyncRunning) return;
  batchSyncRunning = true;
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = "Syncing…"; }
  let isBatchMode = false;
  let shouldWatch = false;
  try {
    let offset = 0;
    while (true) {
      const resp = await fetch("/api/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offset, limit: 15 }),
      });
      const r = await resp.json().catch(() => null);
      if (!resp.ok || (r && r.ok === false)) {
        pushInfoToast(r?.error || `Sync rejected (HTTP ${resp.status})`);
        break;
      }
      if (r?.skipped === "fetch_paused") {
        if (!silentAuto) pushInfoToast("Backend Upstox fetching is OFF. Turn Fetch ON to sync.");
        break;
      }
      if (r?.skipped === "already_syncing") {
        shouldWatch = true;
        if (!silentAuto) pushInfoToast("Backend sync is already running.");
        break;
      }
      if (r?.serverless) {
        isBatchMode = true;
        if (btnEl && !r.done) btnEl.textContent = `${r.next_offset}/${r.total}…`;
        if ($("syncMeta")) $("syncMeta").textContent = r.done ? "Finalizing sync…" : `Syncing ${r.next_offset}/${r.total}…`;
        if (r.done || !r.next_offset || r.next_offset <= offset) {
          await pollWatchlist();
          if (selectedSym) await selectSymbol(selectedSym, false);
          if (!silentAuto) pushInfoToast(`Synced ${r.candles_loaded || r.total} symbols.`);
          break;
        }
        offset = r.next_offset;
        if (offset % 60 === 0) await pollWatchlist();
      } else {
        shouldWatch = true;
        if (!silentAuto) pushInfoToast("Backend sync started.");
        break;
      }
    }
  } catch {
    pushInfoToast("Failed to reach backend.");
  } finally {
    batchSyncRunning = false;
    if (isBatchMode || !shouldWatch) {
      if (btnEl) { btnEl.disabled = false; btnEl.textContent = defaultLbl; }
    } else {
      let tries = 0;
      const watchSync = async () => {
        tries += 1;
        try {
          const st = await (await fetch("/api/status")).json();
          renderStatus(st);
          if (st.syncing && tries < 45) {
            if (btnEl) btnEl.textContent = `${st.candles_loaded || 0}/${st.symbols_count || 0}…`;
            setTimeout(watchSync, 2000);
            return;
          }
        } catch {}
        await pollWatchlist();
        if (selectedSym && bySymbol[selectedSym]) await selectSymbol(selectedSym, false);
        if (btnEl) { btnEl.disabled = false; btnEl.textContent = defaultLbl; }
        if (!silentAuto) pushInfoToast("Sync completed.");
      };
      setTimeout(watchSync, 1500);
    }
  }
}

if ($("refreshBtn")) $("refreshBtn").onclick = () => triggerBackendManualSync($("refreshBtn"), "⟳ Sync");
if ($("modalSyncBtn")) $("modalSyncBtn").onclick = () => triggerBackendManualSync($("modalSyncBtn"), "⟳ Sync Now");

$("autoRefresh").onchange = () => savePrefs({ auto_refresh: $("autoRefresh").checked });

async function setBackendFetchEnabled(enabled) {
  const target = !!enabled;
  if ($("fetchSwitchBtn")) $("fetchSwitchBtn").disabled = true;
  if ($("fetchEnabledChk")) $("fetchEnabledChk").disabled = true;
  try {
    const resp = await fetch("/api/settings/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: target }),
    });
    const r = await resp.json().catch(() => null);
    if (!resp.ok || !r?.ok) {
      pushInfoToast(r?.error || "Could not update Upstox fetching switch.");
      syncFetchSwitchUI(prefs.fetch_enabled !== false);
      return;
    }
    prefs.fetch_enabled = target;
    syncFetchSwitchUI(target);
    if (r.state) renderStatus(r.state);
    pushInfoToast(target ? "Backend Upstox fetching turned ON." : "Backend Upstox fetching turned OFF.");
    if (target) {
      if (r.state?.serverless && r.state?.mode === "upstox") {
        await triggerBackendManualSync($("refreshBtn"), "⟳ Sync", true);
      } else {
        setTimeout(() => { pollWatchlist(); }, 600);
      }
    }
  } catch {
    pushInfoToast("Failed to toggle Upstox fetching.");
    syncFetchSwitchUI(prefs.fetch_enabled !== false);
  } finally {
    if ($("fetchSwitchBtn")) $("fetchSwitchBtn").disabled = false;
    if ($("fetchEnabledChk")) $("fetchEnabledChk").disabled = false;
  }
}
if ($("fetchSwitchBtn")) {
  $("fetchSwitchBtn").onclick = () => {
    const cur = $("fetchSwitchBtn").classList.contains("on");
    setBackendFetchEnabled(!cur);
  };
}
if ($("fetchEnabledChk")) {
  $("fetchEnabledChk").onchange = () => setBackendFetchEnabled($("fetchEnabledChk").checked);
}

// ---------- Setup Modal (Backend API + WebSocket API + Sandbox + Alerts) ----------
function setSetupTab(tabId, paneId) {
  ["stTabUpstox", "stTabWs", "stTabSandbox", "stTabAlerts"].forEach(id => $(id).classList.toggle("active", id === tabId));
  ["stPaneUpstox", "stPaneWs", "stPaneSandbox", "stPaneAlerts"].forEach(id => { $(id).hidden = id !== paneId; });
}
$("setupBtn").onclick = () => {
  $("setupMsg").textContent = "";
  if ($("wsSetupMsg")) $("wsSetupMsg").textContent = wsTokenSaved ? "WebSocket token saved in this browser." : "";
  $("sbSetupMsg").textContent = "";
  $("alertSaveMsg").textContent = "";
  $("setupModal").classList.add("open");
};
$("closeSetup").onclick = () => $("setupModal").classList.remove("open");
$("setupModal").onclick = e => { if (e.target.id === "setupModal") $("setupModal").classList.remove("open"); };

$("stTabUpstox").onclick = () => setSetupTab("stTabUpstox", "stPaneUpstox");
$("stTabWs").onclick = () => setSetupTab("stTabWs", "stPaneWs");
$("stTabSandbox").onclick = () => setSetupTab("stTabSandbox", "stPaneSandbox");
$("stTabAlerts").onclick = () => setSetupTab("stTabAlerts", "stPaneAlerts");

function setWsEnabled(enabled) {
  if (enabled && !wsTokenSaved) {
    wsEnabled = false;
    try { localStorage.setItem("ld-ws-enabled", "0"); } catch {}
    syncWsSwitchUI(false);
    setSetupTab("stTabWs", "stPaneWs");
    $("wsSetupMsg").className = "setup-msg err";
    $("wsSetupMsg").textContent = "Save a WebSocket Upstox token first.";
    $("setupModal").classList.add("open");
    return;
  }
  wsEnabled = !!enabled;
  try { localStorage.setItem("ld-ws-enabled", wsEnabled ? "1" : "0"); } catch {}
  syncWsSwitchUI(wsEnabled);
  if (wsEnabled) {
    pushInfoToast("Direct WebSocket turned ON.");
    if (!replayActive && selectedSym) connectChartStream(selectedSym, wsTargetKey);
  } else {
    pushInfoToast("Direct WebSocket turned OFF.");
    closeChartStream(true);
  }
}
if ($("wsSwitchBtn")) $("wsSwitchBtn").onclick = () => setWsEnabled(!wsEnabled);
if ($("wsEnabledChk")) $("wsEnabledChk").onchange = () => setWsEnabled($("wsEnabledChk").checked);

if ($("wsTokenForm")) {
  $("wsTokenForm").onsubmit = async e => {
    e.preventDefault();
    const tok = ($("wsToken").value || "").trim();
    const btn = $("saveWsTokenBtn");
    const msg = $("wsSetupMsg");
    if (!tok) { msg.className = "setup-msg err"; msg.textContent = "Paste a WebSocket token first."; return; }
    btn.disabled = true;
    msg.className = "setup-msg";
    msg.textContent = "Testing WebSocket token directly against Upstox…";
    try {
      await authorizeUpstoxWs(tok);
      wsTokenSaved = tok;
      wsEnabled = true;
      try {
        localStorage.setItem("ld-ws-token", tok);
        localStorage.setItem("ld-ws-enabled", "1");
      } catch {}
      $("wsToken").value = "";
      syncWsSwitchUI(true);
      msg.className = "setup-msg ok";
      msg.textContent = "WebSocket token verified & saved in browser. Live chart WS ON.";
      closeChartStream(false);
      if (!replayActive && selectedSym) connectChartStream(selectedSym, wsTargetKey);
    } catch (err) {
      msg.className = "setup-msg err";
      msg.textContent = err?.message || "WebSocket token validation failed.";
    } finally {
      btn.disabled = false;
    }
  };
}
if ($("forgetWsTokenBtn")) {
  $("forgetWsTokenBtn").onclick = () => {
    wsTokenSaved = "";
    wsEnabled = false;
    try {
      localStorage.removeItem("ld-ws-token");
      localStorage.setItem("ld-ws-enabled", "0");
    } catch {}
    syncWsSwitchUI(false);
    closeChartStream(true);
    $("wsSetupMsg").className = "setup-msg ok";
    $("wsSetupMsg").textContent = "Browser WebSocket token cleared.";
  };
}

function populateCbSelects() {
  const times = [];
  for (let m = 555; m <= 870; m += 5) {
    const h = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    times.push(`${h}:${mm}`);
  }
  $("cbStartSel").innerHTML = times.slice(0, -1).map(t => `<option value="${t}">${t}</option>`).join("");
  $("cbEndSel").innerHTML = times.slice(1).map(t => `<option value="${t}">${t === "10:00" ? "10:00 (Default)" : t}</option>`).join("");
}
populateCbSelects();

function saveCbWindowInputs() {
  let s = $("cbStartSel").value;
  let e = $("cbEndSel").value;
  if (s > e) { s = "09:15"; $("cbStartSel").value = s; }
  savePrefs({ cb_start: s, cb_end: e });
  cbInitialized = false;
  knownCb.clear();
  $("alertSaveMsg").textContent = `CB window updated to ${s}–${e}.`;
  setTimeout(() => { $("alertSaveMsg").textContent = ""; }, 2200);
  pollWatchlist().then(() => { if (selectedSym) selectSymbol(selectedSym, false); });
}
$("cbStartSel").onchange = saveCbWindowInputs;
$("cbEndSel").onchange = saveCbWindowInputs;

$("chartPrevSel").onchange = () => {
  const val = $("chartPrevSel").checked;
  savePrefs({ chart_prev_session: val });
  syncLayerPills();
  if (selectedSym) selectSymbol(selectedSym, true);
};

async function saveAlertInputs() {
  const al = {
    enabled: $("alEnabled").checked,
    sound: $("alSound").checked,
    desktop: $("alDesktop").checked,
    condition: $("alCondition").value || "aligned_last",
  };
  let statusNote = "Alert preferences saved.";
  if (al.desktop) {
    if (!("Notification" in window)) {
      al.desktop = false;
      $("alDesktop").checked = false;
      statusNote = "Browser does not support desktop notifications.";
    } else if (Notification.permission === "default") {
      try {
        const perm = await Notification.requestPermission();
        statusNote = perm === "granted"
          ? "Desktop notifications enabled."
          : "Desktop notification permission was not granted.";
      } catch {
        statusNote = "Could not request desktop notification permission.";
      }
    } else if (Notification.permission === "denied") {
      statusNote = "Desktop notifications blocked in browser settings.";
    }
  }
  savePrefs({ alerts: al });
  $("alertSaveMsg").textContent = statusNote;
  setTimeout(() => { $("alertSaveMsg").textContent = ""; }, 2800);
}
["alEnabled", "alSound", "alDesktop", "alCondition"].forEach(id => $(id).onchange = saveAlertInputs);

$("modeMock").onclick = async () => {
  const r = await (await fetch("/api/settings/mode", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "mock" }) })).json();
  if (r.ok) { cbInitialized = false; knownCb.clear(); lastCandleSync = null; await pollWatchlist(); $("setupModal").classList.remove("open"); }
};
$("modeUpstox").onclick = async () => {
  const r = await (await fetch("/api/settings/mode", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "upstox" }) })).json();
  if (!r.ok) { $("setupMsg").className = "setup-msg err"; $("setupMsg").textContent = r.error || "Save an Upstox token first."; return; }
  cbInitialized = false; knownCb.clear(); lastCandleSync = null; await pollWatchlist(); $("setupModal").classList.remove("open");
};

$("upstoxForm").onsubmit = async e => {
  e.preventDefault();
  const btn = $("saveTokenBtn");
  const msg = $("setupMsg");
  btn.disabled = true;
  msg.className = "setup-msg";
  msg.textContent = "Testing token against Upstox…";
  try {
    const r = await (await fetch("/api/settings/upstox", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: $("upstoxToken").value }),
    })).json();
    if (!r.ok) { msg.className = "setup-msg err"; msg.textContent = r.error || "Validation failed."; }
    else {
      msg.className = "setup-msg ok";
      msg.textContent = r.message || "Connected! Syncing F&O candles…";
      $("upstoxToken").value = "";
      cbInitialized = false; knownCb.clear(); lastCandleSync = null;
      await pollWatchlist();
      setTimeout(() => $("setupModal").classList.remove("open"), 900);
    }
  } catch (err) {
    msg.className = "setup-msg err";
    msg.textContent = "Request failed.";
  } finally {
    btn.disabled = false;
  }
};

$("forgetTokenBtn").onclick = async () => {
  await fetch("/api/settings/forget", { method: "POST" });
  $("setupMsg").className = "setup-msg ok";
  $("setupMsg").textContent = "Saved token cleared. Switched to Demo / Mock Mode.";
  cbInitialized = false; knownCb.clear(); lastCandleSync = null;
  await pollWatchlist();
};

function applyPrefsToUI() {
  document.documentElement.classList.toggle("dark", prefs.theme === "dark");
  applyThemeUI();
  $("autoRefresh").checked = prefs.auto_refresh !== false;
  syncFetchSwitchUI(prefs.fetch_enabled !== false);
  const al = prefs.alerts || {};
  $("alEnabled").checked = Boolean(al.enabled);
  $("alSound").checked = Boolean(al.sound);
  $("alDesktop").checked = Boolean(al.desktop);
  $("alCondition").value = al.condition || "aligned_last";
  const cs = prefs.cb_start || "09:15";
  const ce = prefs.cb_end || "10:00";
  $("cbStartSel").value = cs;
  $("cbEndSel").value = ce;
  $("chartPrevSel").checked = prefs.chart_prev_session !== false;
  $("cbSubLabel").textContent = `F&O Bull & Bear · CB ${cs}–${ce}`;
  if (typeof applyDockUI === "function") applyDockUI();
  syncLayerPills();
  applyFilterUI();
  applyTabUI();
}

// ---------- Sandbox Stock Options (Next 2 Expiries) & Watch History ----------
let optData = null;
let optExpFilter = "";
let sbSelectedContract = null;
let sbSide = "BUY";

// Browser-local sandbox ticket preferences (isolated per browser alongside HttpOnly sandbox token cookie)
let sbConfig = jget("ld-sb-config", { side: "BUY", lots: 1, product: "I", order_type: "MARKET" });
sbSide = sbConfig.side === "SELL" ? "SELL" : "BUY";

function saveSbConfig(patch) {
  sbConfig = { ...sbConfig, ...patch };
  jset("ld-sb-config", sbConfig);
}

function applySbConfigToUI() {
  if ($("sbLots")) $("sbLots").value = Math.max(1, Number(sbConfig.lots || 1));
  if ($("sbProduct")) $("sbProduct").value = sbConfig.product === "D" ? "D" : "I";
  if ($("sbOrderType")) {
    $("sbOrderType").value = sbConfig.order_type === "LIMIT" ? "LIMIT" : "MARKET";
    $("sbPriceWrap").hidden = $("sbOrderType").value !== "LIMIT";
  }
  $("sbBuyBtn").classList.toggle("active", sbSide === "BUY");
  $("sbSellBtn").classList.toggle("active", sbSide === "SELL");
}

function syncSandboxBadge(st) {
  const b = $("sbTokenBadge");
  if (!b) return;
  if (st?.mode === "mock") {
    b.textContent = "Sandbox: Paper";
    b.style.color = "var(--gold)";
  } else if (st?.has_sandbox_token) {
    b.textContent = st.sandbox_storage === "browser_cookie" ? "Sandbox: Browser Cookie" : "Sandbox: Connected";
    b.style.color = "var(--up)";
  } else {
    b.textContent = "Sandbox: Not Set";
    b.style.color = "var(--down)";
  }
}

function applyDockUI() {
  const wasHidden = $("orderDockBody").hidden;
  const open = prefs.order_dock_open !== false;
  $("orderDockBody").hidden = !open;
  if ($("sandboxOrderForm")) $("sandboxOrderForm").hidden = !open;
  if ($("odExpiryBtns")) $("odExpiryBtns").hidden = !open;
  document.body.classList.toggle("order-dock-collapsed", !open);
  if ($("toggleDockBtn")) $("toggleDockBtn").textContent = open ? "▾ Hide" : "▴ Options & Orders";
  if ($("posRefreshSel")) $("posRefreshSel").value = String(prefs.pos_refresh_sec ?? 30);
  if (typeof setupPosRefreshTimer === "function") setupPosRefreshTimer();
  if (wasHidden && open && selectedSym && !replayActive && typeof loadOptionContracts === "function") {
    loadOptionContracts(selectedSym, false);
  }
}
if ($("toggleDockBtn")) {
  $("toggleDockBtn").onclick = () => {
    savePrefs({ order_dock_open: !(prefs.order_dock_open !== false) });
    applyDockUI();
  };
}

function updateQtyPreview() {
  const lots = Math.max(1, Number($("sbLots").value || 1));
  const lotSz = sbSelectedContract?.lot_size || 0;
  $("sbQtyPreview").textContent = lotSz ? `Qty ${lots * lotSz}` : "Qty 0";
}
$("sbLots").oninput = () => { saveSbConfig({ lots: Math.max(1, Number($("sbLots").value || 1)) }); updateQtyPreview(); };
$("sbProduct").onchange = () => saveSbConfig({ product: $("sbProduct").value });
$("sbOrderType").onchange = () => {
  saveSbConfig({ order_type: $("sbOrderType").value });
  $("sbPriceWrap").hidden = $("sbOrderType").value !== "LIMIT";
};
$("sbBuyBtn").onclick = () => {
  sbSide = "BUY";
  saveSbConfig({ side: "BUY" });
  $("sbBuyBtn").classList.add("active");
  $("sbSellBtn").classList.remove("active");
};
$("sbSellBtn").onclick = () => {
  sbSide = "SELL";
  saveSbConfig({ side: "SELL" });
  $("sbSellBtn").classList.add("active");
  $("sbBuyBtn").classList.remove("active");
};

function renderOptionChain() {
  const body = $("optChainBody");
  if (!optData) return;
  $("odSymTitle").textContent = `${optData.symbol} Options`;
  $("odSpotBadge").textContent = optData.spot != null ? `Spot ₹${f2(optData.spot)}` : "Spot –";
  syncSandboxBadge(optData);

  const expiries = (optData.expiries || []).slice(0, 2);
  if (!expiries.includes(optExpFilter)) optExpFilter = expiries[0] || "";
  const expBtns = expiries.map(ex => `<button class="btn-xs ${optExpFilter === ex ? "primary" : ""}" data-exp="${esc(ex)}" type="button">${esc(ex)}</button>`);
  $("odExpiryBtns").innerHTML = expBtns.join("");
  $("odExpiryBtns").querySelectorAll("[data-exp]").forEach(b => {
    b.onclick = () => { optExpFilter = b.dataset.exp; renderOptionChain(); };
  });

  const rowsOpt = (optData.rows || []).filter(r => !optExpFilter || r.expiry === optExpFilter);
  if (!rowsOpt.length) {
    body.innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:18px">No stock option contracts available for this symbol.</td></tr>';
    return;
  }

  body.innerHTML = rowsOpt.map(r => {
    const mkBtn = (opt, type) => {
      if (!opt) return '<span class="muted">–</span>';
      const sel = sbSelectedContract?.instrument_key === opt.instrument_key ? "selected" : "";
      return `<button class="opt-pick ${type.toLowerCase()} ${sel}" data-ik="${esc(opt.instrument_key)}" data-ot="${type}" data-exp="${esc(r.expiry)}" data-st="${r.strike}" type="button">
        <span>${type}</span><b>₹${f2(opt.ltp)}</b>
      </button>`;
    };
    return `<tr class="${r.is_atm ? "atm-row" : ""}">
      <td class="desktop-col">${esc(r.expiry.slice(5))}</td>
      <td>${mkBtn(r.ce, "CE")}</td>
      <td class="ctr"><strong>${r.strike}</strong></td>
      <td>${mkBtn(r.pe, "PE")}</td>
      <td class="num desktop-col">${r.lot_size}</td>
    </tr>`;
  }).join("");

  body.querySelectorAll(".opt-pick[data-ik]").forEach(btn => {
    btn.onclick = () => {
      const row = rowsOpt.find(x => x.expiry === btn.dataset.exp && Number(x.strike) === Number(btn.dataset.st));
      const picked = btn.dataset.ot === "CE" ? row?.ce : row?.pe;
      if (!picked) return;
      sbSelectedContract = {
        symbol: optData.symbol,
        expiry: row.expiry,
        strike: row.strike,
        option_type: btn.dataset.ot,
        ...picked,
      };
      $("otSelectedTxt").textContent = `${picked.trading_symbol} · LTP ₹${f2(picked.ltp)} · Lot ${picked.lot_size}`;
      $("sbLimitPrice").value = picked.ltp || "";
      updateQtyPreview();
      renderOptionChain();
    };
  });
}

async function loadOptionContracts(sym, force = false) {
  if (!sym || (prefs.order_dock_open === false && (!isMobileViewport() || mobileView !== "options"))) return;
  try {
    const res = await (await fetch(`/api/options/contracts?symbol=${encodeURIComponent(sym)}&force=${force ? 1 : 0}`)).json();
    if (res.error && !res.rows) {
      $("optChainBody").innerHTML = `<tr><td colspan="5" class="muted" style="text-align:center;padding:14px">${esc(res.error)}</td></tr>`;
      return;
    }
    optData = res;
    if (sbSelectedContract && sbSelectedContract.symbol !== res.symbol) {
      sbSelectedContract = null;
      $("otSelectedTxt").textContent = "Pick CE / PE below";
    } else if (sbSelectedContract) {
      const matchRow = (res.rows || []).find(r => r.expiry === sbSelectedContract.expiry && r.strike === sbSelectedContract.strike);
      const fresh = sbSelectedContract.option_type === "CE" ? matchRow?.ce : matchRow?.pe;
      if (fresh) {
        sbSelectedContract = { ...sbSelectedContract, ...fresh };
        $("otSelectedTxt").textContent = `${fresh.trading_symbol} · LTP ₹${f2(fresh.ltp)} · Lot ${fresh.lot_size}`;
      }
    }
    updateQtyPreview();
    renderOptionChain();
  } catch (e) {
    console.error(e);
  }
}

let hasActivePositions = false;
let posRefreshTimer = null;

function fmtRs(v) {
  if (v == null || !isFinite(v)) return "₹0.00";
  const sign = v > 0 ? "+" : v < 0 ? "-" : "";
  return `${sign}₹${Math.abs(Number(v)).toFixed(2)}`;
}

function renderPnlSummary(sum) {
  if (!sum) return;
  const setVal = (id, v) => {
    const el = $(id);
    if (!el) return;
    el.textContent = fmtRs(v);
    el.className = v > 0 ? "up" : v < 0 ? "down" : "";
  };
  setVal("sumOpenPnl", sum.unrealized_pnl || 0);
  setVal("sumClosedPnl", sum.realized_pnl || 0);
  setVal("sumTotalPnl", sum.total_pnl || 0);
}

async function refreshPositionPricesOnly(manual = false) {
  if (!manual && !hasActivePositions) return;
  try {
    const res = await (await fetch("/api/sandbox/positions/ltp")).json();
    const posMap = res.positions || {};
    for (const [oid, info] of Object.entries(posMap)) {
      const ltpEl = document.querySelector(`[data-pos-ltp="${CSS.escape(oid)}"]`);
      const pnlEl = document.querySelector(`[data-pos-pnl="${CSS.escape(oid)}"]`);
      if (ltpEl && info.current_ltp != null) ltpEl.textContent = f2(info.current_ltp);
      if (pnlEl) {
        if (info.pnl != null) {
          pnlEl.textContent = `${info.pnl >= 0 ? "+" : ""}${f2(info.pnl)}`;
          pnlEl.className = `num ${info.pnl >= 0 ? "up" : "down"}`;
        } else {
          pnlEl.textContent = "–";
          pnlEl.className = "num muted";
        }
      }
    }
    if (res.summary) renderPnlSummary(res.summary);
    if ($("posSyncMeta")) {
      $("posSyncMeta").textContent = `${res.active_count || 0} active @ ${res.updated_at || "now"}`;
    }
    if (res.just_filled && res.just_filled.length) {
      loadSandboxOrders(false);
    }
  } catch (e) {
    console.error(e);
  }
}

function setupPosRefreshTimer() {
  if (posRefreshTimer) { clearInterval(posRefreshTimer); posRefreshTimer = null; }
  const secs = Number(prefs.pos_refresh_sec ?? 30);
  if (secs > 0) {
    posRefreshTimer = setInterval(() => {
      if (!document.hidden && hasActivePositions) refreshPositionPricesOnly(false);
    }, secs * 1000);
  }
}

$("posRefreshSel").onchange = () => {
  const secs = Number($("posRefreshSel").value || 0);
  savePrefs({ pos_refresh_sec: secs });
  setupPosRefreshTimer();
  if (secs > 0) refreshPositionPricesOnly(true);
};
$("refreshPosBtn").onclick = async () => {
  const b = $("refreshPosBtn");
  b.disabled = true;
  await refreshPositionPricesOnly(true);
  b.disabled = false;
};

async function loadSandboxOrders(withLive = false) {
  try {
    const res = await (await fetch(`/api/sandbox/orders?live=${withLive ? 1 : 0}`)).json();
    const list = res.orders || [];
    hasActivePositions = list.some(o => ["OPEN", "FILLED", "PLACED"].includes(o.status));
    renderPnlSummary(res.summary || { unrealized_pnl: 0, realized_pnl: 0, total_pnl: 0 });
    const tb = $("ordHistBody");
    if (!list.length) {
      tb.innerHTML = '<tr><td colspan="9" class="muted" style="text-align:center;padding:18px">No sandbox orders placed yet.</td></tr>';
      return;
    }
    tb.innerHTML = list.map(o => {
      const sideCls = o.side === "BUY" ? "up" : "down";
      const pnlCls = (o.pnl || 0) > 0 ? "up" : (o.pnl || 0) < 0 ? "down" : "muted";
      const tm = (o.created_at || "").slice(11, 19);
      const isSqLeg = o.tag === "sqoff";
      let act = '<span class="muted">–</span>';
      if (o.status === "OPEN") {
        act = `<button class="btn-xs danger" data-ocancel="${esc(o.order_id)}" type="button" title="Cancel pending limit order">Cancel</button>`;
      } else if (o.status === "FILLED" || o.status === "PLACED") {
        act = `<button class="btn-xs" data-sqoff="${esc(o.order_id)}" type="button">Exit</button> <button class="btn-xs danger" data-ocancel="${esc(o.order_id)}" type="button">✕</button>`;
      } else if (isSqLeg) {
        act = '<span class="muted" style="font-size:10px">Exit Leg</span>';
      }
      const pxDisp = o.status === "CLOSED" && o.exit_price != null ? f2(o.exit_price) : (o.current_ltp != null ? f2(o.current_ltp) : "–");
      const pnlDisp = o.pnl != null ? `${o.pnl >= 0 ? "+" : ""}${f2(o.pnl)}` : "–";
      return `<tr>
        <td class="desktop-col">${esc(tm)}</td>
        <td title="${esc(o.order_id)}"><strong>${esc(o.trading_symbol)}</strong></td>
        <td class="${sideCls}"><b>${esc(o.side)}</b></td>
        <td class="num desktop-col">${o.quantity}</td>
        <td class="num">${f2(o.order_price)}</td>
        <td class="num" data-pos-ltp="${esc(o.order_id)}">${pxDisp}</td>
        <td class="num ${pnlCls}" data-pos-pnl="${esc(o.order_id)}">${pnlDisp}</td>
        <td class="ctr desktop-col"><span class="badge">${esc(o.status)}</span></td>
        <td class="ctr">${act}</td>
      </tr>`;
    }).join("");

    tb.querySelectorAll("[data-ocancel]").forEach(b => {
      b.onclick = async () => {
        await fetch("/api/sandbox/order/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ order_id: b.dataset.ocancel }),
        });
        loadSandboxOrders(false);
      };
    });
    tb.querySelectorAll("[data-sqoff]").forEach(b => {
      b.onclick = async () => {
        await fetch("/api/sandbox/order/squareoff", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ order_id: b.dataset.sqoff }),
        });
        loadSandboxOrders(false);
      };
    });
  } catch (e) {
    console.error(e);
  }
}

$("refreshOrdBtn").onclick = async () => {
  const b = $("refreshOrdBtn");
  b.disabled = true;
  await loadSandboxOrders(false);
  b.disabled = false;
};

$("sandboxOrderForm").onsubmit = async e => {
  e.preventDefault();
  const msg = $("sbOrderMsg");
  if (!sbSelectedContract) {
    msg.className = "ot-msg err";
    msg.textContent = "Select a CE or PE contract first.";
    return;
  }
  const btn = $("placeSandboxBtn");
  btn.disabled = true;
  msg.className = "ot-msg";
  msg.textContent = "Sending sandbox order…";
  try {
    const r = await (await fetch("/api/sandbox/order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        symbol: sbSelectedContract.symbol,
        instrument_token: sbSelectedContract.instrument_key,
        trading_symbol: sbSelectedContract.trading_symbol,
        expiry: sbSelectedContract.expiry,
        strike: sbSelectedContract.strike,
        option_type: sbSelectedContract.option_type,
        side: sbSide,
        lots: Number($("sbLots").value || 1),
        lot_size: sbSelectedContract.lot_size,
        product: $("sbProduct").value,
        order_type: $("sbOrderType").value,
        price: Number($("sbLimitPrice").value || 0),
        ltp: sbSelectedContract.ltp || 0,
      }),
    })).json();
    if (!r.ok) {
      msg.className = "ot-msg err";
      msg.textContent = r.error || "Order failed.";
    } else {
      msg.className = "ot-msg ok";
      msg.textContent = `${r.order.side} ${r.order.quantity} ${r.order.trading_symbol} · ${r.order.status} (${r.order.order_id})`;
      loadSandboxOrders(false);
    }
  } catch {
    msg.className = "ot-msg err";
    msg.textContent = "Request failed.";
  } finally {
    btn.disabled = false;
  }
};

$("sandboxTokenForm").onsubmit = async e => {
  e.preventDefault();
  const msg = $("sbSetupMsg");
  const btn = $("saveSandboxTokenBtn");
  btn.disabled = true;
  msg.className = "setup-msg";
  msg.textContent = "Saving sandbox token in browser cookie…";
  try {
    const resp = await fetch("/api/settings/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: $("upstoxSandboxToken").value }),
    });
    const r = await resp.json().catch(() => null);
    if (!resp.ok || !r || !r.ok) {
      msg.className = "setup-msg err";
      msg.textContent = r?.error || `HTTP ${resp.status}: Restart app if route is missing.`;
    } else {
      msg.className = "setup-msg ok";
      msg.textContent = r.message || "Sandbox token saved in browser cookie.";
      $("upstoxSandboxToken").value = "";
      syncSandboxBadge(r.state);
    }
  } catch {
    msg.className = "setup-msg err";
    msg.textContent = "Request failed. Make sure the server is running.";
  } finally {
    btn.disabled = false;
  }
};
$("forgetSandboxTokenBtn").onclick = async () => {
  try {
    const r = await (await fetch("/api/settings/sandbox", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ forget: true }),
    })).json();
    $("sbSetupMsg").className = "setup-msg ok";
    $("sbSetupMsg").textContent = r.message || "Sandbox token cleared from this browser cookie.";
    syncSandboxBadge(r.state);
  } catch {
    $("sbSetupMsg").className = "setup-msg err";
    $("sbSetupMsg").textContent = "Request failed.";
  }
};

// ---------- Boot ----------
applyPrefsToUI();
syncWsSwitchUI(wsEnabled);
applySbConfigToUI();
setMobileView(isMobileViewport() ? "watchlist" : "watchlist");
pollWatchlist();
loadSandboxOrders(false);
// Poll backend cache only (never hits Upstox directly); backend refreshes at 5m clock boundaries 09:15–15:30 IST.
setInterval(() => {
  if (document.hidden || !$("autoRefresh").checked || replayActive) return;
  pollWatchlist();
}, 30000);
// Fast pickup ~4s after backend's scheduled 5-min clock boundary completes
setInterval(() => {
  if (document.hidden || !$("autoRefresh").checked || replayActive || !nextSyncAtMs) return;
  if (Date.now() >= nextSyncAtMs + 4000) {
    nextSyncAtMs = 0;
    pollWatchlist();
  }
}, 5000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) closeChartStream(false);
  else if (!replayActive && selectedSym) connectChartStream(selectedSym, wsTargetKey);
});
