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
  alerts: { enabled: true, sound: true, desktop: false, condition: "cb" },
  layers: { cb: true, pd: true, f15: true, vwap: true, ema: false, vol: true },
  active_list: "auto",     // "auto" | "all" | "custom:<name>"
  filters: { cb: "all", pd: "all", f15: "all", aligned: false },
  sort_key: "cb_sort",
  sort_dir: -1,
  top_n: 5,
  cb_start: "09:15",
  cb_end: "10:00",
  chart_prev_session: true,
  order_dock_open: true,
  pos_refresh_sec: 3,
  custom_lists: {},
  cleared_auto: { date: "", items: {} },
});

let rows = [];
let bySymbol = {};
let shownSymbols = [];
let selectedSym = jget("ld-sel", null);
let lastCandleSync = null;
let knownAuto = new Set();
let autoInitialized = false;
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
    custom_lists: sp.custom_lists || prefs.custom_lists || {},
    cleared_auto: sp.cleared_auto || prefs.cleared_auto || { date: "", items: {} },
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
      if (lay.f15 && currentMeta.first_high != null && currentMeta.first_low != null) {
        const y1 = candleSeries.priceToCoordinate(currentMeta.first_high);
        const y2 = candleSeries.priceToCoordinate(currentMeta.first_low);
        if (y1 != null && y2 != null) {
          ctx.fillStyle = "rgba(59, 130, 246, 0.08)";
          ctx.fillRect(xSess, Math.min(y1, y2), Math.max(0, pw - xSess), Math.abs(y2 - y1));
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = "rgba(59, 130, 246, 0.65)";
          ctx.lineWidth = 1;
          [y1, y2].forEach(y => { ctx.beginPath(); ctx.moveTo(xSess, y); ctx.lineTo(pw, y); ctx.stroke(); });
          ctx.setLineDash([]);
          ctx.fillStyle = "#2563eb";
          ctx.font = "600 10px JetBrains Mono, monospace";
          const prevAlign = ctx.textAlign;
          ctx.textAlign = "right";
          ctx.fillText(`15m H ${f2(currentMeta.first_high)}`, Math.max(xSess + 80, pw - 6), Math.max(14, y1 - 4));
          ctx.fillText(`15m L ${f2(currentMeta.first_low)}`, Math.max(xSess + 80, pw - 6), Math.min(H - 32, y2 + 11));
          ctx.textAlign = prevAlign;
        }
      }

      if (lay.cb && currentMeta.cb_high != null && currentMeta.cb_low != null && currentMeta.cb_start_ts) {
        const x1 = ts.timeToCoordinate(currentMeta.cb_start_ts) ?? 0;
        const x2 = ts.timeToCoordinate(currentMeta.cb_end_ts) ?? (x1 + 30);
        const yHi = candleSeries.priceToCoordinate(currentMeta.cb_high);
        const yLo = candleSeries.priceToCoordinate(currentMeta.cb_low);
        if (yHi != null && yLo != null) {
          const boxW = Math.max(8, x2 - x1);
          ctx.fillStyle = "rgba(245, 185, 74, 0.12)";
          ctx.fillRect(x1, Math.min(yHi, yLo), boxW, Math.abs(yLo - yHi));
          ctx.strokeStyle = "rgba(245, 185, 74, 0.8)";
          ctx.lineWidth = 1.2;
          ctx.strokeRect(x1 + 0.5, Math.min(yHi, yLo) + 0.5, boxW, Math.abs(yLo - yHi));

          ctx.fillStyle = "#f5b94a";
          ctx.font = "700 10px JetBrains Mono, monospace";
          ctx.fillText(`CB ${prefs.cb_start || "09:15"}-${prefs.cb_end || "10:00"}`, Math.max(4, x1 + 4), Math.min(yHi, yLo) - 5);

          if (currentMeta.cb && currentMeta.cb_level != null) {
            const yBrk = candleSeries.priceToCoordinate(currentMeta.cb_level);
            const xBrk = ts.timeToCoordinate(currentMeta.cb_ts) ?? x2;
            if (yBrk != null) {
              const col = currentMeta.cb === "up" ? "#22d184" : "#ff4d6d";
              ctx.strokeStyle = col;
              ctx.lineWidth = 2;
              ctx.setLineDash([6, 3]);
              ctx.beginPath();
              ctx.moveTo(x1, yBrk);
              ctx.lineTo(pw, yBrk);
              ctx.stroke();
              ctx.setLineDash([]);
              ctx.fillStyle = col;
              ctx.fillText(`CB ${currentMeta.cb === "up" ? "▲" : "▼"} ${f2(currentMeta.cb_level)} @ ${currentMeta.cb_time}`, Math.max(8, xBrk + 6), currentMeta.cb === "up" ? yBrk - 6 : yBrk + 12);
            }
          }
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

  const markers = [];
  if (lay.cb && currentMeta?.cb_ts) {
    const up = currentMeta.cb === "up";
    markers.push({
      time: currentMeta.cb_ts,
      position: up ? "belowBar" : "aboveBar",
      color: up ? "#22d184" : "#ff4d6d",
      shape: up ? "arrowUp" : "arrowDown",
      text: `CB ${up ? "▲" : "▼"} ${currentMeta.cb_time}`,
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

// ---------- Auto Watchlist Clear / Restore & Custom Lists ----------
const todayStr = () => new Date(Date.now() + 19800 * 1000).toISOString().slice(0, 10);

function isAutoCleared(r) {
  const ca = prefs.cleared_auto || {};
  if (ca.date !== todayStr()) return false;
  const clearedTs = (ca.items || {})[r.symbol];
  return clearedTs != null && (r.cb_ts || 0) <= clearedTs;
}

function clearedCountToday() {
  const ca = prefs.cleared_auto || {};
  if (ca.date !== todayStr()) return 0;
  return Object.keys(ca.items || {}).length;
}

function activeCustomName() {
  if (prefs.active_list?.startsWith("custom:")) return prefs.active_list.slice(7);
  return null;
}

function ensureTargetListName() {
  const typed = $("saveListName").value.trim();
  if (typed) return typed;
  const cur = activeCustomName();
  if (cur) return cur;
  const names = Object.keys(prefs.custom_lists || {});
  if (names.length) return names[0];
  return "My Picks";
}

function refreshCustomSelect() {
  const lists = prefs.custom_lists || {};
  const names = Object.keys(lists);
  $("customCount").textContent = names.length;
  const sel = $("customListSel");
  sel.innerHTML = names.length
    ? names.map(n => `<option value="${esc(n)}">${esc(n)} (${lists[n].length})</option>`).join("")
    : `<option value="">No custom lists yet</option>`;
  const cur = activeCustomName();
  if (cur && lists[cur]) sel.value = cur;
  $("delListBtn").disabled = !names.length;
  $("addStockBtn").disabled = !names.length && !rows.length;
}

function setActiveTab(mode) {
  if (mode === "custom") {
    const names = Object.keys(prefs.custom_lists || {});
    const pick = activeCustomName() && prefs.custom_lists[activeCustomName()]
      ? activeCustomName()
      : (names[0] || "");
    savePrefs({ active_list: pick ? "custom:" + pick : "custom:" });
  } else {
    savePrefs({ active_list: mode });
  }
  applyTabUI();
  renderWatchlist();
}

function applyTabUI() {
  const mode = prefs.active_list?.startsWith("custom:") ? "custom" : (prefs.active_list || "auto");
  $("tabAuto").classList.toggle("active", mode === "auto");
  $("tabAll").classList.toggle("active", mode === "all");
  $("tabCustom").classList.toggle("active", mode === "custom");
  $("customBar").hidden = mode !== "custom";
  $("clearAutoBtn").hidden = mode !== "auto";
  const clCnt = clearedCountToday();
  $("restoreAutoBtn").hidden = mode !== "auto" || clCnt === 0;
  if (clCnt > 0) $("restoreAutoBtn").textContent = `Restore (${clCnt})`;
  refreshCustomSelect();
}

$("tabAuto").onclick = () => setActiveTab("auto");
$("tabAll").onclick = () => setActiveTab("all");
$("tabCustom").onclick = () => setActiveTab("custom");

$("customListSel").onchange = () => {
  const name = $("customListSel").value;
  if (!name) return;
  savePrefs({ active_list: "custom:" + name });
  renderWatchlist();
};

$("createListBtn").onclick = () => {
  const name = $("newListName").value.trim();
  if (!name) return;
  const lists = { ...(prefs.custom_lists || {}) };
  if (!lists[name]) lists[name] = [];
  $("newListName").value = "";
  savePrefs({ custom_lists: lists, active_list: "custom:" + name });
  applyTabUI();
  renderWatchlist();
};
$("newListName").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); $("createListBtn").click(); } });

$("delListBtn").onclick = () => {
  const cur = $("customListSel").value;
  if (!cur) return;
  const lists = { ...(prefs.custom_lists || {}) };
  delete lists[cur];
  const nextName = Object.keys(lists)[0];
  savePrefs({ custom_lists: lists, active_list: nextName ? "custom:" + nextName : "custom:" });
  applyTabUI();
  renderWatchlist();
};

function addSymbolToList(listName, sym) {
  sym = (sym || "").trim().toUpperCase();
  if (!sym) return;
  const lists = { ...(prefs.custom_lists || {}) };
  const arr = [...(lists[listName] || [])];
  if (!arr.includes(sym)) arr.push(sym);
  lists[listName] = arr;
  savePrefs({ custom_lists: lists });
  refreshCustomSelect();
  renderWatchlist();
}

function toggleSymbolInActiveOrFirstList(sym) {
  const lists = { ...(prefs.custom_lists || {}) };
  let target = activeCustomName();
  if (!target || !lists[target]) {
    target = Object.keys(lists)[0] || "My Picks";
    if (!lists[target]) lists[target] = [];
  }
  const arr = [...lists[target]];
  const idx = arr.indexOf(sym);
  if (idx >= 0) arr.splice(idx, 1);
  else arr.push(sym);
  lists[target] = arr;
  savePrefs({ custom_lists: lists });
  refreshCustomSelect();
  renderWatchlist();
}

$("addStockBtn").onclick = () => {
  const sym = $("addStockInput").value.trim().toUpperCase();
  if (!sym) return;
  if (rows.length && !bySymbol[sym]) {
    pushInfoToast(`${sym} is not in the active F&O list.`);
    return;
  }
  let target = $("customListSel").value || activeCustomName();
  if (!target) {
    target = "My Picks";
    savePrefs({ active_list: "custom:" + target });
  }
  addSymbolToList(target, sym);
  $("addStockInput").value = "";
};
$("addStockInput").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); $("addStockBtn").click(); } });

$("saveFilteredBtn").onclick = () => {
  if (!shownSymbols.length) return;
  const name = ensureTargetListName();
  const lists = { ...(prefs.custom_lists || {}) };
  const merged = [...new Set([...(lists[name] || []), ...shownSymbols])];
  lists[name] = merged;
  $("saveListName").value = "";
  savePrefs({ custom_lists: lists });
  applyTabUI();
  renderWatchlist();
  pushInfoToast(`Saved ${shownSymbols.length} filtered stocks to "${name}"`);
};

$("clearAutoBtn").onclick = async () => {
  try {
    const r = await (await fetch("/api/auto/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbols: shownSymbols }),
    })).json();
    if (r.ok && r.prefs) hydrateFromServerPrefs(r.prefs);
    renderWatchlist();
  } catch {}
};

$("restoreAutoBtn").onclick = async () => {
  try {
    const r = await (await fetch("/api/auto/restore", { method: "POST" })).json();
    if (r.ok && r.prefs) hydrateFromServerPrefs(r.prefs);
    renderWatchlist();
  } catch {}
};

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
  const mode = prefs.active_list?.startsWith("custom:") ? "custom" : (prefs.active_list || "auto");
  const customSet = mode === "custom" ? new Set((prefs.custom_lists || {})[activeCustomName()] || []) : null;
  const fl = prefs.filters || {};

  let list = rows.filter(r => {
    if (mode === "auto") {
      if (!r.auto_matched || isAutoCleared(r)) return false;
    } else if (mode === "custom") {
      if (!customSet.has(r.symbol)) return false;
    }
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
  const activeAuto = rows.filter(r => r.auto_matched && !isAutoCleared(r));
  $("autoCount").textContent = activeAuto.length;
  $("allCount").textContent = rows.length;

  const list = filteredRows();
  shownSymbols = list.map(r => r.symbol);
  const mode = prefs.active_list?.startsWith("custom:") ? "custom" : (prefs.active_list || "auto");
  $("shownInfo").textContent = `${list.length}`;
  renderSortHeaders();

  const curCustom = activeCustomName();
  const customSet = curCustom ? new Set((prefs.custom_lists || {})[curCustom] || []) : new Set(Object.values(prefs.custom_lists || {}).flat());

  const tbody = $("wlBody");
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted" style="text-align:center;padding:22px 8px">${
      mode === "auto"
        ? "No active CB matches (or cleared)."
        : mode === "custom"
          ? "This custom list is empty. Add a stock above or click ☆ on any row."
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
    const inList = customSet.has(r.symbol);
    return `<tr data-s="${esc(r.symbol)}" class="${r.symbol === selectedSym ? "sel" : ""} ${flashSet.has(r.symbol) ? "new-flash" : ""}">
      <td class="sym-cell"><button class="star-btn ${inList ? "in" : ""}" data-star="${esc(r.symbol)}" type="button" title="Toggle in custom watchlist">${inList ? "★" : "☆"}</button><span class="sym-name">${esc(r.symbol)}</span></td>
      <td class="num">${f2(r.ltp)}</td>
      <td class="num ${chgCls}">${pctStr(r.chg_pct)}</td>
      <td class="num ${p930Cls} desktop-col">${pctStr(r.post15_pct)}</td>
      <td class="num ${p930Cls} desktop-col">${f2(scrVal)}</td>
      <td>${cbCell}</td>
      <td class="ctr">${brkTag(r.pd_break)}</td>
      <td class="ctr">${brkTag(r.first_break)}</td>
      <td class="ctr desktop-col"><span class="logic-badge ${st}" title="${esc(st.toUpperCase())}">${lgIcon}</span></td>
    </tr>`;
  }).join("");

  tbody.querySelectorAll("tr[data-s]").forEach(tr => {
    tr.onclick = e => {
      const star = e.target.closest("[data-star]");
      if (star) { e.stopPropagation(); toggleSymbolInActiveOrFirstList(star.dataset.star); return; }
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

function triggerAlertsFor(newRows) {
  const al = prefs.alerts || {};
  if (!al.enabled) return;
  const matched = newRows.filter(r => al.condition === "aligned" ? (r.aligned_live || r.aligned_at_cb) : true);
  if (!matched.length) return;
  matched.forEach(r => pushAlertToast(r));
  beep();
  if (al.desktop && "Notification" in window && Notification.permission === "granted") {
    matched.slice(0, 3).forEach(r => new Notification(`${r.symbol} CB ${r.cb === "up" ? "▲" : "▼"}`, { body: `@ ${r.cb_time} · LTP ₹${f2(r.ltp)}` }));
  }
}

// ---------- Data Polling (Backend Cache Only) ----------
let nextSyncAtMs = 0;

function renderStatus(st) {
  if (!st) return;
  const isUpstox = st.mode === "upstox";
  const hasErr = !!(st.token_error || st.last_error);
  $("statusDot").className = "dot " + (hasErr ? "err" : isUpstox ? "live" : "");
  $("statusText").textContent = isUpstox
    ? (st.token_error ? "Upstox Token Error" : `Upstox · ${st.symbols_count} F&O`)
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
    : `5m ${cTime} → ${nTime}${mktTag} · PD ${st.pd_loaded}/${st.pd_total}`;
  $("modeUpstox").classList.toggle("active", st.mode === "upstox");
  $("modeMock").classList.toggle("active", st.mode === "mock");
}

function updateFnoDatalist() {
  const dl = $("fnoDatalist");
  if (dl.children.length === rows.length && rows.length > 0) return;
  dl.innerHTML = rows.map(r => `<option value="${esc(r.symbol)}">`).join("");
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
      auto_matched: !!r.cb,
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

async function enterLiveReplay() {
  replayActive = true;
  $("liveReplayBtn").classList.add("primary");
  $("liveReplayBar").hidden = false;
  document.body.classList.add("live-replay-on");
  $("statusDot").className = "dot ok";
  $("statusText").textContent = "Replay Mode";

  if (!replayDates.length) {
    try {
      const d = await (await fetch("/api/history/dates")).json();
      replayDates = d.dates || [];
      $("lrDateSel").innerHTML = replayDates.map(day => `<option value="${esc(day)}">${esc(day)}</option>`).join("");
      replayDay = replayDates[0] || null;
    } catch {}
  } else if (!replayDay) {
    replayDay = $("lrDateSel").value || replayDates[0] || null;
  }

  if (replayDay) {
    $("lrDateSel").value = replayDay;
    await loadLiveReplayFrame(replayMinute);
  } else {
    $("syncMeta").textContent = "No history dates yet";
  }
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
    updateFnoDatalist();
    renderStatus(res.state);
    if (typeof syncSandboxBadge === "function") syncSandboxBadge(res.state);
    renderLiveLeaders();

    const newFlashes = new Set();
    const curAuto = rows.filter(r => r.auto_matched && !isAutoCleared(r));
    if (!autoInitialized) {
      curAuto.forEach(r => knownAuto.add(r.symbol));
      autoInitialized = true;
    } else {
      const newlyAdded = curAuto.filter(r => !knownAuto.has(r.symbol));
      if (newlyAdded.length) {
        newlyAdded.forEach(r => { knownAuto.add(r.symbol); newFlashes.add(r.symbol); });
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
  } catch (e) {
    $("statusDot").className = "dot err";
    $("statusText").textContent = "Server offline";
  }
}

async function triggerBackendManualSync(btnEl, defaultLbl) {
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = "Syncing…"; }
  try {
    const resp = await fetch("/api/refresh", { method: "POST" });
    const r = await resp.json().catch(() => null);
    if (!resp.ok || (r && r.ok === false)) {
      pushInfoToast(r?.error || `Sync rejected (HTTP ${resp.status})`);
    } else if (r?.skipped === "already_syncing") {
      pushInfoToast("Backend sync is already running.");
    } else {
      pushInfoToast("Backend sync started.");
    }
  } catch {
    pushInfoToast("Failed to reach backend.");
  } finally {
    setTimeout(async () => {
      await pollWatchlist();
      if (btnEl) { btnEl.disabled = false; btnEl.textContent = defaultLbl; }
    }, 1500);
  }
}

if ($("refreshBtn")) $("refreshBtn").onclick = () => triggerBackendManualSync($("refreshBtn"), "⟳ Sync");
if ($("modalSyncBtn")) $("modalSyncBtn").onclick = () => triggerBackendManualSync($("modalSyncBtn"), "⟳ Sync Now");

$("autoRefresh").onchange = () => savePrefs({ auto_refresh: $("autoRefresh").checked });

// ---------- Setup Modal (Upstox + Alerts) ----------
$("setupBtn").onclick = () => { $("setupMsg").textContent = ""; $("sbSetupMsg").textContent = ""; $("alertSaveMsg").textContent = ""; $("setupModal").classList.add("open"); };
$("closeSetup").onclick = () => $("setupModal").classList.remove("open");
$("setupModal").onclick = e => { if (e.target.id === "setupModal") $("setupModal").classList.remove("open"); };

function setSetupTab(tabId, paneId) {
  ["stTabUpstox", "stTabSandbox", "stTabAlerts"].forEach(id => $(id).classList.toggle("active", id === tabId));
  ["stPaneUpstox", "stPaneSandbox", "stPaneAlerts"].forEach(id => { $(id).hidden = id !== paneId; });
}
$("stTabUpstox").onclick = () => setSetupTab("stTabUpstox", "stPaneUpstox");
$("stTabSandbox").onclick = () => setSetupTab("stTabSandbox", "stPaneSandbox");
$("stTabAlerts").onclick = () => setSetupTab("stTabAlerts", "stPaneAlerts");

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
  autoInitialized = false;
  knownAuto.clear();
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

function saveAlertInputs() {
  const al = {
    enabled: $("alEnabled").checked,
    sound: $("alSound").checked,
    desktop: $("alDesktop").checked,
    condition: $("alCondition").value,
  };
  if (al.desktop && "Notification" in window && Notification.permission === "default") {
    Notification.requestPermission().catch(() => {});
  }
  savePrefs({ alerts: al });
  $("alertSaveMsg").textContent = "Alert preferences saved.";
  setTimeout(() => { $("alertSaveMsg").textContent = ""; }, 2000);
}
["alEnabled", "alSound", "alDesktop", "alCondition"].forEach(id => $(id).onchange = saveAlertInputs);

$("modeMock").onclick = async () => {
  const r = await (await fetch("/api/settings/mode", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "mock" }) })).json();
  if (r.ok) { autoInitialized = false; knownAuto.clear(); lastCandleSync = null; await pollWatchlist(); $("setupModal").classList.remove("open"); }
};
$("modeUpstox").onclick = async () => {
  const r = await (await fetch("/api/settings/mode", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "upstox" }) })).json();
  if (!r.ok) { $("setupMsg").className = "setup-msg err"; $("setupMsg").textContent = r.error || "Save an Upstox token first."; return; }
  autoInitialized = false; knownAuto.clear(); lastCandleSync = null; await pollWatchlist(); $("setupModal").classList.remove("open");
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
      autoInitialized = false; knownAuto.clear(); lastCandleSync = null;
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
  autoInitialized = false; knownAuto.clear(); lastCandleSync = null;
  await pollWatchlist();
};

function applyPrefsToUI() {
  document.documentElement.classList.toggle("dark", prefs.theme === "dark");
  applyThemeUI();
  $("autoRefresh").checked = prefs.auto_refresh !== false;
  const al = prefs.alerts || {};
  $("alEnabled").checked = al.enabled !== false;
  $("alSound").checked = al.sound !== false;
  $("alDesktop").checked = !!al.desktop;
  $("alCondition").value = al.condition || "cb";
  const cs = prefs.cb_start || "09:15";
  const ce = prefs.cb_end || "10:00";
  $("cbStartSel").value = cs;
  $("cbEndSel").value = ce;
  $("chartPrevSel").checked = prefs.chart_prev_session !== false;
  $("cbSubLabel").textContent = `F&O Auto Watchlist · CB ${cs}–${ce}`;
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
