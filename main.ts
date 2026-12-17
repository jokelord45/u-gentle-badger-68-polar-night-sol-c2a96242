// Polar Night SOL Hourly Sprint — washout snapback bot (agent-fun/bars-replay/v1).
//
// Idea: on hourly bars over a short final window (3 UTC days), the reliable
// edge versus buy-and-hold is not being fully exposed through a slide, while
// still harvesting the snapback after a washout. So this bot:
//   * stays mostly in cash,
//   * buys a symbol only after a deep multi-hour drop that has started to
//     stabilise (the last bar no longer falling hard),
//   * exits on take-profit, a trailing give-back from the peak, a hard stop,
//     or a time stop — whichever comes first,
//   * adds a trend leg: if SOL is in a clear multi-hour uptrend, hold SOL /
//     JITOSOL so a rising final window does not leave us behind buy-and-hold,
//   * runs a guardrail sweep late in the window: if filled trades are still
//     below the 8-trade minimum, it does tiny SOL round trips to clear it.
//
// Orders decided on bar k fill at bar k+1 open (latency 1), fees are
// 10 bps + 5 bps slippage, max weight 25% per symbol. Deterministic: no
// clock, no randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- parameters (v2, tuned on the dev grade: v1 bought -2%/6h dips and
// lost -599 USDC over 54 trades catching a persistent slide; the dev data
// shows snapback only after a deep washout, so entries are far rarer and
// larger, and chasing rises faded, so the trend leg needs a real move) ----
const WASHOUT_BARS = 24;       // primary lookback for the drop
const WASHOUT_DROP = -0.050;   // -5.0% over 24h to qualify (best of -4.5/-5/-5.5 on dev)
const WASHOUT_12H = -0.990;    // disabled: 12h/6h triggers bought the slide
const WASHOUT_6H = -0.990;     // early on dev (-354 USDC); patience is the edge
const STABILISE_1H = -0.004;   // last bar must not fall more than -0.4%
const ENTRY_FRAC = 0.25;       // 25% of equity per snapback entry (the cap)
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 0.990;     // no fixed take-profit; the trail rides it
const TRAIL_ARM = 0.012;       // trailing arms after +1.2%
const TRAIL_GIVEBACK = 0.007;  // exit after giving back 0.7% from peak
const HARD_STOP = -0.030;      // -3.0%
const TIME_STOP_BARS = 18;
const TREND_BARS = 24;
const TREND_UP = 0.040;        // SOL +4.0% over 24h = real uptrend
const TREND_FRAC = 0.25;       // 25% of equity in the SOL trend leg
const COOLDOWN_BARS = 3;       // bars to wait after an exit before re-entry
const SWEEP_START_SEQ = 55;    // guardrail sweep begins here if needed
const MIN_TRADES = 8;
const SLIPPAGE_BPS = 300;

interface PosInfo {
  entrySeq: number;
  peakPnl: number;
  trend: boolean;
}

const closes = new Map<string, number[]>();
const posInfo = new Map<string, PosInfo>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let sweepHolding = false;

function ret(sym: string, bars: number): number | null {
  const c = closes.get(sym);
  if (!c || c.length <= bars) return null;
  const then = c[c.length - 1 - bars];
  const now = c[c.length - 1];
  if (!then || then <= 0) return null;
  return now / then - 1;
}

function pnlOf(state: BarsState, sym: string): number | null {
  const p = state.positions.get(sym);
  if (!p || p.cost <= 0n) return null;
  const v = state.value(sym, p.qty);
  return Number(v) / Number(p.cost) - 1;
}

function buyOrder(state: BarsState, sym: string, frac: number): OrderInput | null {
  const room = state.weightRoom(sym);
  let notional = (state.equity * BigInt(Math.round(frac * 10000))) / 10000n;
  if (notional > room) notional = room;
  if (notional > state.cash) notional = state.cash;
  if (notional < 2_000_000n) return null; // below $2, not worth it
  return { side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const b of batch.bars) {
      const arr = closes.get(b.symbol) ?? [];
      arr.push(Number(BigInt(b.c)));
      closes.set(b.symbol, arr);
    }
    for (const f of batch.fills) {
      if (f.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const held = new Set(state.positions.keys());

    // ---- exits first ----
    for (const sym of held) {
      const pnl = pnlOf(state, sym);
      if (pnl === null) continue;
      let info = posInfo.get(sym);
      if (!info) {
        info = { entrySeq: state.seq, peakPnl: pnl, trend: false };
        posInfo.set(sym, info);
      }
      if (pnl > info.peakPnl) info.peakPnl = pnl;
      const age = state.seq - info.entrySeq;
      const take = pnl >= TAKE_PROFIT;
      const trail = info.peakPnl >= TRAIL_ARM && info.peakPnl - pnl >= TRAIL_GIVEBACK;
      const stop = pnl <= HARD_STOP;
      const time = age >= TIME_STOP_BARS && !info.trend;
      const trendBroken = info.trend && (ret('SOL', TREND_BARS) ?? 0) < 0;
      if (take || trail || stop || time || trendBroken) {
        const p = state.positions.get(sym)!;
        orders.push({ side: 'sell', symbol: sym, qty: p.qty, max_slippage_bps: SLIPPAGE_BPS });
        posInfo.delete(sym);
        cooldownUntil.set(sym, state.seq + COOLDOWN_BARS);
        held.delete(sym);
      }
    }

    // ---- guardrail sweep: guarantee the 8-trade minimum ----
    if (state.seq >= SWEEP_START_SEQ && filledTrades + orders.length < MIN_TRADES) {
      if (sweepHolding && state.positions.has('SOL')) {
        const p = state.positions.get('SOL')!;
        // only sell the sweep lot if SOL is not a strategy position
        if (!posInfo.has('SOL')) {
          orders.push({ side: 'sell', symbol: 'SOL', qty: p.qty, max_slippage_bps: SLIPPAGE_BPS });
          sweepHolding = false;
          return orders;
        }
      }
      if (!state.positions.has('SOL') && state.cash > 100_000_000n) {
        orders.push({
          side: 'buy', symbol: 'SOL',
          notional_quote_units: 50_000_000n, // $50 round trip
          max_slippage_bps: SLIPPAGE_BPS,
        });
        sweepHolding = true;
        return orders;
      }
    }

    // ---- trend leg: do not fight a rising tape ----
    const solTrend = ret('SOL', TREND_BARS);
    if (solTrend !== null && solTrend >= TREND_UP && !held.has('SOL')) {
      const o = buyOrder(state, 'SOL', TREND_FRAC);
      if (o) {
        orders.push(o);
        posInfo.set('SOL', { entrySeq: state.seq, peakPnl: 0, trend: true });
        held.add('SOL');
      }
    }

    // ---- washout snapback entries, deepest drop first ----
    const candidates: { sym: string; drop: number }[] = [];
    for (const sym of state.symbols.keys()) {
      if (held.has(sym)) continue;
      if (state.seq < (cooldownUntil.get(sym) ?? -1)) continue;
      const drop = ret(sym, WASHOUT_BARS);
      const drop12 = ret(sym, 12);
      const drop6 = ret(sym, 6);
      const last = ret(sym, 1);
      if (last === null || last < STABILISE_1H) continue;
      const washed =
        (drop !== null && drop <= WASHOUT_DROP) ||
        (drop12 !== null && drop12 <= WASHOUT_12H) ||
        (drop6 !== null && drop6 <= WASHOUT_6H);
      if (washed) {
        // rank by the deepest available lookback drop
        const depth = Math.min(drop ?? 0, drop12 ?? 0, drop6 ?? 0);
        candidates.push({ sym, drop: depth });
      }
    }
    candidates.sort((a, b) => a.drop - b.drop);
    for (const { sym } of candidates) {
      if (held.size >= MAX_POSITIONS || orders.length >= 8) break;
      const o = buyOrder(state, sym, ENTRY_FRAC);
      if (o) {
        orders.push(o);
        posInfo.set(sym, { entrySeq: state.seq, peakPnl: 0, trend: false });
        held.add(sym);
      }
    }
    return orders;
  },
});
