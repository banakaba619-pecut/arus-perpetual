// Honest walk-forward sanity check on public Hyperliquid 1h candles:
// rebalance every 4h to targetWeights(), charge FEE_BP per traded notional,
// split equity by UTC day and score MPPM(gamma=10). Funding is not in the
// candle feed, so it is modelled as a flat drag sensitivity (FUNDING_BP_DAY
// on gross). Past tape does not predict the race; this only checks that the
// sizing/throttle machinery behaves and what variance it produces.
import { COINS, symbolOf, targetWeights, mppmGamma10 } from '../node/strategy.mjs';

const DAYS = Number(process.env.DAYS || 35);
const FEE_BP = Number(process.env.FEE_BP || 5);
const FUNDING_BP_DAY = Number(process.env.FUNDING_BP_DAY || 1);

async function hl(body) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`hyperliquid HTTP ${res.status}`);
  return res.json();
}

const now = Date.now();
const series = {};
for (const coin of COINS) {
  const candles = await hl({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: now - DAYS * 24 * 3600 * 1000, endTime: now },
  });
  series[coin] = candles.map((c) => ({ t: Number(c.t), c: Number(c.c) }))
    .filter((x) => x.c > 0).sort((a, b) => a.t - b.t);
}
// Align on the intersection of timestamps: per-coin index alignment breaks
// when a coin misses an hour (gap), silently mixing different times.
const common = series.BTC.map((x) => x.t).filter((t) =>
  COINS.every((c) => series[c].some((x) => x.t === t)));
for (const coin of COINS) {
  const byT = new Map(series[coin].map((x) => [x.t, x.c]));
  series[coin] = common.map((t) => ({ t, c: byT.get(t) }));
}
const n = common.length;
const startIdx = 240; // need 10d of history for the 168h trend
let equity = 100_000, peak = equity, weights = {};
const dayEquity = new Map();
let trades = 0, turnover = 0;
for (let i = startIdx; i < n; i += 4) {
  const market = {};
  for (const coin of COINS) {
    market[coin] = { closes: series[coin].slice(i - 240, i).map((x) => x.c), funding: 0 }; // closes strictly before decision time: no lookahead
  }
  const t = series.BTC[i].t;
  const dayKey = new Date(t).toISOString().slice(0, 10);
  const dayStart = dayEquity.get(dayKey) ?? equity;
  const plan = targetWeights(market, {
    dayPnlFrac: equity / dayStart - 1,
    drawdownFrac: 1 - equity / peak,
    msToDeadline: Infinity,
  });
  const next = plan.weights;
  let traded = 0;
  for (const sym of new Set([...Object.keys(weights), ...Object.keys(next)])) {
    traded += Math.abs((next[sym] ?? 0) - (weights[sym] ?? 0));
  }
  equity *= 1 - traded * (FEE_BP / 10_000);
  turnover += traded; trades += Object.keys(next).length;
  weights = next;
  // Hold 4h: PnL from each coin's move, minus funding drag on gross.
  let pnl = 0;
  for (const coin of COINS) {
    const w = weights[symbolOf(coin)] ?? 0;
    const a = series[coin][i].c, b = series[coin][Math.min(i + 4, n - 1)].c;
    pnl += w * (b / a - 1);
  }
  pnl -= plan.gross * (FUNDING_BP_DAY / 10_000) * (4 / 24);
  equity *= 1 + pnl;
  peak = Math.max(peak, equity);
  if (!dayEquity.has(dayKey)) dayEquity.set(dayKey, equity);
  dayEquity.set(`${dayKey}:close`, equity);
}
const days = [...dayEquity.keys()].filter((k) => !k.includes(':')).sort();
const daily = [];
for (let i = 1; i < days.length; i++) {
  daily.push(dayEquity.get(`${days[i]}:close`) / dayEquity.get(`${days[i - 1]}:close`) - 1);
}
const mean = daily.reduce((s, x) => s + x, 0) / daily.length;
const sd = Math.sqrt(daily.reduce((s, x) => s + (x - mean) ** 2, 0) / (daily.length - 1));
console.log(JSON.stringify({
  days: daily.length, finalEquity: Math.round(equity),
  totalReturnPct: +((equity / 100_000 - 1) * 100).toFixed(2),
  dailyMeanPct: +(mean * 100).toFixed(3), dailySdPct: +(sd * 100).toFixed(3),
  worstDayPct: +(Math.min(...daily) * 100).toFixed(2),
  mppmGamma10: +mppmGamma10(daily).toFixed(3),
  positiveDays: daily.filter((r) => r > 0).length,
  avgTurnoverPerCheckpoint: +(turnover / Math.max(1, trades / 6)).toFixed(3),
  feeBp: FEE_BP, fundingBpDay: FUNDING_BP_DAY,
}, null, 2));
