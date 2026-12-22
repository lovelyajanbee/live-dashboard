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

## Deploying Online (pella.app / Gunicorn)

1. Push the repository to GitHub (private `data/` and `.env` remain excluded via `.gitignore`).
2. Set environment variables in Pella:
   - `DASHBOARD_PASSWORD=<strong-password>` *(protects the UI and unlocks remote Setup / Orders / Sync)*
   - `UPSTOX_ACCESS_TOKEN=<market-data-token>` *(optional; or set inside UI after login)*
   - `UPSTOX_SANDBOX_TOKEN=<sandbox-token>` *(optional; or set inside UI after login)*
   - `DATA_DIR=/path/to/persistent/data` *(recommended if Pella attaches persistent disk so `history.db` & `sandbox_orders` survive restarts)*
3. Set the start command (also defined in `Procfile`):
   ```bash
   gunicorn --workers 1 --threads 8 --timeout 120 --bind 0.0.0.0:$PORT app:app
   ```
   *(Use `--workers 1` so in-memory live candles/LTP/option cache stay unified; health check endpoint is `GET /healthz`.)*

## Requirements

- Python `3.10+`
- `Flask==3.1.3`
- `requests==2.34.2`
- `tzdata>=2024.1`
- `gunicorn>=22.0.0`
