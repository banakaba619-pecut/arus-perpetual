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
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  COINS, UNIVERSE, symbolOf, targetWeights, slotIndex, planSeq,
  clientOrderId, RACE_END_MS, racePhase, signedHeldValue, guardedDelta, cleanCandles,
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

/** OKX fallback: Hyperliquid API unreachable from this VM (timeout).
 *  Same shape: 1h closes, hourly funding (8h rate / 8), mark, day volume. */
async function fetchMarketOkx(nowMs) {
  const market = {};
  await Promise.all(COINS.map(async (coin) => {
    const inst = `${coin}-USDT-SWAP`;
    const [cand, fund, tick] = await Promise.all([
      fetchJson(`https://www.okx.com/api/v5/market/candles?instId=${inst}&bar=1H&limit=300`),
      fetchJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${inst}`).catch(() => null),
      fetchJson(`https://www.okx.com/api/v5/market/ticker?instId=${inst}`).catch(() => null),
    ]);
    const rows = (cand.data ?? []).map((r) => ({ t: Number(r[0]), c: Number(r[4]) }));
    const clean = cleanCandles(rows, nowMs);
    const last = Number(tick?.data?.[0]?.last ?? clean.closes[clean.closes.length - 1] ?? 0);
    market[coin] = {
      closes: clean.closes,
      funding: Number(fund?.data?.[0]?.fundingRate ?? 0) / 8,
      mark: last,
      dayVolumeUsd: Number(tick?.data?.[0]?.volCcy24h ?? 0) * last,
      stale: clean.stale || clean.gap,
    };
  }));
  return market;
}

/** Public market data: mark, hourly funding, day volume, 10d of 1h candles. */
async function fetchMarket(nowMs) {
  try {
    return await fetchMarketHl(nowMs);
  } catch (e) {
    console.log(`hyperliquid unavailable (${e.message}); falling back to OKX`);
    return fetchMarketOkx(nowMs);
  }
}
async function fetchMarketHl(nowMs) {
  const [meta, ctxs] = await hl({ type: 'metaAndAssetCtxs' });
  const ctxByCoin = new Map(meta.universe.map((u, i) => [u.name, ctxs[i]]));
  const market = {};
  await Promise.all(COINS.map(async (coin) => {
    const ctx = ctxByCoin.get(coin) ?? {};
    const candles = await hl({
      type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime: nowMs - 10 * 24 * 3600 * 1000, endTime: nowMs },
    });
    const clean = cleanCandles(candles, nowMs);
    market[coin] = {
      closes: clean.closes,
      funding: Number(ctx.funding ?? 0),
      mark: Number(ctx.markPx ?? clean.closes[clean.closes.length - 1] ?? 0),
      dayVolumeUsd: Number(ctx.dayNtlVlm ?? 0),
      stale: clean.stale || clean.gap,
    };
  }));
  return market;
}

function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, STATE_FILE); // atomic: a crash never leaves torn JSON
}

const fmtQty = (q) => q.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');

async function main() {
  // Exclusive lock: overlapping checkpoint runs must not double-trade.
  let lockFd;
  if (!DRY) {
    try { lockFd = openSync(`${STATE_FILE}.lock`, 'wx'); }
    catch { console.error('another checkpoint holds the lock; exiting'); process.exit(2); }
    process.on('exit', () => { try { closeSync(lockFd); unlinkSync(`${STATE_FILE}.lock`); } catch {} });
  }
  const now = new Date();
  const nowMs = now.getTime();
  const slot = slotIndex(nowMs);
  const phase = racePhase(nowMs);
  if (phase === 'pre-race' && !FLATTEN) {
    console.log('pre-race guard: race not started, no orders'); return;
  }
  if (phase === 'ended' && !FLATTEN) {
    console.log('race ended: only flatten runs may trade'); return;
  }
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
  let placed = 0, failures = 0;
  for (const symbol of symbols) {
    if (!/^[A-Z0-9]+-PERP\.HYPERLIQUID$/.test(symbol)) {
      console.warn(`skip non-perp position ${symbol} (purity guard)`);
      continue;
    }
    const coin = symbol.split('-')[0];
    const pos = positions.get(symbol);
    const heldQty = Number(pos?.qty ?? 0); // negative = short
    const mark = Number(pos?.mark_price ?? market[coin]?.mark ?? 0);
    const heldValue = signedHeldValue(heldQty, mark, pos?.market_value);
    let targetValue = equity * (plan.weights[symbol] ?? 0);

    // Liquidity + staleness guards: never open into a thin/stale book;
    // closing an existing position is always allowed.
    const m = market[coin];
    const staleOrThin = !m || m.stale || m.dayVolumeUsd < 2_000_000;
    // Liquidation-distance guard: close anything whose liquidation price
    // has come within 25% of mark (should never trigger at 0.42x gross).
    const liq = Number(pos?.liquidation_price ?? 0);
    if (heldQty !== 0 && liq > 0 && mark > 0 && Math.abs(mark / liq - 1) < 0.25) {
      console.warn(`liquidation guard: closing ${symbol} mark=${mark} liq=${liq}`);
      targetValue = 0;
    }

    const guarded = guardedDelta({ equity, heldValue, targetValue, staleOrThin, flatten: FLATTEN });
    if (guarded.blocked) console.warn(`guard ${symbol}: ${guarded.blocked}`);
    targetValue = guarded.targetValue;
    const delta = guarded.delta;
    const closing = targetValue === 0 && heldQty !== 0;
    const flipping = Math.sign(targetValue) !== Math.sign(heldValue) && heldValue !== 0;
    const churn = Math.max(200, equity * 0.0025);
    if (Math.abs(delta) < churn && !closing && !flipping) continue;
    if (!(mark > 0)) { console.warn(`skip ${symbol}: no mark`); continue; }

    const cappedDelta = delta; // opening cap already applied in guardedDelta; closes bypass it
    // Venue qty increments (verified live 27 Dec 2026); round down to step,
    // closes send the exact held qty so no residue remains.
    const INC = { BTC: 0.00001, ETH: 0.0001, HYPE: 0.01, NEAR: 0.1, SOL: 0.01, XRP: 1, ZEC: 0.01 };
    const inc = INC[coin] ?? 0.0001;
    let qty = closing ? Math.abs(heldQty) : Math.floor((Math.abs(cappedDelta) / mark) / inc) * inc;
    qty = Number(qty.toFixed(8));
    if (qty < inc && !closing) continue;
    if (qty * mark < 50 && !closing) continue;
    const seq = planSeq(slot, UNIVERSE.indexOf(symbol) >= 0 ? UNIVERSE.indexOf(symbol) : 15, FLATTEN);
    const order = {
      client_order_id: clientOrderId(COMMIT8, seq),
      symbol, asset_class: 'crypto',
      side: cappedDelta > 0 ? 'buy' : 'sell',
      type: 'market', qty: fmtQty(qty), time_in_force: 'gtc',
    };
    if (DRY) { console.log('DRY', JSON.stringify(order)); placed++; continue; }
    // Intent journal (atomic state) before sending: crash-safe audit trail;
    // deterministic client_order_id makes a re-send idempotent at the venue.
    state.intents = { ...(state.intents ?? {}), [order.client_order_id]: { symbol, side: order.side, qty: order.qty, at: now.toISOString() } };
    saveState(state);
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      placed++;
      console.log(order.side, symbol, `$${Math.abs(cappedDelta).toFixed(0)}`,
        order.client_order_id, accepted.order?.status ?? 'accepted');
    } catch (err) {
      // Same client_order_id on a later retry is idempotent at the venue.
      failures++;
      console.error(`order failed ${symbol} ${order.client_order_id}: ${err.message}`);
    }
  }
  console.log(`checkpoint done: ${placed} order(s) ${DRY ? 'previewed' : 'placed'}, ${failures} failure(s)`);
  if (failures) process.exitCode = 1; // scheduler must see order failures
}

main().catch((err) => { console.error(err.message); process.exit(1); });
