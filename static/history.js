const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const f2 = v => (v == null || !isFinite(v) ? "–" : Number(v).toFixed(2));
const pctStr = v => (v == null || !isFinite(v) ? "–" : `${v > 0 ? "+" : ""}${Number(v).toFixed(2)}%`);
const fmtVol = v => (v >= 1e5 ? (v / 1e5).toFixed(1) + "L" : v >= 1e3 ? (v / 1e3).toFixed(1) + "K" : String(Math.round(v || 0)));

const jget = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch { return d; } };
const jset = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

let currentDay = "";
let viewMode = "eod";        // "eod" | "replay"
let replayMin = 375;
let playing = false;
let rpSeq = 0;
let eodBenchmark = null;     // Always holds the day's EOD Top 10 (5 Bull + 5 Bear) even during playback
let currentData = null;      // { day, top5_bull, top5_bear, top_bull, top_bear, timeline, stocks, ... }
let activeFilter = "all";
let activeTimeFilter = null;
let sortKey = "gradual_score";
let sortDir = -1;
let cbStartStr = "09:15";
let cbEndStr = "10:00";
let chartPrevSession = true;
let eodExpanded = jget("ld-eod-exp", true);
let layers = jget("ld-layers", { cb: true, pd: true, f15: true, vwap: true, ema: false, vol: true });

// ---------- Theme ----------
function isDark() { return document.documentElement.classList.contains("dark"); }
function chartPalette() {
  return isDark()
    ? { bg: "#07090d", text: "#7e8799", grid: "rgba(255,255,255,0.045)", line: "rgba(255,255,255,0.1)", up: "#22d184", down: "#ff4d6d" }
    : { bg: "#ffffff", text: "#647084", grid: "#eff2f6", line: "#d9dee6", up: "#1f9d5c", down: "#d6455d" };
}
function applyThemeUI() {
  $("themeBtn").textContent = isDark() ? "☀ Light" : "☾ Dark";
  const p = chartPalette();
  if (mChart) {
    mChart.applyOptions({
      layout: { background: { color: p.bg }, textColor: p.text },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      timeScale: { borderColor: p.line },
      rightPriceScale: { borderColor: p.line },
    });
    mCandle.applyOptions({ upColor: p.up, downColor: p.down, wickUpColor: p.up, wickDownColor: p.down });
  }
}
$("themeBtn").onclick = () => {
  document.documentElement.classList.toggle("dark");
  try { localStorage.setItem("ld-theme", isDark() ? "dark" : "light"); } catch {}
  applyThemeUI();
};

// ---------- Helpers ----------
const hmStr = m => {
  const tot = 555 + m;
  return `${String(Math.floor(tot / 60)).padStart(2, "0")}:${String(tot % 60).padStart(2, "0")}`;
};
const brkTag = v => (v === "up" ? '<span class="tag-sm up">▲</span>' : v === "down" ? '<span class="tag-sm down">▼</span>' : '<span class="tag-sm flat">–</span>');

// ---------- Pinned EOD Top 5 Bullish & Top 5 Bearish Cards ----------
function cardHTML(r, rank, side, liveSnap) {
  if (!eodExpanded) {
    return `<div class="top3-card ${side} compact" data-sym="${esc(r.symbol)}" title="Click to view ${esc(r.symbol)} chart">
      <strong>${esc(r.symbol)}</strong>
    </div>`;
  }
  const chgCls = (r.chg_pct || 0) >= 0 ? "up" : "down";
  const p15Cls = (r.post15_pct || 0) >= 0 ? "up" : "down";
  const scrVal = Math.abs(r.gradual_score ?? r.post15_pct ?? 0);
  const status = r.logic_status || "missed";
  const statusLabel = status === "worked" ? "✓ WORKED" : status === "partial" ? "◐ PARTIAL" : "✗ MISSED";
  const cbText = r.cb ? `<span class="tag-sm ${r.cb}">CB ${r.cb === "up" ? "▲" : "▼"} ${r.cb_time}</span>` : '<span class="tag-sm flat">No CB</span>';
  const winTag = r.cb_in_10_15
    ? '<span class="tag-sm up">+15m ✓</span>'
    : r.cb_in_10_11
      ? '<span class="tag-sm up">+1h ✓</span>'
      : "";
  const pdTag = `<span class="tag-sm ${r.pd_at_cb || r.pd_break || "flat"}">PD ${(r.pd_at_cb || r.pd_break) === "up" ? "▲" : (r.pd_at_cb || r.pd_break) === "down" ? "▼" : "–"}</span>`;
  const f15Tag = `<span class="tag-sm ${r.first_at_cb || r.first_break || "flat"}">15m ${(r.first_at_cb || r.first_break) === "up" ? "▲" : (r.first_at_cb || r.first_break) === "down" ? "▼" : "–"}</span>`;
  const liveLine = liveSnap
    ? `<div class="t3-sub"><span>At ${hmStr(replayMin)}: <b class="${(liveSnap.chg_pct || 0) >= 0 ? "up" : "down"}">${pctStr(liveSnap.chg_pct)}</b></span><span>${liveSnap.cb ? `CB ${liveSnap.cb === "up" ? "▲" : "▼"} ${liveSnap.cb_time}` : "Pre-CB"}</span></div>`
    : "";

  return `<div class="top3-card ${side}" data-sym="${esc(r.symbol)}">
    <div class="t3-top">
      <span class="t3-rank">#${rank}</span>
      <strong>${esc(r.symbol)}</strong>
      <span class="logic-badge ${status}">${statusLabel}</span>
      <span class="t3-px">₹${f2(r.close)}</span>
    </div>
    <div class="t3-metrics">
      <div><span>EOD %</span><b class="${chgCls}">${pctStr(r.chg_pct)}</b></div>
      <div><span>9:30+ %</span><b class="${p15Cls}">${pctStr(r.post15_pct)}</b></div>
      <div><span>Score</span><b class="${p15Cls}">${f2(scrVal)}</b></div>
    </div>
    <div class="t3-flags">
      ${cbText} ${pdTag} ${f15Tag} ${winTag}
    </div>
    ${liveLine}
  </div>`;
}

function syncEodToggleBtn() {
  if ($("toggleEodBtn")) $("toggleEodBtn").textContent = eodExpanded ? "▴ Hide Details" : "▾ Expand Details";
}

function renderTop3(d) {
  syncEodToggleBtn();
  const bench = eodBenchmark || d;
  const bulls = bench.top5_bull || bench.top3_bull || [];
  const bears = bench.top5_bear || bench.top3_bear || [];
  const allTen = [...bulls, ...bears];
  const worked = allTen.filter(x => x.logic_status === "worked").length;
  const cbAny = allTen.filter(x => !!x.cb).length;
  const in1015 = allTen.filter(x => x.cb_in_10_15).length;
  const in1011 = allTen.filter(x => x.cb_in_10_11).length;

  $("scorecardPills").innerHTML = `
    <span class="logic-badge ${worked >= 5 ? "worked" : worked >= 2 ? "partial" : "missed"}">Logic Worked: ${worked}/${allTen.length}</span>
    <span class="badge">CB ${cbStartStr}–${cbEndStr}</span>
    <span class="badge">CB Fired: ${cbAny}/${allTen.length}</span>
    <span class="badge">+15m CB: ${in1015}/${allTen.length}</span>
    <span class="badge">+1h CB: ${in1011}/${allTen.length}</span>
  `;

  $("bull1011Badge").textContent = `+1h CB ▲: ${d.bull_cb_10_11 ?? 0}`;
  $("bear1011Badge").textContent = `+1h CB ▼: ${d.bear_cb_10_11 ?? 0}`;

  const bySymLive = viewMode === "replay" && d.stocks
    ? Object.fromEntries(d.stocks.map(s => [s.symbol, s]))
    : null;

  $("top5BullCards").innerHTML = bulls.length
    ? bulls.map((r, i) => cardHTML(r, i + 1, "bull", bySymLive?.[r.symbol])).join("")
    : '<div class="muted" style="padding:14px">No EOD bullish leaders.</div>';
  $("top5BearCards").innerHTML = bears.length
    ? bears.map((r, i) => cardHTML(r, i + 1, "bear", bySymLive?.[r.symbol])).join("")
    : '<div class="muted" style="padding:14px">No EOD bearish leaders.</div>';

  document.querySelectorAll(".top3-card[data-sym]").forEach(c => {
    c.onclick = () => openChartModal(c.dataset.sym);
  });

  // Show current replay leaders strip directly below EOD Top 5 when replaying
  const rpBar = $("replayLeadersBar");
  if (viewMode === "replay") {
    rpBar.hidden = false;
    $("rpLeadersTitle").textContent = `REPLAY LEADERS AT ${hmStr(replayMin)} · CLICK ANY CARD TO INSPECT CHART`;
    const mkLeader = (x, idx, side) => {
      const chgCls = (x.chg_pct || 0) >= 0 ? "up" : "down";
      const cbTxt = x.cb ? `<span class="tag-sm ${x.cb}">CB ${x.cb === "up" ? "▲" : "▼"} ${x.cb_time}</span>` : '<span class="tag-sm flat">Pre-CB</span>';
      const pdTxt = `<span class="tag-sm ${x.pd_break || "flat"}">PD ${x.pd_break === "up" ? "▲" : x.pd_break === "down" ? "▼" : "–"}</span>`;
      const f15Txt = `<span class="tag-sm ${x.first_break || "flat"}">15m ${x.first_break === "up" ? "▲" : x.first_break === "down" ? "▼" : "–"}</span>`;
      return `<button class="rp-leader-card ${side}" data-rsym="${esc(x.symbol)}" type="button">
        <div class="rpl-top"><span class="rpl-rk">#${idx + 1}</span><strong>${esc(x.symbol)}</strong><span class="${chgCls}">${pctStr(x.chg_pct)}</span></div>
        <div class="rpl-bot"><span>₹${f2(x.close)}</span><span>9:30+: ${pctStr(x.post15_pct)} · Scr ${f2(Math.abs(x.gradual_score ?? x.post15_pct ?? 0))}</span></div>
        <div class="t3-flags" style="margin-top:5px">${cbTxt} ${pdTxt} ${f15Txt}</div>
      </button>`;
    };
    const bulls5 = (d.top5_bull || d.top_bull || []).slice(0, 5);
    const bears5 = (d.top5_bear || d.top_bear || []).slice(0, 5);
    $("rpLeadersBull").innerHTML = bulls5.length ? bulls5.map((x, i) => mkLeader(x, i, "bull")).join("") : '<span class="muted">No bullish leaders yet.</span>';
    $("rpLeadersBear").innerHTML = bears5.length ? bears5.map((x, i) => mkLeader(x, i, "bear")).join("") : '<span class="muted">No bearish leaders yet.</span>';
    rpBar.querySelectorAll("[data-rsym]").forEach(b => {
      b.onclick = () => openChartModal(b.dataset.rsym);
    });
  } else {
    rpBar.hidden = true;
  }
}

$("toggleEodBtn").onclick = () => {
  eodExpanded = !eodExpanded;
  jset("ld-eod-exp", eodExpanded);
  fetch("/api/prefs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ eod_expanded: eodExpanded }),
  }).catch(() => {});
  if (currentData) renderTop3(currentData);
};

// ---------- Signal Count Timeline ----------
function renderTimeline(d) {
  const tl = d.timeline || [];
  $("clearTimeFilter").hidden = !activeTimeFilter;
  if (!tl.length) {
    $("timelineStrip").innerHTML = '<span class="muted" style="padding:6px">No CB signals fired up to this minute.</span>';
    return;
  }
  const toMins = s => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
  const endM = toMins(cbEndStr);
  $("timelineStrip").innerHTML = tl.map(t => {
    const tm = toMins(t.time);
    const in1011 = tm > endM && tm <= endM + 60;
    const on = activeTimeFilter === t.time;
    return `<button class="tl-chip ${in1011 ? "win1011" : ""} ${on ? "active" : ""}" data-tm="${esc(t.time)}" type="button">
      <b>${esc(t.time)}</b>
      <span class="up">▲${t.up}</span>
      <span class="down">▼${t.down}</span>
    </button>`;
  }).join("");

  $("timelineStrip").querySelectorAll(".tl-chip").forEach(btn => {
    btn.onclick = () => {
      activeTimeFilter = activeTimeFilter === btn.dataset.tm ? null : btn.dataset.tm;
      renderTimeline(currentData);
      renderWatchlist();
    };
  });
}

$("clearTimeFilter").onclick = () => {
  activeTimeFilter = null;
  renderTimeline(currentData);
  renderWatchlist();
};

// ---------- Watchlist Table (All Stocks) ----------
function sortVal(r, key) {
  if (key === "cb_sort") {
    if (!r.cb) return null;
    return (r.cb === "up" ? 1e12 : -1e12) + (r.cb_ts || 0);
  }
  if (["pd_at_cb", "first_at_cb", "pd_break", "first_break"].includes(key)) {
    return r[key] === "up" ? 2 : r[key] === "down" ? 1 : null;
  }
  if (key === "logic_status") {
    return r.logic_status === "worked" ? 3 : r.logic_status === "partial" ? 2 : 1;
  }
  if (key === "gradual_score") {
    return Math.abs(r.gradual_score || 0);
  }
  return r[key];
}

function renderWatchlist() {
  if (!currentData) return;
  const q = $("hSearch").value.trim().toUpperCase();
  const top10BullSet = new Set((currentData.top_bull || []).slice(0, 10).map(x => x.symbol));
  const top10BearSet = new Set((currentData.top_bear || []).slice(0, 10).map(x => x.symbol));

  let list = (currentData.stocks || []).filter(r => {
    if (q && !r.symbol.includes(q)) return false;
    if (activeTimeFilter && r.cb_time !== activeTimeFilter) return false;
    if (activeFilter === "cb1015" && !r.cb_in_10_15) return false;
    if (activeFilter === "cb1011" && !r.cb_in_10_11) return false;
    if (activeFilter === "top10bull" && !top10BullSet.has(r.symbol)) return false;
    if (activeFilter === "top10bear" && !top10BearSet.has(r.symbol)) return false;
    if (activeFilter === "aligned" && !r.aligned_at_cb) return false;
    return true;
  });

  list.sort((a, b) => {
    const va = sortVal(a, sortKey);
    const vb = sortVal(b, sortKey);
    if (va == null && vb == null) return a.symbol.localeCompare(b.symbol);
    if (va == null) return 1;
    if (vb == null) return -1;
    if (va === vb) return a.symbol.localeCompare(b.symbol);
    return (va > vb ? 1 : -1) * sortDir;
  });

  $("histShownCount").textContent = list.length;

  document.querySelectorAll("#histTable th[data-hsort]").forEach(th => {
    const base = th.dataset.label || th.textContent.replace(/[▲▼\s]+$/, "");
    th.dataset.label = base;
    const on = th.dataset.hsort === sortKey;
    th.classList.toggle("sorted", on);
    th.textContent = on ? `${base} ${sortDir > 0 ? "▲" : "▼"}` : base;
  });

  const tb = $("histBody");
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="11" class="muted" style="text-align:center;padding:24px">No stocks match this filter.</td></tr>';
    return;
  }

  tb.innerHTML = list.map(r => {
    const cCls = (r.chg_pct || 0) >= 0 ? "up" : "down";
    const pCls = (r.post15_pct || 0) >= 0 ? "up" : "down";
    const scrVal = Math.abs(r.gradual_score ?? r.post15_pct ?? 0);
    const cbCell = r.cb ? `<span class="tag-sm ${r.cb}">${r.cb === "up" ? "▲" : "▼"} ${r.cb_time}</span>` : '<span class="muted">–</span>';
    const st = r.logic_status || "missed";
    const stLbl = st === "worked" ? "✓ WORKED" : st === "partial" ? "◐ PARTIAL" : "✗ MISSED";
    return `<tr data-sym="${esc(r.symbol)}">
      <td><strong>${esc(r.symbol)}</strong></td>
      <td class="num">${f2(r.close)}</td>
      <td class="num ${cCls}">${pctStr(r.chg_pct)}</td>
      <td class="num ${pCls}">${pctStr(r.post15_pct)}</td>
      <td class="num ${pCls}">${f2(scrVal)}</td>
      <td>${cbCell}</td>
      <td class="ctr">${brkTag(r.pd_at_cb)}</td>
      <td class="ctr">${brkTag(r.first_at_cb)}</td>
      <td class="ctr">${brkTag(r.pd_break)}</td>
      <td class="ctr">${brkTag(r.first_break)}</td>
      <td class="ctr"><span class="logic-badge ${st}">${stLbl}</span></td>
    </tr>`;
  }).join("");

  tb.querySelectorAll("tr[data-sym]").forEach(tr => {
    tr.onclick = () => openChartModal(tr.dataset.sym);
  });
}

document.querySelectorAll("#histTable th[data-hsort]").forEach(th => {
  th.onclick = () => {
    const k = th.dataset.hsort;
    sortDir = sortKey === k ? -sortDir : (k === "symbol" ? 1 : -1);
    sortKey = k;
    renderWatchlist();
  };
});

document.querySelectorAll(".hist-filters .fchip").forEach(btn => {
  btn.onclick = () => {
    activeFilter = btn.dataset.hf;
    document.querySelectorAll(".hist-filters .fchip").forEach(b => b.classList.toggle("active", b === btn));
    if (activeFilter === "top10bull") { sortKey = "gradual_score"; sortDir = -1; }
    if (activeFilter === "top10bear") { sortKey = "gradual_score"; sortDir = -1; }
    renderWatchlist();
  };
});
$("hSearch").oninput = () => renderWatchlist();

// ---------- Data Loading & Replay ----------
async function loadEOD(day) {
  if (!day) return;
  playing = false;
  $("rpPlayBtn").textContent = "▶ Play Replay";
  viewMode = "eod";
  replayMin = 375;
  $("rpSlider").value = 375;
  $("rpClock").textContent = "EOD · 15:30";
  const d = await (await fetch(`/api/history/eod?date=${encodeURIComponent(day)}`)).json();
  if (d.error) { $("histSummaryPill").textContent = d.error; return; }
  currentData = d;
  eodBenchmark = d;
  $("histSummaryPill").textContent = `${d.total_stocks} F&O · Computed once @ ${(d.computed_at || "").slice(11, 19)}`;
  renderTop3(d);
  renderTimeline(d);
  renderWatchlist();
}

async function loadReplayFrame(m) {
  if (!currentDay) return;
  const seq = ++rpSeq;
  viewMode = "replay";
  replayMin = Math.max(5, Math.min(375, m));
  $("rpSlider").value = replayMin;
  $("rpClock").textContent = `REPLAY · ${hmStr(replayMin)}`;
  const d = await (await fetch(`/api/history/replay?date=${encodeURIComponent(currentDay)}&m=${replayMin}`)).json();
  if (seq !== rpSeq || d.error) return;
  currentData = d;
  $("histSummaryPill").textContent = `Replay ${hmStr(replayMin)} · ${d.total_stocks} F&O`;
  renderTop3(d);
  renderTimeline(d);
  renderWatchlist();
  // Warm next 5m frame during playback just like reference Smart Money Replay
  if (playing && replayMin + 5 <= 375) {
    fetch(`/api/history/replay?date=${encodeURIComponent(currentDay)}&m=${replayMin + 5}`).catch(() => {});
  }
}

async function togglePlay() {
  if (!currentDay) return;
  playing = !playing;
  $("rpPlayBtn").textContent = playing ? "❚❚ Pause" : "▶ Play Replay";
  if (playing && (viewMode === "eod" || replayMin >= 375)) replayMin = 40; // start right before 10:00 AM
  while (playing && replayMin < 375) {
    const t0 = performance.now();
    await loadReplayFrame(replayMin + 5);
    const wait = 1100 / (+$("rpSpeed").value || 2) - (performance.now() - t0);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
  }
  if (replayMin >= 375) {
    playing = false;
    $("rpPlayBtn").textContent = "▶ Play Replay";
  }
}

$("rpPlayBtn").onclick = togglePlay;
$("rpEodBtn").onclick = () => loadEOD(currentDay);
$("rpSlider").oninput = e => { $("rpClock").textContent = `REPLAY · ${hmStr(+e.target.value)}`; };
$("rpSlider").onchange = e => { playing = false; $("rpPlayBtn").textContent = "▶ Play Replay"; loadReplayFrame(+e.target.value); };
document.querySelectorAll(".rb-jumps [data-jump]").forEach(b => {
  b.onclick = () => { playing = false; $("rpPlayBtn").textContent = "▶ Play Replay"; loadReplayFrame(+b.dataset.jump); };
});

$("dateSelect").onchange = () => {
  currentDay = $("dateSelect").value;
  activeTimeFilter = null;
  loadEOD(currentDay);
};

$("syncYahooBtn").onclick = async () => {
  const btn = $("syncYahooBtn");
  btn.disabled = true;
  btn.textContent = "Syncing…";
  try {
    let offset = 0;
    let lastRes = null;
    while (true) {
      const resp = await fetch("/api/history/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ days: 10, offset, limit: 25 }),
      });
      const res = await resp.json().catch(() => null);
      if (!resp.ok || !res || res.ok === false) {
        $("histSummaryPill").textContent = res?.error || `Sync failed (HTTP ${resp.status})`;
        return;
      }
      if (res.skipped === "already_syncing") {
        $("histSummaryPill").textContent = "History sync already running…";
        return;
      }
      lastRes = res;
      if (res.done !== false || !res.next_offset || res.next_offset <= offset) break;
      offset = res.next_offset;
      btn.textContent = `${offset}/${res.total}…`;
      $("histSummaryPill").textContent = `Syncing ${offset}/${res.total}…`;
    }
    await bootHistory();
    $("histSummaryPill").textContent = `Synced (${lastRes?.source || "ok"}): ${(lastRes?.days || []).length} days`;
  } finally {
    btn.disabled = false;
    btn.textContent = "⟳ Sync Past Days";
  }
};

// ---------- Pop-up Chart Modal (Only opens when user clicks a stock) ----------
let mChart = null, mCandle = null, mVol = null, mVwap = null, mEma9 = null, mEma21 = null;
let mBars = [], mMeta = null, mPdLines = [], mSessionStartTs = null, mOpenSym = null;

function ensureModalChart() {
  if (mChart) return;
  const p = chartPalette();
  mChart = LightweightCharts.createChart($("mChart"), {
    layout: { background: { color: p.bg }, textColor: p.text, fontFamily: "JetBrains Mono", fontSize: 11 },
    grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
    crosshair: { mode: 0 },
    rightPriceScale: { borderColor: p.line },
    timeScale: {
      borderColor: p.line,
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 6,
      tickMarkFormatter: ts => new Date(ts * 1000).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }),
    },
    localization: {
      timeFormatter: ts => new Date(ts * 1000).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }),
    },
  });
  mCandle = mChart.addCandlestickSeries({ upColor: p.up, downColor: p.down, borderVisible: false, wickUpColor: p.up, wickDownColor: p.down });
  mVol = mChart.addHistogramSeries({ priceFormat: { type: "volume" }, priceScaleId: "vol" });
  mChart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
  mVwap = mChart.addLineSeries({ color: "#3b82f6", lineWidth: 1.5, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });
  mEma9 = mChart.addLineSeries({ color: "#f59e0b", lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
  mEma21 = mChart.addLineSeries({ color: "#a855f7", lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
  new ResizeObserver(() => {
    mChart.applyOptions({ width: $("mChart").clientWidth, height: $("mChart").clientHeight });
  }).observe($("mChart"));

  mChart.subscribeCrosshairMove(param => {
    const c = param?.seriesData?.get(mCandle);
    if (c) {
      const v = param.seriesData.get(mVol);
      updateMLegend({ ...c, volume: v ? v.value : 0 });
    } else if (mBars.length) {
      updateMLegend(mBars[mBars.length - 1]);
    }
  });
  requestAnimationFrame(drawModalOverlay);
}

function updateMLegend(b) {
  if (!b) { $("mLegend").innerHTML = ""; return; }
  const chg = b.open ? ((b.close - b.open) / b.open) * 100 : 0;
  $("mLegend").innerHTML = `<span>O ${f2(b.open)}</span><span>H ${f2(b.high)}</span><span>L ${f2(b.low)}</span>` +
    `<span class="${b.close >= b.open ? "up" : "down"}">C ${f2(b.close)} (${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%)</span><span>V ${fmtVol(b.volume)}</span>`;
}

function drawModalOverlay() {
  const cv = $("mOverlay");
  const wrap = $("mChart");
  if ($("chartModal").classList.contains("open") && mChart && wrap.clientWidth && wrap.clientHeight) {
    const dpr = window.devicePixelRatio || 1;
    const W = wrap.clientWidth, H = wrap.clientHeight;
    if (cv.width !== W * dpr || cv.height !== H * dpr) {
      cv.width = W * dpr; cv.height = H * dpr;
      cv.style.width = W + "px"; cv.style.height = H + "px";
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (mMeta && mBars.length) {
      const ts = mChart.timeScale(), pw = ts.width();
      const xSess = mSessionStartTs ? (ts.timeToCoordinate(mSessionStartTs) ?? 0) : 0;
      ctx.save();
      ctx.beginPath(); ctx.rect(0, 0, pw, Math.max(0, H - 26)); ctx.clip();
      if (mSessionStartTs && mBars.length && mBars[0].time < mSessionStartTs && xSess > 4) {
        ctx.setLineDash([3, 4]); ctx.strokeStyle = "rgba(148,163,184,0.45)"; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(xSess, 0); ctx.lineTo(xSess, H - 26); ctx.stroke(); ctx.setLineDash([]);
      }
      if (layers.f15 && mMeta.first_high != null && mMeta.first_low != null) {
        const y1 = mCandle.priceToCoordinate(mMeta.first_high), y2 = mCandle.priceToCoordinate(mMeta.first_low);
        if (y1 != null && y2 != null) {
          ctx.fillStyle = "rgba(59,130,246,0.08)";
          ctx.fillRect(xSess, Math.min(y1, y2), Math.max(0, pw - xSess), Math.abs(y2 - y1));
          ctx.setLineDash([4, 4]); ctx.strokeStyle = "rgba(59,130,246,0.65)"; ctx.lineWidth = 1;
          [y1, y2].forEach(y => { ctx.beginPath(); ctx.moveTo(xSess, y); ctx.lineTo(pw, y); ctx.stroke(); });
          ctx.setLineDash([]);
        }
      }
      if (layers.cb && mMeta.cb_high != null && mMeta.cb_low != null && mMeta.cb_start_ts) {
        const x1 = ts.timeToCoordinate(mMeta.cb_start_ts) ?? 0;
        const x2 = ts.timeToCoordinate(mMeta.cb_end_ts) ?? (x1 + 30);
        const yHi = mCandle.priceToCoordinate(mMeta.cb_high), yLo = mCandle.priceToCoordinate(mMeta.cb_low);
        if (yHi != null && yLo != null) {
          const bw = Math.max(8, x2 - x1);
          ctx.fillStyle = "rgba(245,185,74,0.12)"; ctx.fillRect(x1, Math.min(yHi, yLo), bw, Math.abs(yLo - yHi));
          ctx.strokeStyle = "rgba(245,185,74,0.8)"; ctx.lineWidth = 1.2; ctx.strokeRect(x1 + 0.5, Math.min(yHi, yLo) + 0.5, bw, Math.abs(yLo - yHi));
          if (mMeta.cb && mMeta.cb_level != null) {
            const yBrk = mCandle.priceToCoordinate(mMeta.cb_level);
            if (yBrk != null) {
              const col = mMeta.cb === "up" ? "#22d184" : "#ff4d6d";
              ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.setLineDash([6, 3]);
              ctx.beginPath(); ctx.moveTo(x1, yBrk); ctx.lineTo(pw, yBrk); ctx.stroke(); ctx.setLineDash([]);
            }
          }
        }
      }
      ctx.restore();
    }
  }
  requestAnimationFrame(drawModalOverlay);
}

function renderModalChart() {
  if (!mChart) return;
  mCandle.setData(mBars);
  mVol.setData(layers.vol ? mBars.map(b => ({ time: b.time, value: b.volume, color: b.close >= b.open ? "rgba(34,209,132,0.35)" : "rgba(255,77,109,0.35)" })) : []);
  mVwap.setData(layers.vwap && mBars.length ? window.ChartOverlays.vwap(mBars) : []);
  mEma9.setData(layers.ema && mBars.length ? window.ChartOverlays.ema(mBars, 9) : []);
  mEma21.setData(layers.ema && mBars.length ? window.ChartOverlays.ema(mBars, 21) : []);

  mPdLines.forEach(l => mCandle.removePriceLine(l));
  mPdLines = [];
  if (layers.pd && mMeta) {
    if (mMeta.prev_high != null) mPdLines.push(mCandle.createPriceLine({ price: mMeta.prev_high, color: "#a855f7", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "PDH" }));
    if (mMeta.prev_low != null) mPdLines.push(mCandle.createPriceLine({ price: mMeta.prev_low, color: "#fb923c", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "PDL" }));
  }

  const markers = [];
  if (layers.cb && mMeta?.cb_ts) {
    const up = mMeta.cb === "up";
    markers.push({ time: mMeta.cb_ts, position: up ? "belowBar" : "aboveBar", color: up ? "#22d184" : "#ff4d6d", shape: up ? "arrowUp" : "arrowDown", text: `CB ${up ? "▲" : "▼"} ${mMeta.cb_time}` });
  }
  mCandle.setMarkers(markers);
  const w = $("mChart").clientWidth || 800;
  const h = $("mChart").clientHeight || 470;
  mChart.resize(w, h);
  mChart.priceScale("right").applyOptions({ autoScale: true });
  mChart.timeScale().fitContent();
  if (mBars.length) updateMLegend(mBars[mBars.length - 1]);
}

async function openChartModal(sym) {
  mOpenSym = sym;
  $("chartModal").classList.add("open");
  ensureModalChart();
  const q = new URLSearchParams({ date: currentDay, sym, prev: chartPrevSession ? "1" : "0" });
  if (viewMode === "replay") q.set("m", String(replayMin));
  const res = await (await fetch(`/api/history/candles?${q}`)).json();
  mBars = (res.candles || []).map(r => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] }));
  mMeta = res.meta;
  mSessionStartTs = res.session_start_ts || null;
  $("mSym").textContent = `${sym} · ${currentDay}${viewMode === "replay" ? " @ " + hmStr(replayMin) : ""}`;
  if (mMeta) {
    $("mPrice").innerHTML = `₹${f2(mMeta.close)} <span class="${(mMeta.chg_pct || 0) >= 0 ? "up" : "down"}">${pctStr(mMeta.chg_pct)}</span>`;
    $("mBadges").innerHTML = [
      mMeta.cb ? `<span class="tag-sm ${mMeta.cb}">CB ${mMeta.cb === "up" ? "▲" : "▼"} ${mMeta.cb_time}</span>` : "",
      mMeta.pd_at_cb ? `<span class="tag-sm ${mMeta.pd_at_cb}">PD@CB ${mMeta.pd_at_cb === "up" ? "▲" : "▼"}</span>` : "",
      mMeta.first_at_cb ? `<span class="tag-sm ${mMeta.first_at_cb}">15m@CB ${mMeta.first_at_cb === "up" ? "▲" : "▼"}</span>` : "",
    ].join("");
  }
  syncModalLayerPills();
  requestAnimationFrame(() => renderModalChart());
}

function syncModalLayerPills() {
  document.querySelectorAll("#mLayerPills .pill-btn[data-layer]").forEach(b => b.classList.toggle("on", !!layers[b.dataset.layer]));
  $("mPrevSessBtn").classList.toggle("on", !!chartPrevSession);
}
$("mLayerPills").onclick = async e => {
  const prevBtn = e.target.closest("#mPrevSessBtn");
  if (prevBtn) {
    chartPrevSession = !chartPrevSession;
    await fetch("/api/prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chart_prev_session: chartPrevSession }) });
    syncModalLayerPills();
    if (mOpenSym) openChartModal(mOpenSym);
    return;
  }
  const b = e.target.closest(".pill-btn[data-layer]");
  if (!b) return;
  layers[b.dataset.layer] = !layers[b.dataset.layer];
  jset("ld-layers", layers);
  syncModalLayerPills();
  renderModalChart();
};

$("closeChartModal").onclick = () => $("chartModal").classList.remove("open");
$("chartModal").onclick = e => { if (e.target.id === "chartModal") $("chartModal").classList.remove("open"); };
document.addEventListener("keydown", e => { if (e.key === "Escape") $("chartModal").classList.remove("open"); });

// ---------- Boot ----------
function populateHistCbSelect() {
  const times = [];
  for (let m = 570; m <= 870; m += 5) {
    const h = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    times.push(`${h}:${mm}`);
  }
  $("histCbEnd").innerHTML = times.map(t => `<option value="${t}">CB End ${t}${t === "10:00" ? " (Default)" : ""}</option>`).join("");
}
populateHistCbSelect();

$("histCbEnd").onchange = async () => {
  cbEndStr = $("histCbEnd").value;
  await fetch("/api/prefs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cb_end: cbEndStr }),
  });
  if (viewMode === "replay") await loadReplayFrame(replayMin);
  else await loadEOD(currentDay);
};

async function bootHistory() {
  applyThemeUI();
  const res = await (await fetch("/api/history/dates")).json();
  if (res.prefs) {
    cbStartStr = res.prefs.cb_start || "09:15";
    cbEndStr = res.prefs.cb_end || "10:00";
    chartPrevSession = res.prefs.chart_prev_session !== false;
    if (typeof res.prefs.eod_expanded === "boolean") {
      eodExpanded = res.prefs.eod_expanded;
      jset("ld-eod-exp", eodExpanded);
    }
    syncEodToggleBtn();
    $("histCbEnd").value = cbEndStr;
  }
  const dates = res.dates || [];
  const sel = $("dateSelect");
  if (!dates.length) {
    sel.innerHTML = '<option value="">No history saved</option>';
    $("histSummaryPill").textContent = "Click Sync Past Days";
    return;
  }
  sel.innerHTML = dates.map(d => `<option value="${esc(d)}">${esc(d === res.today ? `${d} (Today)` : d)}</option>`).join("");
  if (!currentDay || !dates.includes(currentDay)) currentDay = dates[0];
  sel.value = currentDay;
  await loadEOD(currentDay);
}

bootHistory();
