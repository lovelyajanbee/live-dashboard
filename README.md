# Live Dashboard · F&O CB Scanner

Lightweight local dashboard for live NSE F&O stocks using **Upstox API** and **TradingView Lightweight Charts (`4.2.0`)**.

## Quick Start

```bash
cd /Users/kamal/Live-dashboard
./run.sh
```

Opens at **http://127.0.0.1:8820**.

## Upstox Token Setup (Inside the Dashboard)

1. Click **Upstox Setup** in the top bar.
2. Paste your Upstox **Analytics Token** (read-only, valid 1 year) or **Daily Access Token**.
3. Click **Test & Save** — the token is validated against Upstox and saved locally to `data/settings.json` (`0600` permissions).
4. You can switch between **Upstox API (Live)** and **Demo / Mock Mode** anytime from the same modal.

## Features Implemented

- **Left Watchlist Section:**
  - **Auto Watchlist:** Automatically adds F&O stocks that trigger **Consolidation Breakout (CB)** **after 10:00 AM** (`09:15–10:00` range, first closed 5-minute candle breaking high/low), with toast notifications, sound chime, `▲ Bull / ▼ Bear` filters, and `CB+PD+15m` alignment filter.
  - **All F&O Tab:** Searchable, sortable F&O universe (fetched from NSE F&O list with `watchlist.csv` fallback).
- **Center Interactive Chart (`lightweight-charts@4.2.0`):**
  - Plots **CB** (`09:15–10:00` consolidation box + breakout line + `CB ▲/▼` marker), **PD High / PD Low**, **15m Opening Range (`09:15–09:30`)**, **VWAP**, **EMA 9/21**, and **Volume**.
  - Dark & Light themes, responsive across desktop/tablet/mobile screens, keyboard `↑/↓` navigation, and crosshair OHLCV legend.
- **Right Analysis Section (Placeholder):**
  - Reserved layout for the upcoming History / EOD + LLM Bull/Bear prediction & Top 3 Bullish/Bearish gradual-trend recommendations.

## Requirements

- Python `3.10+`
- `Flask==3.1.3`
- `requests==2.34.2`
- `tzdata>=2024.1`
