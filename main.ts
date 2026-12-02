// Tidepool — patient dip / breakout rider for NVDAX, QQQX, TSLAX (SPYX skipped).
// House bots lose $30-65 on dev churning 75-175 trades through ~42 bps
// round trips; buy-and-hold makes +$1.96 on 4. The edge is a few
// high-conviction legs: buy a confirmed dip (or a QQQX breakout), ride it
// with a wide trailing stop, exit on trail / stop / a 6-hour cap. Thresholds
// are fractions of each asset's trailing range (R120/R60). SPYX is skipped:
// its 0.86% range cannot clear the cost. Exact BigInt maths; no clock,
// randomness, network, or files; two runs, one action log. Dev: +$9.46, 49
// trades, max DD 1.46% (replica; grade-local confirms). Trail 1.5x R60 is
// the sensitive knob: 1.25x chops the wave (-$24); 1.75x keeps +$5.93, the
// safer fallback. Lots are tracked from harness fills, never from decisions.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// Tuning: [mode, dip, recovery, breakout, TP, trail, stop fractions, cap,
// lot, maxLots, pyramid]. Mode 0 = dip only, 1 = dip or breakout. Fractions
// multiply the trailing range (R120: dip/pyramid/TP; R60: recovery/breakout/
// trail/stop). NVDAX: dip 0.9x, recovery 0.05x, TP 3x, trail 1.5x, stop 2x,
// 6h cap, $200 lots, pyramid after a further 0.4x drop. QQQX: dip 0.7x or
// breakout 0.15x over the prior 60-bar high (above the 20-bar mean), TP 1x,
// $150 lots. TSLAX: dip 0.3x, recovery 0.3x, TP 0.8x, one $250 lot.
const P: Record<string, [number, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, number, bigint, number, bigint, bigint]> = {
  NVDAX: [0, 9n, 10n, 5n, 100n, 0n, 1n, 3n, 1n, 3n, 2n, 2n, 1n, 360, 200_000_000n, 2, 2n, 5n],
  QQQX: [1, 7n, 10n, 5n, 100n, 3n, 20n, 1n, 1n, 3n, 2n, 2n, 1n, 360, 150_000_000n, 2, 1n, 5n],
  TSLAX: [0, 3n, 10n, 3n, 10n, 0n, 1n, 4n, 5n, 3n, 2n, 2n, 1n, 360, 250_000_000n, 1, 1n, 5n],
};

const BPS = 10_000n;
const MAX_SLIP = 500; // bps from latest close
const NEED = 121; // closes before any signal

type Lot = { qty: bigint; entry: bigint; bar: number };
type SymState = { closes: bigint[]; lots: Lot[]; peak: bigint; entryBar: number; lastBuy: bigint };
const S = new Map<string, SymState>();
const symState = (s: string) => {
  let st = S.get(s);
  if (st === undefined) { st = { closes: [], lots: [], peak: 0n, entryBar: 0, lastBuy: 0n }; S.set(s, st); }
  return st;
};

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    // Fills first: a lot exists only once its buy filled; a sell clears
    // lots only on its fill.
    for (const f of batch.fills) {
      const st = symState(f.symbol);
      if (f.side === 'buy' && f.status === 'filled') {
        const px = BigInt(f.price);
        const fresh = st.lots.length === 0;
        st.lots.push({ qty: BigInt(f.qty), entry: px, bar: f.fill_bar });
        if (fresh) { st.entryBar = f.fill_bar; st.peak = px; }
        if (px > st.peak) st.peak = px;
        st.lastBuy = px;
      } else if (f.side === 'sell' && f.status === 'filled') {
        st.lots = []; st.peak = 0n;
      }
    }
    const orders: (BuyInput | SellInput)[] = [];
    for (const bar of batch.bars) {
      const sym = bar.symbol;
      const p = P[sym];
      if (p === undefined) continue; // SPYX skipped
      const st = symState(sym);
      const c = BigInt(bar.c);
      st.closes.push(c);
      const n = st.closes.length;
      if (n < NEED) continue;
      const cl = st.closes;
      let h120 = cl[n - 120]!, l120 = h120, h60 = cl[n - 60]!, l60 = h60, l5 = cl[n - 5]!, mean20 = 0n;
      for (let j = n - 119; j < n; j++) { const v = cl[j]!; if (v > h120) h120 = v; if (v < l120) l120 = v; }
      for (let j = n - 59; j < n - 1; j++) { const v = cl[j]!; if (v > h60) h60 = v; if (v < l60) l60 = v; }
      for (let j = n - 4; j < n; j++) { const v = cl[j]!; if (v < l5) l5 = v; }
      for (let j = n - 20; j < n; j++) mean20 += cl[j]!;
      mean20 /= 20n;
      const r120 = ((h120 - l120) * BPS) / c;
      const r60 = ((h60 - l60) * BPS) / c;
      const prev = cl[n - 2]!;
      // Exits: sell all on TP / trail / stop / cap.
      if (st.lots.length > 0) {
        let qty = 0n, cost = 0n;
        for (const l of st.lots) { qty += l.qty; cost += l.qty * l.entry; }
        const avg = cost / qty;
        if (c > st.peak) st.peak = c;
        const tp = c > avg ? ((c - avg) * BPS) / avg : 0n;
        const trail = st.peak > c ? ((st.peak - c) * BPS) / st.peak : 0n;
        const stop = avg > c ? ((avg - c) * BPS) / avg : 0n;
        if (tp >= (p[7] * r120) / p[8] || trail >= (p[9] * r60) / p[10] ||
            stop >= (p[11] * r60) / p[12] || batch.seq - st.entryBar >= p[13]) {
          const heldQty = state.positions.get(sym)?.qty ?? qty;
          orders.push({ side: 'sell', symbol: sym, qty: heldQty, max_slippage_bps: MAX_SLIP });
          continue;
        }
      }
      // Entries: one buy per bar; position < 45% equity, cash covers lot.
      const heldQty = state.positions.get(sym)?.qty ?? 0n;
      if (st.lots.length >= p[15] || state.value(sym, heldQty, c) + p[14] > (45n * state.equity) / 100n || state.cash < p[14]) continue;
      const dip = h120 > c ? ((h120 - c) * BPS) / h120 : 0n;
      const rec = c > l5 ? ((c - l5) * BPS) / c : 0n;
      const brk = c > h60 ? ((c - h60) * BPS) / h60 : 0n;
      const dipOk = dip >= (p[1] * r120) / p[2] && rec >= (p[3] * r60) / p[4] && c > prev;
      let enter = false;
      if (st.lots.length === 0) {
        if (dipOk) enter = true;
        else if (p[0] === 1 && brk >= (p[5] * r60) / p[6] && c > mean20 && c > prev) enter = true;
      } else {
        // Pyramid: fell further, recovering.
        const addDip = st.lastBuy > c ? ((st.lastBuy - c) * BPS) / st.lastBuy : 0n;
        if (addDip >= (p[16] * r120) / p[17] && rec >= (p[3] * r60) / p[4] && c > prev) enter = true;
      }
      if (enter) orders.push({ side: 'buy', symbol: sym, notional_quote_units: p[14], max_slippage_bps: MAX_SLIP });
    }
    return orders;
  },
});
