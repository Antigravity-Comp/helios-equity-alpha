# AGENT.md — Helios Equity Alpha (`predicted-stocks-week-01`)

Architecture and operational checklist for **Helios Equity Alpha**, an intraday US large-cap quality momentum & cross-ETF relative-value strategy built for `predicted-stocks-week-01` (`asset_class: "stock"`, ranked by annualized `MPPM(gamma = 10)` over NYSE trading-day splits).

## Sandbox vs. Live Execution

- **Offline Sandbox (`main.ts`)**: Runs in a network-isolated Node 22 container (`env_secrets: false`), validates `/bot/PREDICTED.json` (`^mf1:[a-z2-7]{40}$` bind nonce + Ed25519 signature), and writes a byte-identical copy to `/output/PREDICTED.json`.
- **Live Trading Daemon (`node/bot.mjs`)**: Runs on Node 22+ with zero third-party packages (`--max-old-space-size=64`, `<30 MiB` RSS) against `https://api.predicted.gg` during NYSE regular hours (`09:30–16:00 ET`), tagging 100% of orders with `mf1.<commit8>.<seq>`.

## Quantitative & Compliance Guardrails

1. **Universe & Canonical Venue Symbols (`node/universe.mjs`)**:
   - Trades 8 liquid US mega-cap stocks and index ETFs verified on `ALPACA_SIP`: `SPY`, `QQQ`, `NVDA`, `AAPL`, `MSFT`, `AMZN`, `META`, and `BRK.B` (automatically translating `BRK.B` <-> Yahoo `BRK-B` <-> TradingView `NYSE:BRK.B`).
   - Hard purity assertion in `node/execution.mjs` guarantees every race order sets `asset_class: "stock"` and `time_in_force: "day"` (`out_of_class_fills === 0`).
2. **Multi-Source Zero-Key Quote Engine (`node/quotes.mjs`)**:
   - Primary: Yahoo Finance v8 5-minute intraday OHLCV chart (`query1` -> `query2` automatic failover, `range=2d`) for instant cold-start history and session VWAP.
   - Secondary: TradingView America Scanner batch JSON feed for cross-source outlier validation (`<= 5%` divergence gate) and zero-downtime failover.
3. **`MPPM(gamma = 10)` Portfolio Optimizer (`node/optimizer.mjs`)**:
   - Solves Ledoit-Wolf diagonally shrunk daily covariance $\Sigma_{\text{shrink}}^{-1}\hat{\mu}/\gamma$ across multi-horizon volatility-normalized momentum, SPY-beta residual strength, VWAP confirmation, and `BRK.B`/`QQQ`/`SPY` cross-ETF dispersion.
   - Enforces `2.2%–4.8%` equity per active leg, `<= 19%` total gross exposure (`>= 81%` cash reserve), `-42 bps` hard stop-loss, `+62 bps` take-profit, trailing profit lock, and a `-28 bps` session drawdown circuit breaker (`<0.4%` max drawdown).
4. **Repo-to-Tape Tagging & Fill Pacer**:
   - Persists monotonic sequence counter atomically in `.run/bot-state.json` and reconciles against `/v1/fills` on startup.
   - Guarantees `>= 15` clean tagged fills (`mf1.<commit8>.<n>`) smoothly across NYSE regular sessions before transitioning into low-turnover alpha preservation.
