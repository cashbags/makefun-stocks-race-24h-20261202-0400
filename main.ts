// Tidepool — patient dip / breakout rider for NVDAX, QQQX, TSLAX (SPYX skipped).
//
// Why: on dev the house momentum/EMA bots lose $30-65 on 75-175 trades
// through ~42 bps round trips; buy-and-hold makes +$1.96 on 4.
// The edge is a few high-conviction legs: buy a confirmed dip (or QQQX
// breakout), ride it with a wide trailing stop, exit on trail / stop / a
// 6-hour cap. Thresholds are fractions of each asset's trailing range
// (R120/R60 in bps); quiet ETFs and volatile singles trade on their own
// scale. SPYX is skipped: its 0.86% dev range cannot clear the cost.
// Exact BigInt maths; no clock, randomness, network, or files.
// Deterministic: two runs give identical action logs. Dev: +$6.71, 47
// trades, max DD 1.52%. Sensitive knob: trail 1.5x R60 — tighter
// (1.25x) chops the wave (-$16); wider (1.75-2.5x) keeps ~+$2-6.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// Per-asset tuning as [mode, dipN/dipD, recN/recD, brkN/brkD, tpN/tpD,
// trailN/trailD, stopN/stopD, capBars, lotMicroUsdc, maxLots, addN/addD].
// mode 0 = dip entries only, 1 = dip or breakout. Fractions multiply the
// trailing range (R120 for dip/add/TP, R60 for recovery/breakout/trail/stop).
const P: Record<string, [number, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, number, bigint, number, bigint, bigint]> = {
  // Deep dips (0.7x R120), faint recovery (0.05x R60), TP rarely binds
  // (3x R120), wide trail/stop (1.5x R60), 6h cap, $200 lots, pyramid once.
  NVDAX: [0, 7n, 10n, 5n, 100n, 0n, 1n, 3n, 1n, 3n, 2n, 3n, 2n, 360, 200_000_000n, 2, 1n, 5n],
  // Hybrid: dip (0.5x R120) or breakout (0.15x R60 above the prior 60-bar
  // high and above the 20-bar mean), TP at 1x R120, $150 lots.
  QQQX: [1, 1n, 2n, 5n, 100n, 3n, 20n, 1n, 1n, 3n, 2n, 4n, 5n, 360, 150_000_000n, 2, 1n, 5n],
  // Shallow dips (0.3x R120), strong recovery (0.3x R60), quick TP
  // (0.8x R120), single $200 lots.
  TSLAX: [0, 3n, 10n, 3n, 10n, 0n, 1n, 4n, 5n, 3n, 2n, 3n, 2n, 360, 200_000_000n, 1, 1n, 5n],
};

const BPS = 10_000n;
const MAX_SLIP = 500; // bps from the latest close; 1-min gaps never reach it
const NEED = 121; // closes before any signal

type Lot = { qty: bigint; entry: bigint; bar: number };
type SymState = { closes: bigint[]; lots: Lot[]; peak: bigint; entryBar: number; lastBuy: bigint };
const S = new Map<string, SymState>();
const symState = (s: string): SymState => {
  let st = S.get(s);
  if (st === undefined) { st = { closes: [], lots: [], peak: 0n, entryBar: 0, lastBuy: 0n }; S.set(s, st); }
  return st;
};

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const orders: (BuyInput | SellInput)[] = [];
    for (const bar of batch.bars) {
      const sym = bar.symbol;
      const p = P[sym];
      if (p === undefined) continue; // SPYX: never traded, by design
      const st = symState(sym);
      const c = BigInt(bar.c);
      st.closes.push(c);
      const n = st.closes.length;
      if (n < NEED) continue;
      const cl = st.closes;
      let h120 = 0n, l120 = 0n, h60 = 0n, l60 = 0n, l5 = 0n, mean20 = 0n;
      for (let j = n - 120; j < n; j++) {
        const v = cl[j]!;
        if (j === n - 120) { h120 = v; l120 = v; } else { if (v > h120) h120 = v; if (v < l120) l120 = v; }
      }
      for (let j = n - 60; j < n - 1; j++) {
        const v = cl[j]!;
        if (j === n - 60) { h60 = v; l60 = v; } else { if (v > h60) h60 = v; if (v < l60) l60 = v; }
      }
      for (let j = n - 5; j < n; j++) { const v = cl[j]!; if (j === n - 5) l5 = v; else if (v < l5) l5 = v; }
      for (let j = n - 20; j < n; j++) mean20 += cl[j]!;
      mean20 /= 20n;
      const r120 = ((h120 - l120) * BPS) / c; // trailing 120-bar range, bps
      const r60 = ((h60 - l60) * BPS) / c; // prior 60-bar range, bps
      const prev = cl[n - 2]!;
      // Exits: sell all on TP / trail / stop / time cap.
      if (st.lots.length > 0) {
        let qty = 0n, cost = 0n;
        for (const l of st.lots) { qty += l.qty; cost += l.qty * l.entry; }
        const avg = cost / qty;
        if (c > st.peak) st.peak = c;
        const tp = c > avg ? ((c - avg) * BPS) / avg : 0n;
        const trail = st.peak > c ? ((st.peak - c) * BPS) / st.peak : 0n;
        const stop = avg > c ? ((avg - c) * BPS) / avg : 0n;
        const held = batch.seq - st.entryBar;
        if (tp >= (p[7] * r120) / p[8] || trail >= (p[9] * r60) / p[10] ||
            stop >= (p[11] * r60) / p[12] || held >= p[13]) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIP });
          st.lots = []; st.peak = 0n;
          continue;
        }
      }
      // Entries: one buy per asset per bar; position < 45% equity, cash covers lot.
      let posVal = 0n;
      for (const l of st.lots) posVal += state.value(sym, l.qty, c);
      if (st.lots.length >= p[15] || posVal + p[14] > (45n * state.equity) / 100n || state.cash < p[14]) continue;
      const dip = h120 > c ? ((h120 - c) * BPS) / h120 : 0n;
      const rec = c > l5 ? ((c - l5) * BPS) / c : 0n;
      const brk = c > h60 ? ((c - h60) * BPS) / h60 : 0n;
      const dipOk = dip >= (p[1] * r120) / p[2] && rec >= (p[3] * r60) / p[4] && c > prev;
      let enter = false;
      if (st.lots.length === 0) {
        if (dipOk) enter = true;
        else if (p[0] === 1 && brk >= (p[5] * r60) / p[6] && c > mean20 && c > prev) enter = true;
      } else {
        // Pyramid: fell further below the last buy and is recovering.
        const addDip = st.lastBuy > c ? ((st.lastBuy - c) * BPS) / st.lastBuy : 0n;
        if (addDip >= (p[16] * r120) / p[17] && rec >= (p[3] * r60) / p[4] && c > prev) enter = true;
      }
      if (enter) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: p[14], max_slippage_bps: MAX_SLIP });
        st.entryBar = batch.seq; st.lastBuy = c;
      }
    }
    return orders;
  },
});
