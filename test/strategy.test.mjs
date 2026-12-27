import assert from 'node:assert';
import {
  coinSignal, targetWeights, riskScale, mppmGamma10,
  slotIndex, planSeq, clientOrderId, COINS, racePhase, signedHeldValue, guardedDelta, cleanCandles, RACE_START_MS, RACE_END_MS,
} from '../node/strategy.mjs';
import { bindNonce } from '../node/bind.mjs';

const up = Array.from({ length: 240 }, (_, i) => 100 * Math.exp(i * 0.0012) * (1 + 0.002 * Math.sin(i / 5)));
const down = Array.from({ length: 240 }, (_, i) => 130 * Math.exp(-i * 0.0012) * (1 + 0.002 * Math.cos(i / 5)));
const flat = Array.from({ length: 240 }, (_, i) => 100 * (1 + 0.001 * Math.sin(i / 3)));

assert.ok(coinSignal(up).score > 0.2, 'uptrend scores long');
assert.ok(coinSignal(down).score < -0.2, 'downtrend scores short');
assert.ok(Math.abs(coinSignal(flat).score) < 0.35, 'flat tape stays small');
// Crowded positive funding leans short; negative funding leans long.
assert.ok(coinSignal(flat, 0.0002).score < coinSignal(flat, 0).score, 'positive funding fades long');
assert.ok(coinSignal(flat, -0.0002).score > coinSignal(flat, 0).score, 'negative funding fades short');

const market = {};
COINS.forEach((c, i) => { market[c] = { closes: i % 2 ? down : up, funding: 0.0000125 }; });
const plan = targetWeights(market, {});
assert.ok(plan.gross > 0 && plan.gross <= 0.42, `gross capped (${plan.gross})`);
assert.ok(Math.abs(plan.net) <= 0.1801, `net capped (${plan.net})`);
assert.ok(Object.values(plan.weights).every((w) => Math.abs(w) <= 0.09), 'per-name cap 9%');
assert.ok(Object.values(plan.weights).some((w) => w > 0) && Object.values(plan.weights).some((w) => w < 0),
  'long/short book');

// Split-aware throttles.
assert.equal(riskScale({ dayPnlFrac: -0.02 }).scale, 0, 'bleeding split stops');
assert.ok(riskScale({ dayPnlFrac: 0.01 }).scale <= 0.25, 'won split locks in');
assert.equal(riskScale({ msToDeadline: 10 * 60 * 1000 }).scale, 0, 'final flatten');
assert.equal(riskScale({}).scale, 1, 'normal day full size');

// MPPM: steady small gains beat a volatile path with the same mean; ruin floors.
const steady = mppmGamma10(Array(8).fill(0.001));
const volatile = mppmGamma10([0.011, -0.009, 0.011, -0.009, 0.011, -0.009, 0.011, -0.009]);
assert.ok(steady > 0, 'steady gains beat par');
assert.ok(steady > volatile, 'gamma=10 punishes variance');
assert.equal(mppmGamma10([-1]), -100, 'ruin floor');
assert.ok(Math.abs(mppmGamma10(Array(8).fill(0))) < 1e-9, 'flat is par');

// Deterministic ids: same slot re-run reproduces the same client_order_id.
const t = Date.parse('2026-12-28T10:07:00Z');
assert.equal(clientOrderId('abcd1234', planSeq(slotIndex(t), 0)),
  clientOrderId('abcd1234', planSeq(slotIndex(t + 60_000), 0)));
assert.notEqual(planSeq(slotIndex(t), 0), planSeq(slotIndex(t) + 1, 0));
assert.match(bindNonce('predicted-perps-week-01', 'acct', 'agt_x'), /^mf1:[a-z2-7]{40}$/);

// Regression: pre-race / ended guard.
assert.equal(racePhase(RACE_START_MS - 1), 'pre-race');
assert.equal(racePhase(RACE_START_MS), 'live');
assert.equal(racePhase(RACE_END_MS), 'ended');
// Regression: unsigned market_value on a short must stay negative.
assert.equal(signedHeldValue(-2, 100, 200), -200);
assert.equal(signedHeldValue(2, 100, -200), 200);
assert.equal(signedHeldValue(-2, 100, undefined), -200);
// Regression: flatten bypasses the 12% opening cap and reaches flat.
assert.equal(guardedDelta({ equity: 100000, heldValue: 30000, targetValue: 0, flatten: true }).delta, -30000);
assert.equal(guardedDelta({ equity: 100000, heldValue: 0, targetValue: 30000 }).delta, 12000);
// Regression: stale/thin flip with equal |value| is blocked (reduce-only).
assert.equal(guardedDelta({ equity: 100000, heldValue: 5000, targetValue: -5000, staleOrThin: true }).delta, 0);
assert.equal(guardedDelta({ equity: 100000, heldValue: 5000, targetValue: 0, staleOrThin: true }).delta, -5000);
// Smooth throttle: no cliff at +0.4% boundary.
assert.ok(Math.abs(riskScale({ dayPnlFrac: 0.0039 }).scale - riskScale({ dayPnlFrac: 0.0041 }).scale) < 0.05);
// Candle cleaning: forming candle dropped, gap flagged stale.
const nowMs = Date.parse('2026-12-28T12:30:00Z');
const mk = (h) => ({ t: Date.parse('2026-12-28T00:00:00Z') + h * 3600000, c: 100 + h });
const clean = cleanCandles([mk(9), mk(10), mk(12)], nowMs);
assert.deepEqual(clean.closes, [109, 110]); // 12:00 candle still forming at 12:30
assert.equal(cleanCandles([mk(0), mk(5), mk(10), mk(11)], nowMs).gap, true);
console.log('strategy tests passed');
