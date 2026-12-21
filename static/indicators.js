/* Client-side chart indicator overlays (VWAP and EMA 9/21) */
function calcEMA(values, period) {
  const k = 2 / (period + 1);
  let prev = null;
  return values.map((v, i) => {
    prev = i === 0 ? v : v * k + prev * (1 - k);
    return prev;
  });
}

window.ChartOverlays = {
  vwap(bars) {
    let pv = 0;
    let volSum = 0;
    let lastDay = -1;
    return bars.map(b => {
      const day = Math.floor((b.time + 19800) / 86400);
      if (day !== lastDay) {
        pv = 0;
        volSum = 0;
        lastDay = day;
      }
      const tp = (b.high + b.low + b.close) / 3;
      const v = b.volume || 0;
      pv += tp * v;
      volSum += v;
      return { time: b.time, value: volSum > 0 ? pv / volSum : tp };
    });
  },
  ema(bars, period) {
    const closes = bars.map(b => b.close);
    const vals = calcEMA(closes, period);
    return bars.map((b, i) => ({ time: b.time, value: vals[i] }));
  },
};
