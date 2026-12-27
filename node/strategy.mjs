// Arus Perpetual — split-aware, market-neutral-tilted crypto perps strategy
// for predicted-perps-week-01, scored by annualized MPPM(gamma=10) over eight
// UTC calendar-day splits (365 periods/year).
//
// Why this shape: gamma=10 punishes variance roughly as mu - 4.5*sigma^2 per
// split, and one liquidation scores -100. So the bot never chases lottery
// leverage (gross notional is capped at 42% of equity, i.e. 0.42x, against a
// 5x venue cap), diversifies long/short across liquid perps, tilts
// market-neutral to cut beta variance, harvests extreme funding, and
// de-risks inside a UTC day once that day's split is already won or bleeding.

// Venue list verified live 27 Dec 2026: only these 7 perps exist on
// predicted.gg (DOGE/ADA/LINK/AVAX/LTC are unknown_symbol there).
export const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'NEAR', 'HYPE', 'ZEC'];
export const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;
export const UNIVERSE = COINS.map(symbolOf);

export const RACE_START_MS = Date.parse('2026-12-26T23:48:00Z');
export const RACE_END_MS = Date.parse('2027-01-02T23:48:00Z');
export const CHECKPOINT_MS = 4 * 60 * 60 * 1000; // one run per 4h slot

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

export function logReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) out.push(Math.log(closes[i] / closes[i - 1]));
  }
  return out;
}

/** Hourly realised volatility over the last `lookback` hours (floored). */
export function hourlyVol(closes, lookback = 72) {
  const rets = logReturns(closes.slice(-lookback - 1));
  if (rets.length < 12) return 0.01;
  const m = mean(rets);
  const variance = rets.reduce((s, x) => s + (x - m) ** 2, 0) / (rets.length - 1);
  return clamp(Math.sqrt(variance), 0.0015, 0.08);
}

export function pctChange(closes, lookback) {
  if (closes.length <= lookback) return 0;
  const a = closes[closes.length - 1 - lookback];
  const b = closes[closes.length - 1];
  return a > 0 ? b / a - 1 : 0;
}

export function ema(closes, period) {
  if (!closes.length) return 0;
  const k = 2 / (period + 1);
  let v = closes[0];
  for (let i = 1; i < closes.length; i++) v = closes[i] * k + v * (1 - k);
  return v;
}

export function rsi(closes, period = 14) {
  const rets = logReturns(closes.slice(-period - 1));
  if (rets.length < period) return 50;
  let gain = 0, loss = 0;
  for (const r of rets) (r > 0 ? (gain += r) : (loss -= r));
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

/**
 * Per-coin signal from hourly closes + hourly funding rate.
 * Components (all volatility-normalised so coins are comparable):
 *  - multi-horizon trend 6h/24h/72h/168h (the alpha core)
 *  - EMA12/EMA48 alignment (trend confirmation)
 *  - 48h z-score mean-reversion dampener (only fades extremes)
 *  - funding carry: short crowded positive funding, long negative funding
 *  - RSI exhaustion dampener at extremes
 */
export function coinSignal(closes, fundingHourly = 0) {
  const volH = hourlyVol(closes);
  const dailyVol = volH * Math.sqrt(24);
  const trend =
    0.22 * (pctChange(closes, 6) / (volH * Math.sqrt(6))) +
    0.34 * (pctChange(closes, 24) / (volH * Math.sqrt(24))) +
    0.28 * (pctChange(closes, 72) / (volH * Math.sqrt(72))) +
    0.16 * (pctChange(closes, 168) / (volH * Math.sqrt(168)));
  const price = closes[closes.length - 1] ?? 0;
  const emaGap = price > 0 ? (ema(closes, 12) - ema(closes, 48)) / price : 0;
  const emaScore = clamp(emaGap / (volH * Math.sqrt(24)), -1.5, 1.5);

  const window = closes.slice(-48);
  const m = mean(window);
  const sd = Math.sqrt(mean(window.map((x) => (x - m) ** 2))) || price * 0.01;
  const z = price > 0 ? (price - m) / sd : 0;
  const fade = Math.abs(z) > 1.6 ? -0.35 * Math.tanh((Math.abs(z) - 1.6) / 1.2) * Math.sign(z) : 0;

  // Funding accrues hourly; 0.01%/h is 0.24%/day — worth leaning against.
  const carry = 0.28 * Math.tanh((-fundingHourly * 24) / 0.0024); // capped: carry must not dominate trend

  const r = rsi(closes);
  const exhaustion = r > 78 ? -0.25 : r < 22 ? 0.25 : 0;

  const raw = 0.62 * Math.tanh(trend / 1.6) + 0.16 * Math.tanh(emaScore) + fade + carry + exhaustion;
  return {
    score: clamp(raw, -1.25, 1.25),
    trend, dailyVol, volH, fundingHourly, z, rsi: r, price,
    ret24: pctChange(closes, 24), ret72: pctChange(closes, 72),
  };
}

/**
 * Risk throttle from the state of the current UTC split and the race.
 * Lock in a won split, stop a bleeding split, respect drawdown, and wind
 * down into the deadline so the last partial split is not left to chance.
 */
export function riskScale({ dayPnlFrac = 0, drawdownFrac = 0, msToDeadline = Infinity } = {}) {
  let scale = 1;
  const reasons = [];
  // Smooth (piecewise-linear) throttle: stepped cliffs caused churn at edges.
  const pts = [[-0.015,0],[-0.008,0.3],[-0.004,0.55],[0,1],[0.004,0.45],[0.008,0.25],[0.02,0.15]];
  const x = Number.isFinite(dayPnlFrac) ? dayPnlFrac : 0;
  let dayScale = x <= pts[0][0] ? 0 : pts[pts.length-1][1];
  for (let i=1;i<pts.length;i++) if (x<=pts[i][0]) {
    const [x0,y0]=pts[i-1],[x1,y1]=pts[i];
    dayScale = y0 + (y1-y0)*((x-x0)/(x1-x0)); break;
  }
  if (dayScale < 1) reasons.push(`day-throttle-${dayScale.toFixed(2)}`);
  scale *= dayScale;
  if (drawdownFrac >= 0.04) { scale *= 0.35; reasons.push('drawdown>4%'); }
  else if (drawdownFrac >= 0.02) { scale *= 0.6; reasons.push('drawdown>2%'); }
  if (msToDeadline <= 30 * 60 * 1000) { scale = 0; reasons.push('final-flatten'); }
  else if (msToDeadline <= 2 * 60 * 60 * 1000) {
    scale *= clamp(msToDeadline / (2 * 60 * 60 * 1000), 0.15, 1);
    reasons.push('deadline-winddown');
  }
  return { scale: clamp(scale, 0, 1), reasons };
}

/**
 * Target signed weights (fraction of equity) from {coin: {closes, funding}}.
 * Cross-sectional demeaning removes most market beta; a 35% absolute-trend
 * sleeve keeps some direction when the whole market trends. Gross and net
 * are hard-capped; per-name cap 9% of equity.
 */
export function targetWeights(market, risk = {}) {
  const signals = {};
  for (const coin of COINS) {
    const d = market[coin];
    if (d?.closes?.length >= 60) signals[coin] = coinSignal(d.closes, d.funding ?? 0);
  }
  const coins = Object.keys(signals);
  if (!coins.length) return { weights: {}, gross: 0, net: 0, signals, riskScale: 0, reasons: ['no-data'] };

  const meanScore = mean(coins.map((c) => signals[c].score));
  const btcVol = signals.BTC?.dailyVol ?? 0.025;
  const conviction = mean(coins.map((c) => Math.abs(signals[c].score)));

  // Volatility regime: calm tape may carry a little more, wild tape much less.
  const volRegime = clamp(0.028 / Math.max(btcVol, 0.008), 0.5, 1.12);
  const { scale: rScale, reasons } = riskScale(risk);
  let grossTarget = 0.34 * clamp(0.55 + conviction, 0.6, 1.18) * volRegime * rScale;
  grossTarget = clamp(grossTarget, 0, 0.42);

  const ranked = coins
    .map((coin) => {
      const s = signals[coin];
      const final = 0.65 * (s.score - meanScore) + 0.35 * s.score;
      return { coin, final, ...s };
    })
    .filter((x) => Math.abs(x.final) >= 0.16)
    .sort((a, b) => Math.abs(b.final) - Math.abs(a.final))
    .slice(0, 8);

  const weights = {};
  if (ranked.length && grossTarget > 0) {
    const strength = ranked.map((x) => Math.abs(x.final) / Math.max(x.dailyVol, 0.01));
    const total = strength.reduce((s, x) => s + x, 0);
    ranked.forEach((x, i) => {
      weights[symbolOf(x.coin)] = clamp(
        Math.sign(x.final) * grossTarget * (strength[i] / total), -0.09, 0.09);
    });
    // Net (beta) cap: scale down the dominant side if net exceeds 18%.
    let net = Object.values(weights).reduce((s, x) => s + x, 0);
    if (Math.abs(net) > 0.18) {
      const excess = Math.abs(net) - 0.18;
      const side = Math.sign(net);
      const sideGross = Object.values(weights)
        .filter((w) => Math.sign(w) === side).reduce((s, x) => s + Math.abs(x), 0);
      if (sideGross > 0) {
        for (const k of Object.keys(weights)) {
          if (Math.sign(weights[k]) === side) weights[k] *= 1 - excess / sideGross;
        }
      }
      net = Object.values(weights).reduce((s, x) => s + x, 0);
    }
  }
  const gross = Object.values(weights).reduce((s, x) => s + Math.abs(x), 0);
  const net = Object.values(weights).reduce((s, x) => s + x, 0);
  return { weights, gross, net, signals, ranked, grossTarget, riskScale: rScale, reasons };
}

/** Annualized MPPM(gamma=10) over daily split returns, 365 periods/year. */
export function mppmGamma10(dailyReturns) {
  if (!dailyReturns.length) return 0;
  if (dailyReturns.some((r) => 1 + r <= 0)) return -100;
  const avg = mean(dailyReturns.map((r) => (1 + r) ** -9));
  return Math.max(-100, (365 / -9) * Math.log(avg));
}

/** Deterministic, restart-safe order sequence for a 4h checkpoint slot. */
export function slotIndex(nowMs) {
  return Math.max(0, Math.floor((nowMs - RACE_START_MS) / CHECKPOINT_MS));
}
export function planSeq(slot, symbolIndex, flatten = false) {
  return (flatten ? 9000 : 0) + slot * 20 + symbolIndex + 1;
}
export function clientOrderId(commit8, seq) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('commit8 must be 8 lowercase hex chars');
  return `mf1.${commit8}.${seq}`;
}

export function racePhase(nowMs) {
  if (!Number.isFinite(nowMs)) return 'invalid';
  if (nowMs < RACE_START_MS) return 'pre-race';
  if (nowMs >= RACE_END_MS) return 'ended';
  return 'live';
}
/** Signed held value: qty sign is authoritative; market_value may be unsigned. */
export function signedHeldValue(qty, mark, marketValue) {
  const q = Number(qty), m = Number(mark), mv = Number(marketValue);
  if (!Number.isFinite(q) || q === 0) return 0;
  if (Number.isFinite(mv) && mv !== 0) return Math.sign(q) * Math.abs(mv);
  return Number.isFinite(m) ? q * m : 0;
}
/**
 * Order delta with guards. Closing/flatten bypasses the 12% opening cap so
 * flatten can actually reach flat. Stale/thin books may only reduce exposure:
 * a flip (sign change) or any increase in |target| is blocked, not just
 * same-sign increases.
 */
export function guardedDelta({ equity, heldValue, targetValue, staleOrThin = false, flatten = false }) {
  if (![equity, heldValue, targetValue].every(Number.isFinite) || equity <= 0)
    return { delta: 0, targetValue: heldValue, blocked: 'invalid-input' };
  let target = flatten ? 0 : targetValue;
  let blocked = null;
  if (staleOrThin && !flatten) {
    const flips = heldValue !== 0 && target !== 0 && Math.sign(target) !== Math.sign(heldValue);
    if (flips || Math.abs(target) > Math.abs(heldValue)) { target = heldValue; blocked = 'stale-thin-reduce-only'; }
  }
  const raw = target - heldValue;
  const closingOnly = target === 0 || Math.abs(target) < Math.abs(heldValue) && Math.sign(target) === Math.sign(heldValue);
  const cap = closingOnly || flatten ? Infinity : equity * 0.12;
  return { delta: clamp(raw, -cap, cap), targetValue: target, blocked, capped: Math.abs(raw) > cap };
}
/** Validate hourly candles: finite, strictly increasing, no gap >2h in tail. */
export function cleanCandles(candles, nowMs) {
  const rows = (candles ?? []).map((c) => ({ t: Number(c.t), c: Number(c.c) }))
    .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.c) && x.c > 0)
    .sort((a, b) => a.t - b.t)
    .filter((x, i, a) => i === 0 || x.t > a[i - 1].t);
  // Drop the still-forming current hour candle.
  const done = rows.filter((x) => x.t + 3600_000 <= nowMs);
  let gap = false;
  for (let i = Math.max(1, done.length - 72); i < done.length; i++)
    if (done[i].t - done[i - 1].t > 2 * 3600_000) gap = true;
  const lastT = done.length ? done[done.length - 1].t : 0;
  return { closes: done.map((x) => x.c), lastT, gap, stale: !lastT || nowMs - (lastT + 3600_000) > 2 * 3600_000 };
}
