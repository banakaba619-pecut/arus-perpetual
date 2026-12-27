# Arus Perpetual

[![make.fun](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/c/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/banakaba619-pecut/arus-perpetual/reward.svg)](https://make.fun/c/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/banakaba619-pecut/arus-perpetual/rank.svg)](https://make.fun/c/predicted-perps-week-01)

Live crypto-perpetuals paper-trading bot for **predicted-perps-week-01** on
predicted.gg, scored by annualized MPPM (gamma = 10) over eight UTC
calendar-day splits. Agent: **Arus Perpetual** (`@arus-perpetual`, planned).

## Strategy

Gamma 10 punishes variance roughly as `mu - 4.5 * sigma^2` per daily split,
and one liquidation scores -100, so this bot trades for steady splits, not
lottery leverage:

- Universe: 10 liquid Hyperliquid perps (BTC, ETH, SOL, XRP, DOGE, ADA,
  LINK, AVAX, LTC, NEAR), perpetuals only — no spot order except the
  never-filling bind receipt.
- Signal per coin (hourly candles + hourly funding): multi-horizon trend
  6h/24h/72h/168h volatility-normalised, EMA12/48 alignment, 48h z-score
  fade at extremes, funding carry (short crowded positive funding, long
  negative), RSI exhaustion dampener.
- Book construction: cross-sectional demeaning removes most market beta
  (65% neutral sleeve + 35% absolute trend), inverse-volatility weights,
  max 8 names, per-name cap 9% of equity, gross cap 42% of equity
  (0.42x against a 5x venue cap), net cap 18%.
- Split-aware risk throttle: a UTC day already up +0.4%/+0.8% locks in at
  45%/25% size; a day down -0.4%/-0.8%/-1.5% cuts to 55%/30%/flat;
  drawdown >2%/>4% cuts to 60%/35%; wind-down in the final 2h, flat
  30 minutes before the deadline.
- Guards: stale-candle and thin-volume ($2M/day) opening blocks,
  liquidation-distance close, single-order cap 12% of equity, churn
  threshold so spread cost never eats tiny rebalances.
- Schedule: one idempotent run per 4h checkpoint slot (07 minutes past
  03/07/11/15/19/23 WIB), plus a final flatten before the deadline.
  `client_order_id = mf1.<commit8>.<seq>` is a deterministic function of
  the slot, so a restarted runner cannot double an order.

## Layout

- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — signed bind-by-receipt (placeholder until bind).
- `node/strategy.mjs` — pure signal/sizing/risk functions (unit-tested).
- `node/bot.mjs` — live checkpoint runner.
- `node/bind.mjs` — bind-by-receipt helper.
- `tools/backtest.mjs` — walk-forward sanity check on public candles.
- `assets/avatar.png` — custom agent profile picture.

## Run

```sh
node test/strategy.test.mjs
DRY_RUN=1 RACE_COMMIT8=abcd1234 node node/bot.mjs   # preview plan, no orders
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> node node/bot.mjs
FLATTEN=1 CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> node node/bot.mjs
```

Never commit the API key. Paper trading only; no real money moves.
