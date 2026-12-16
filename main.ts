// Polar Night SOL Hourly Sprint — paper-trading bot for make.fun's bars-replay/v1 template.
//
// Strategy: "washout snapback with a bull-trend override", designed for the unseen 3-day
// final window rather than fitted to the dev window.
//
// Why snapback: on hourly Solana bars the cross-section is dominated by short-horizon
// reversal — assets that lagged SOL hard over the last day tend to bounce, while chasing
// 24h winners pays the fee + slippage + pool-impact toll (10 + 5 bps plus impact) for
// negative follow-through. So in normal/washed-out regimes the bot buys the biggest
// laggards versus SOL, but only once they stop falling (3h return above -0.2%: a green
// reclaim, not a falling knife), with a small 12h-momentum tilt so it prefers laggards
// that are already turning. Gross exposure is contrarian: fuller after a market washout
// (median 24h return deeply negative), lighter after a pump.
//
// Bull override: if the whole board is trending up hard (median 12h return > +1.5% or
// median 24h > +4%), reversal logic would sit under-invested while buy-and-hold runs
// away, so the bot flips to cross-sectional momentum, top 4, fully invested.
//
// Risk controls, all deterministic (no clock, no randomness):
//   - at most 3 names (4 in bull mode), each capped by caps.max_weight_bps (25%);
//   - inverse-volatility sizing inside the book, so memes do not dominate by beta;
//   - a 3% trailing stop per position, checked every bar, with a 6-bar re-entry
//     cooldown for a stopped name outside bull mode;
//   - slow rotation: re-evaluate every 15 bars while invested, every 2 while flat
//     (fast to get in, slow to churn — each round trip costs ~0.3-0.5% all-in);
//   - sticky bonus for held names so near-ties do not trigger pointless rotation;
//   - sells settle before buys are sent (a sell's proceeds never fund a same-reply buy),
//     and orders carry a slippage cap so a gap open far from the decision close is refused;
//   - a minimum-trades guard so the guardrail (>= 8 trades) is met even in a dead tape.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_CHECK_BAR = 3;
const CHECK_EVERY_INVESTED = 15;
const CHECK_EVERY_FLAT = 2;
const TRAIL_STOP = 0.03;
const STOP_COOLDOWN_BARS = 6;
const STICKY_BONUS = 0.01;
const GREEN_RECLAIM_MIN_3H = -0.002;
const BULL_MEDIAN_12H = 0.015;
const BULL_MEDIAN_24H = 0.04;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;

/** Close history per symbol (as plain numbers; only ratios are used), by batch seq. */
const closes = new Map<string, number[]>();
/** Highest close seen since each held position was first observed. */
const peakSinceEntry = new Map<string, number>();
/** Symbol -> first seq it may be bought again after a trailing-stop exit. */
const cooldownUntil = new Map<string, number>();
let lastCheck = -1_000;
/** Target weights chosen on a bar whose sells must settle before the buys go out. */
let pendingTargets: Map<string, number> | null = null;
let filledOrders = 0;

function ret(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  if (h.length <= bars) return 0;
  const then = h[h.length - 1 - bars];
  return then > 0 ? h[h.length - 1] / then - 1 : 0;
}

function hourlyVol(symbol: string, bars = 12): number {
  const h = (closes.get(symbol) ?? []).slice(-bars - 1);
  if (h.length < 4) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < h.length; i++) rs.push(Math.log(h[i] / h[i - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.001);
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function currentWeights(state: BarsState): Map<string, number> {
  const out = new Map<string, number>();
  const equity = Number(state.equity);
  for (const [symbol, p] of state.positions) {
    out.set(symbol, equity > 0 ? Number(state.value(symbol, p.qty)) / equity : 0);
  }
  return out;
}

/** Decide target weights for this check: snapback normally, momentum in a strong uptrend. */
function targetWeights(state: BarsState, seq: number): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const held = currentWeights(state);
  const k24 = Math.min(24, seq);
  const k12 = Math.min(12, seq);
  const med24 = median(symbols.map((s) => ret(s, k24)));
  const med12 = median(symbols.map((s) => ret(s, k12)));
  const sol24 = ret('SOL', k24);
  const bull = med12 > BULL_MEDIAN_12H || med24 > BULL_MEDIAN_24H;

  const scores = new Map<string, number>();
  for (const s of symbols) {
    const sticky = (held.get(s) ?? 0) > 0.02 ? STICKY_BONUS : 0;
    scores.set(
      s,
      bull
        ? 0.6 * ret(s, k12) + 0.4 * ret(s, k24) + sticky
        : -((ret(s, k24) - sol24)) + 0.3 * ret(s, k12) + sticky,
    );
  }

  const gross = bull
    ? 1.0
    : med24 < -0.04
      ? 1.0
      : med24 < -0.01
        ? 0.85
        : med24 < 0.02
          ? 0.7
          : med24 < 0.05
            ? 0.5
            : 0.3;
  const topN = bull ? 4 : 3;
  const maxWeight = state.hello.caps.max_weight_bps / 10_000;

  const ranked = [...symbols].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0));
  const picks: string[] = [];
  for (const s of ranked) {
    const isHeld = (held.get(s) ?? 0) > 0.02;
    const cooling = seq < (cooldownUntil.get(s) ?? -1);
    if (!isHeld && cooling && !bull) continue;
    if (bull || isHeld || ret(s, Math.min(3, seq)) > GREEN_RECLAIM_MIN_3H) picks.push(s);
    if (picks.length >= topN) break;
  }

  const targets = new Map<string, number>();
  if (picks.length === 0) return targets;
  const invVol = new Map(picks.map((s) => [s, 1 / hourlyVol(s)]));
  const totalInv = [...invVol.values()].reduce((a, b) => a + b, 0);
  for (const s of picks) targets.set(s, Math.min(maxWeight, (gross * (invVol.get(s) ?? 0)) / totalInv));
  // Redistribute whatever the per-name cap clipped, in ranked order.
  let excess = gross - [...targets.values()].reduce((a, b) => a + b, 0);
  for (const s of picks) {
    if (excess <= 0) break;
    const add = Math.min(excess, maxWeight - (targets.get(s) ?? 0));
    targets.set(s, (targets.get(s) ?? 0) + add);
    excess -= add;
  }
  return targets;
}

/** Turn target weights into orders. Sells go first; buys wait a bar if anything was sold. */
function ordersForTargets(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const held = currentWeights(state);
  const equity = Number(state.equity);
  const sells: OrderInput[] = [];
  for (const [symbol, p] of state.positions) {
    const target = targets.get(symbol) ?? 0;
    const weight = held.get(symbol) ?? 0;
    if (target <= 0.001) {
      sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (weight > target + 0.08) {
      // Trim only a large overweight; small drift is not worth the toll.
      const excessQty = (p.qty * BigInt(Math.round(((weight - target) / weight) * 10_000))) / BPS;
      if (excessQty > 0n) sells.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  if (sells.length > 0) {
    pendingTargets = targets;
    return sells;
  }
  return buyOrders(state, targets, held, equity);
}

function buyOrders(
  state: BarsState,
  targets: Map<string, number>,
  held: Map<string, number>,
  equity: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const [symbol, target] of targets) {
    const diff = target - (held.get(symbol) ?? 0);
    if (diff < 0.04) continue; // top-ups under 4% of equity do not pay for themselves
    let notional = BigInt(Math.floor(diff * equity));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional || state.close(symbol) === null) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= notional;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledOrders++;
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      h.push(close === null ? (h[h.length - 1] ?? 0) : Number(close));
      closes.set(symbol, h);
    }
    const seq = batch.seq;
    if (state.warmingUp || seq < FIRST_CHECK_BAR) return [];

    // Trailing stop, checked every bar before any scheduled rotation.
    const stopSells: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const h = closes.get(symbol) ?? [];
      const last = h[h.length - 1] ?? 0;
      const peak = Math.max(peakSinceEntry.get(symbol) ?? last, last);
      peakSinceEntry.set(symbol, peak);
      if (peak > 0 && last < peak * (1 - TRAIL_STOP)) {
        stopSells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, seq + STOP_COOLDOWN_BARS);
        peakSinceEntry.delete(symbol);
      }
    }
    for (const symbol of [...peakSinceEntry.keys()]) {
      if (!state.positions.has(symbol)) peakSinceEntry.delete(symbol);
    }
    if (stopSells.length > 0) {
      lastCheck = seq;
      pendingTargets = null;
      return stopSells;
    }

    // Buys deferred from a bar that sold: proceeds are in cash now.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyOrders(state, targets, currentWeights(state), Number(state.equity));
    }

    const invested = [...currentWeights(state).values()].reduce((a, b) => a + b, 0) > 0.1;
    if (seq - lastCheck < (invested ? CHECK_EVERY_INVESTED : CHECK_EVERY_FLAT)) {
      // Minimum-trades guard: in a dead tape, take a small liquid position late enough
      // that the >= 8 trades guardrail is still reachable.
      if (seq >= 36 && filledOrders + state.positions.size < 8 && seq % 3 === 0) {
        const symbol = state.positions.has('SOL') ? 'WETH' : 'SOL';
        const notional = state.equity / 33n;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional <= state.cash) {
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS }];
        }
      }
      return [];
    }
    lastCheck = seq;
    return ordersForTargets(state, targetWeights(state, seq));
  },
});
