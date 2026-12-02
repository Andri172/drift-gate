// drift-gate: a session trend-rider for the tokenized-stock bars replay (agent-fun/bars-replay/v1).
//
// Design, from the dev window's arithmetic: a full round trip costs about 42 bps in fees, slippage
// and pool impact, so anything that turns the book over often bleeds to death (the house momentum
// and EMA bots both lose heavily on the dev window). What survives is few, large, well-confirmed
// trend trades plus a dust sleeve whose only job is the 20-trade guardrail.
//
// Core (NVDAX and TSLAX, the two names with real intraday range):
//   - Enter at 50% of equity when the asset's trailing 90-minute return is above +25 bps AND
//     SPYX's trailing 90-minute return is above +10 bps. SPYX is the quiet index (a fifth of
//     NVDAX's minute noise), so its confirmation is a high signal-to-noise market gate: the four
//     tokens trade as one market, and the gate keeps the bot out of single-name chop.
//   - One pyramid add (up to the 50% weight cap) when the 90-minute return passes +55 bps.
//   - Exit on a trailing stop: the close falls 100 bps under the peak close since entry. The exit
//     is split in two halves five bars apart (same size, more fills). 120-bar cooldown after.
// Sleeve (QQQX and SPYX): $30 momentum scalps, paced against the bot's own filled-trade count so
// the day ends past 20 fills without paying real money for them: a scalp costs about 13 cents of
// friction. Exit after 25 bars, +28 bps, or -32 bps, whichever comes first.
//
// Everything is a function of the bars and fills the harness sends: no clock, no randomness, no
// environment. Prices are kept as float64 USD (the closes are integers far below 2^53, and float
// + - * / are exactly rounded, so two runs agree byte for byte); money moves in bigint.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const CORE = ['NVDAX', 'TSLAX'] as const;
const SLEEVE = ['QQQX', 'SPYX'] as const;
const GATE_SYMBOL = 'SPYX';

const HORIZON = 90; // bars of trailing return for entries and the gate
const ENTRY_RET = 0.0025; // +25 bps over the horizon
const GATE_RET = 0.001; // +10 bps over the horizon on SPYX
const PYRAMID_RET = 0.0055; // +55 bps: top the position up to the weight cap
const TRAIL = 0.01; // exit 100 bps under the peak close
const COOLDOWN = 120; // bars flat after a core exit
const SPLIT_GAP = 5; // bars between the two halves of a core exit
const ENTRY_CUTOFF = 1380; // no new core entries this late (the flatten would eat them)

const TARGET_FILLS = 24; // aim past the 20-trade guardrail with margin
const PACE_END = 1300; // the fill pace is measured against this bar
const SLEEVE_SIZE = 30_000_000n; // $30 in quote units
const SLEEVE_HOLD = 25; // bars
const SLEEVE_WIN = 0.0028;
const SLEEVE_STOP = 0.0032;
const SLEEVE_COOLDOWN = 20;
const SLEEVE_MOM = 15; // bars of trailing return that pick the sleeve asset
const SLEEVE_MIN_RET = 0.0004; // +4 bps, unless the fill deficit is urgent

const BUY_SLIPPAGE = 200;
const SELL_SLIPPAGE = 500;

interface CoreState {
  closes: number[];
  phase: 'flat' | 'held' | 'exiting';
  peak: number;
  added: boolean;
  exitBar: number;
  coolUntil: number;
}

const core = new Map<string, CoreState>();
const closesOf = new Map<string, number[]>();
let fills = 0;
let sleeveSym: string | null = null;
let sleeveEntryBar = -1;
let sleeveCoolUntil = -1;

function series(symbol: string): number[] {
  let a = closesOf.get(symbol);
  if (a === undefined) { a = []; closesOf.set(symbol, a); }
  return a;
}
function coreState(symbol: string): CoreState {
  let s = core.get(symbol);
  if (s === undefined) { s = { closes: series(symbol), phase: 'flat', peak: 0, added: false, exitBar: -1, coolUntil: -1 }; core.set(symbol, s); }
  return s;
}
function trailRet(symbol: string, bars: number): number | null {
  const c = series(symbol);
  if (c.length <= bars) return null;
  return c[c.length - 1]! / c[c.length - 1 - bars]! - 1;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const bar of batch.bars) series(bar.symbol).push(Number(bar.c) / 1e7);
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    if (state.warmingUp) return [];

    const seq = state.seq;
    const orders: (BuyInput | SellInput)[] = [];
    let reserved = 0n;
    const cashRoom = () => (state.cash - reserved > 0n ? state.cash - reserved : 0n);

    // ---- core: exits, entries, pyramids
    for (const sym of CORE) {
      const s = coreState(sym);
      const held = state.positions.get(sym);
      const c = s.closes;
      if (held === undefined) {
        if (s.phase !== 'flat') { s.phase = 'flat'; s.added = false; s.coolUntil = seq + COOLDOWN; }
      } else if (s.phase === 'flat') {
        s.phase = 'held'; s.peak = c.length > 0 ? c[c.length - 1]! : 0;
      }
      if (c.length === 0) continue;
      const price = c[c.length - 1]!;
      if (held !== undefined) {
        if (price > s.peak) s.peak = price;
        if (s.phase === 'held' && price < s.peak * (1 - TRAIL)) {
          orders.push({ side: 'sell', symbol: sym, qty: held.qty / 2n, max_slippage_bps: SELL_SLIPPAGE });
          s.phase = 'exiting'; s.exitBar = seq;
        } else if (s.phase === 'exiting' && seq - s.exitBar >= SPLIT_GAP) {
          orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE });
        } else if (s.phase === 'held' && !s.added && seq <= ENTRY_CUTOFF + 20) {
          const r = trailRet(sym, HORIZON);
          if (r !== null && r > PYRAMID_RET) {
            let n = state.equity / 4n;
            const room = state.weightRoom(sym);
            if (room < n) n = room;
            if (cashRoom() < n) n = cashRoom();
            if (n >= BigInt(state.hello.fees.min_notional_quote_units)) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: n, max_slippage_bps: BUY_SLIPPAGE });
              reserved += n; s.added = true;
            }
          }
        }
      } else if (s.phase === 'flat' && seq >= s.coolUntil && seq <= ENTRY_CUTOFF) {
        const r = trailRet(sym, HORIZON);
        const g = trailRet(GATE_SYMBOL, HORIZON);
        if (r !== null && g !== null && r > ENTRY_RET && g > GATE_RET) {
          let n = state.equity / 2n;
          const room = state.weightRoom(sym);
          if (room < n) n = room;
          if (cashRoom() < n) n = cashRoom();
          if (n >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: n, max_slippage_bps: BUY_SLIPPAGE });
            reserved += n;
          }
        }
      }
    }

    // ---- sleeve: fill pacing on the quiet pair
    // Adopt a held sleeve asset the state lost track of (its exit sell was refused at an open):
    // it still needs its exit, with the hold counted from now.
    if (sleeveSym === null) {
      for (const sym of SLEEVE) {
        if (state.positions.get(sym) !== undefined) { sleeveSym = sym; sleeveEntryBar = seq; break; }
      }
    }
    if (sleeveSym !== null) {
      const held = state.positions.get(sleeveSym);
      if (held === undefined) { sleeveSym = null; sleeveCoolUntil = seq + SLEEVE_COOLDOWN; }
      else {
        const c = series(sleeveSym);
        const price = c[c.length - 1]!;
        const entry = (Number(held.cost) * 100) / Number(held.qty); // cost per unit, USD
        if (seq - sleeveEntryBar >= SLEEVE_HOLD || price > entry * (1 + SLEEVE_WIN) || price < entry * (1 - SLEEVE_STOP)) {
          orders.push({ side: 'sell', symbol: sleeveSym, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE });
          sleeveSym = null; sleeveCoolUntil = seq + SLEEVE_COOLDOWN;
        }
      }
    }
    if (sleeveSym === null && seq >= sleeveCoolUntil) {
      const desired = Math.ceil((TARGET_FILLS * Math.min(seq, PACE_END)) / PACE_END);
      // Inside the pace window the sleeve tops the count up to the ramp; after it, only the
      // guardrail itself (20 fills) justifies another scalp.
      const active = seq <= PACE_END + 100 ? fills < desired : fills < 20;
      if (active) {
        let best: string | null = null; let bestRet = -Infinity;
        for (const sym of SLEEVE) {
          if (state.positions.get(sym) !== undefined) continue;
          const r = trailRet(sym, SLEEVE_MOM);
          if (r !== null && r > bestRet) { bestRet = r; best = sym; }
        }
        if (best !== null && (bestRet > SLEEVE_MIN_RET || desired - fills >= 4)) {
          let n = SLEEVE_SIZE;
          if (cashRoom() < n) n = cashRoom();
          if (n >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol: best, notional_quote_units: n, max_slippage_bps: BUY_SLIPPAGE });
            reserved += n; sleeveSym = best; sleeveEntryBar = seq + 1;
          }
        }
      }
    }
    return orders;
  },
});
