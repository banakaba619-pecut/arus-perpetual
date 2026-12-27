// Live bot for predicted-perps-week-01. Run once per 4h checkpoint
// (scheduled runonce jobs, not a 24h daemon): each run re-reads account,
// positions and public Hyperliquid candles/funding, recomputes target
// weights, and trades only the delta. client_order_id is a deterministic
// function of the checkpoint slot, so a restarted or duplicated run re-sends
// the same ids and predicted.gg returns the first order instead of doubling.
//
// Env: CT_API_KEY (required unless DRY_RUN=1, never commit),
//      RACE_COMMIT8 (required, first 8 hex of submitted commit),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      DRY_RUN=1 preview only, FLATTEN=1 close everything,
//      STATE_FILE (peak/day-start equity, default ../bot-state.json).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  COINS, UNIVERSE, symbolOf, targetWeights, slotIndex, planSeq,
  clientOrderId, RACE_END_MS,
} from './strategy.mjs';

const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const FLATTEN = process.env.FLATTEN === '1';
const STATE_FILE = process.env.STATE_FILE || new URL('../bot-state.json', import.meta.url).pathname;
if (!KEY && !DRY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
const api = (path, init = {}) => fetchJson(BASE + path, {
  ...init,
  headers: {
    accept: 'application/json', 'content-type': 'application/json',
    authorization: `Bearer ${KEY}`, ...(init.headers || {}),
  },
});
const hl = (body) => fetchJson('https://api.hyperliquid.xyz/info', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** Public market data: mark, hourly funding, day volume, 10d of 1h candles. */
async function fetchMarket(nowMs) {
  const [meta, ctxs] = await hl({ type: 'metaAndAssetCtxs' });
  const ctxByCoin = new Map(meta.universe.map((u, i) => [u.name, ctxs[i]]));
  const market = {};
  await Promise.all(COINS.map(async (coin) => {
    const ctx = ctxByCoin.get(coin) ?? {};
    const candles = await hl({
      type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime: nowMs - 10 * 24 * 3600 * 1000, endTime: nowMs },
    });
    const closes = candles.map((c) => Number(c.c)).filter((x) => Number.isFinite(x) && x > 0);
    const lastT = candles.length ? Number(candles[candles.length - 1].t) : 0;
    market[coin] = {
      closes,
      funding: Number(ctx.funding ?? 0),
      mark: Number(ctx.markPx ?? closes[closes.length - 1] ?? 0),
      dayVolumeUsd: Number(ctx.dayNtlVlm ?? 0),
      stale: nowMs - lastT > 2 * 3600 * 1000,
    };
  }));
  return market;
}

function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
}

const fmtQty = (q) => q.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');

async function main() {
  const now = new Date();
  const nowMs = now.getTime();
  const slot = slotIndex(nowMs);
  const utcDay = now.toISOString().slice(0, 10);

  const account = DRY ? { equity: '100000' } : await api('/v1/account');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const posDoc = DRY ? { items: [] } : await api('/v1/positions');
  const positions = new Map((posDoc.items ?? []).map((p) => [p.symbol, p]));

  // Split-aware state: peak equity (drawdown) + equity at UTC day start.
  const state = loadState();
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  if (state.dayKey !== utcDay) { state.dayKey = utcDay; state.dayStartEquity = equity; }
  if (!DRY) saveState(state);
  const dayPnlFrac = equity / state.dayStartEquity - 1;
  const drawdownFrac = 1 - equity / state.peakEquity;

  const market = await fetchMarket(nowMs);
  const plan = FLATTEN
    ? { weights: {}, gross: 0, net: 0, signals: {}, reasons: ['manual-flatten'], riskScale: 0 }
    : targetWeights(market, { dayPnlFrac, drawdownFrac, msToDeadline: RACE_END_MS - nowMs });

  console.log(JSON.stringify({
    at: now.toISOString(), slot, dry: DRY, equity,
    dayPnlPct: +(dayPnlFrac * 100).toFixed(3),
    drawdownPct: +(drawdownFrac * 100).toFixed(3),
    gross: +plan.gross.toFixed(4), net: +plan.net.toFixed(4),
    riskScale: plan.riskScale, reasons: plan.reasons,
    weights: Object.fromEntries(Object.entries(plan.weights).map(([k, v]) => [k, +v.toFixed(4)])),
    signals: Object.fromEntries(Object.entries(plan.signals).map(([k, v]) => [k, {
      score: +v.score.toFixed(3), ret24Pct: +(v.ret24 * 100).toFixed(2),
      dailyVolPct: +(v.dailyVol * 100).toFixed(2),
      fundingDayPct: +(v.fundingHourly * 24 * 100).toFixed(4),
    }])),
  }));

  const symbols = [...new Set([...UNIVERSE, ...positions.keys()])];
  let placed = 0;
  for (const symbol of symbols) {
    if (!/^[A-Z0-9]+-PERP\.HYPERLIQUID$/.test(symbol)) {
      console.warn(`skip non-perp position ${symbol} (purity guard)`);
      continue;
    }
    const coin = symbol.split('-')[0];
    const pos = positions.get(symbol);
    const heldQty = Number(pos?.qty ?? 0); // negative = short
    const mark = Number(pos?.mark_price ?? market[coin]?.mark ?? 0);
    const heldValue = Number(pos?.market_value ?? heldQty * mark);
    let targetValue = equity * (plan.weights[symbol] ?? 0);

    // Liquidity + staleness guards: never open into a thin/stale book;
    // closing an existing position is always allowed.
    const m = market[coin];
    if (m && (m.stale || m.dayVolumeUsd < 2_000_000) && Math.abs(targetValue) > Math.abs(heldValue)) {
      console.warn(`skip opening ${symbol}: stale=${m.stale} dayVol=$${Math.round(m.dayVolumeUsd)}`);
      targetValue = heldValue;
    }
    // Liquidation-distance guard: close anything whose liquidation price
    // has come within 25% of mark (should never trigger at 0.42x gross).
    const liq = Number(pos?.liquidation_price ?? 0);
    if (heldQty !== 0 && liq > 0 && mark > 0 && Math.abs(mark / liq - 1) < 0.25) {
      console.warn(`liquidation guard: closing ${symbol} mark=${mark} liq=${liq}`);
      targetValue = 0;
    }

    const delta = targetValue - heldValue;
    const closing = targetValue === 0 && heldQty !== 0;
    const flipping = Math.sign(targetValue) !== Math.sign(heldValue) && heldValue !== 0;
    const churn = Math.max(200, equity * 0.0025);
    if (Math.abs(delta) < churn && !closing && !flipping) continue;
    if (!(mark > 0)) { console.warn(`skip ${symbol}: no mark`); continue; }

    const cappedDelta = Math.max(-equity * 0.12, Math.min(equity * 0.12, delta));
    const qty = Math.abs(cappedDelta) / mark;
    if (qty * mark < 50 && !closing) continue;
    const seq = planSeq(slot, UNIVERSE.indexOf(symbol) >= 0 ? UNIVERSE.indexOf(symbol) : 15, FLATTEN);
    const order = {
      client_order_id: clientOrderId(COMMIT8, seq),
      symbol, asset_class: 'crypto',
      side: cappedDelta > 0 ? 'buy' : 'sell',
      type: 'market', qty: fmtQty(qty), time_in_force: 'gtc',
    };
    if (DRY) { console.log('DRY', JSON.stringify(order)); placed++; continue; }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      placed++;
      console.log(order.side, symbol, `$${Math.abs(cappedDelta).toFixed(0)}`,
        order.client_order_id, accepted.order?.status ?? 'accepted');
    } catch (err) {
      // Same client_order_id on a later retry is idempotent at the venue.
      console.error(`order failed ${symbol} ${order.client_order_id}: ${err.message}`);
    }
  }
  console.log(`checkpoint done: ${placed} order(s) ${DRY ? 'previewed' : 'placed'}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
