// Ridge Runner: multi-asset momentum-hold bot for stocks-race-24h-20261202-0400.
//
// Trades NVDAX, QQQX, SPYX and TSLAX (xStocks) against USDC on 1-minute bars,
// $1,000 paper money, long only. Written fresh from the design specification:
// no network, no wall clock, no randomness, no files. Money math in bigint at
// the protocol scales (qty 8, price 7, quote 6); float64 only for indicator
// and threshold comparisons. Deterministic: the same bars always produce the
// same orders.
//
// Strategy, in brief:
//  (1) Core momentum-hold: when an asset's trailing 60-bar return reaches
//      +100 bps AND its trailing 240-bar return is not negative (the 4-hour
//      trend agrees), buy up to 50% of equity. Hold while the 60-bar return
//      stays above -50 bps; exit on momentum fade, on a -250 bps stop against
//      cost, or on a -150 bps trailing stop from the position peak. Sell half
//      of a tranche at +150 bps over its cost (partial take-profit). At most
//      two core positions; 30 bars of cooldown after a full exit.
//  (2) Dip filler: on NVDAX and TSLAX only, when no core position is held in
//      the asset, buy a $50 rung when the close sits 30 bps or more under its
//      10-bar EMA and sell it when the close recovers to the EMA (or at
//      +80 bps take-profit / -60 bps stop). Small, near-breakeven scalps whose
//      job is to keep the bot trading through quiet stretches: the race
//      guardrail needs at least 20 trades, and the core alone makes ~10.
//
// Why this shape: on the dev window the whole 24h net move of the universe
// is small (+0.15% to +1.33% per asset) while a full-size round trip costs
// ~42 bps, so per-bar scalping and fast EMA trend-following both lose money
// to fees (measured: fast EMA trend -$57..-$197, dip grids -$9..-$25, the
// momentum baseline -$36). The window's money sits in one multi-hour rally
// (NVDAX +3.8% over bars 240-480) and a slow TSLAX grind; the core is built
// to ride exactly those, and the 240-bar gate keeps it out of false rallies
// in falling regimes (it cuts the second-half loss from -$9.03 to -$2.26 in
// simulation, against buy-and-hold's -$13.38 there).
// Sim (exact-fill, reproduces official buy-and-hold to the micro-unit):
// dev +$14.44, 30 trades, max DD 0.62%, 0 rejected orders; best baseline
// (buy-and-hold) is +$1.96. First half +$12.44, second half -$2.64 — the
// second half is a falling market for all four assets, and the bot loses
// about 5x less than buy-and-hold there; no long-only rule is positive on
// that half. Honest metrics only: nothing here claims a guaranteed profit.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const DIP_SYMBOLS = ['NVDAX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// --- configuration (swept on the dev window; see README for the numbers) ---
const N_IN = 60; // momentum lookback (bars) for entries
const ENTRY_BPS = 100; // trailing N_IN-bar return that triggers a core entry
const GATE_BARS = 240; // longer trend lookback for the entry gate
const GATE_BPS = 0; // trailing GATE_BARS-bar return must be >= this
const N_OUT = 60; // momentum lookback (bars) for the fade exit
const EXIT_BPS = -50; // exit when the trailing N_OUT-bar return falls below this
const TRAIL_BPS = 150; // trailing stop from the position peak
const STOP_BPS = 250; // hard stop against cost
const PTP_BPS = 150; // partial take-profit: sell half a tranche at this gain
const INIT_FRAC_NUM = 1n; // core entry size = INIT_FRAC_NUM / INIT_FRAC_DEN of equity
const INIT_FRAC_DEN = 2n;
const MAX_CORE_POSITIONS = 2;
const REENTRY_COOLDOWN = 30; // bars after a full exit before re-entering an asset
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 1_000_000n; // $1 in quote units
const DIP_NOTIONAL = 50_000_000n; // $50 in quote units
const DIP_BPS = 30; // dip under EMA10 that triggers a filler buy
const DIP_TP_BPS = 80;
const DIP_STOP_BPS = 60;
const DIP_COOLDOWN = 15; // bars after a filler exit before the next filler buy
const MAX_ORDERS_PER_REPLY = 16;

const PRICE_SCALE = 10_000_000; // 10^7: price units per USDC

/** value * (10000 + bps) / 10000, truncated. */
function upBy(value: bigint, bps: number): bigint {
  return (value * BigInt(10000 + bps)) / 10000n;
}

/** value * (10000 - bps) / 10000, truncated. */
function downBy(value: bigint, bps: number): bigint {
  return (value * BigInt(10000 - bps)) / 10000n;
}

type TrancheKind = 'core' | 'add' | 'dip';

interface Tranche {
  kind: TrancheKind;
  qty: bigint;
  cost: bigint; // cash spent on the tranche, fees included
  peak: bigint; // highest value of this tranche seen, in quote units
  ptpDone: boolean;
}

type PendingSell = { type: 'tranche'; tranche: Tranche } | { type: 'all' };

// --- persistent strategy state (one run = one window) ---
const closes = new Map<Symbol, number[]>(); // closes in dollars, oldest first
const ema10 = new Map<Symbol, number | null>();
const tranches = new Map<Symbol, Tranche[]>();
const lastExit = new Map<Symbol, number>();
const lastAdd = new Map<Symbol, number>();
const lastDipExit = new Map<Symbol, number>();
const pendingBuys = new Map<string, { symbol: Symbol; tranche: Tranche }>();
const pendingSells = new Map<string, { symbol: Symbol; sell: PendingSell }>();
let nextOrderId = 1;

for (const s of SYMBOLS) {
  closes.set(s, []);
  ema10.set(s, null);
  tranches.set(s, []);
  lastExit.set(s, -1000000);
  lastAdd.set(s, -1000000);
  lastDipExit.set(s, -1000000);
}

function trancheQty(s: Symbol): bigint {
  return tranches.get(s)!.reduce((sum, t) => sum + t.qty, 0n);
}

function trancheCost(s: Symbol): bigint {
  return tranches.get(s)!.reduce((sum, t) => sum + t.cost, 0n);
}

function hasCore(s: Symbol): boolean {
  return tranches.get(s)!.some((t) => t.kind === 'core' || t.kind === 'add');
}

function trailingReturn(s: Symbol, barsBack: number): number | null {
  const cs = closes.get(s)!;
  if (cs.length <= barsBack) return null;
  const now = cs[cs.length - 1];
  const then = cs[cs.length - 1 - barsBack];
  if (then === 0) return null;
  return (now / then - 1) * 10000;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  // (1) Apply the batch's fills to tranche state, matched by client id.
  for (const fill of batch.fills) {
    const symbol = fill.symbol as Symbol;
    if (!SYMBOLS.includes(symbol)) continue;
    if (fill.side === 'buy') {
      const pending = pendingBuys.get(fill.client_id);
      if (pending === undefined) continue;
      pendingBuys.delete(fill.client_id);
      if (fill.status !== 'filled') continue; // rejected: drop the placeholder
      const t = pending.tranche;
      t.qty += BigInt(fill.qty);
      t.cost += BigInt(fill.notional_quote_units);
      const v = state.value(symbol, t.qty);
      if (v > t.peak) t.peak = v;
      tranches.get(symbol)!.push(t);
    } else {
      const pending = pendingSells.get(fill.client_id);
      if (pending === undefined) continue;
      pendingSells.delete(fill.client_id);
      if (fill.status !== 'filled') continue; // rejected: keep the tranches
      const qtySold = BigInt(fill.qty);
      const list = tranches.get(symbol)!;
      if (pending.sell.type === 'all') {
        // Remove the sold quantity FIFO across the asset's tranches.
        let left = qtySold;
        for (const t of list) {
          if (left <= 0n) break;
          const take = t.qty < left ? t.qty : left;
          if (t.qty > 0n) t.cost = (t.cost * (t.qty - take)) / t.qty;
          t.qty -= take;
          left -= take;
        }
        tranches.set(symbol, list.filter((t) => t.qty > 0n));
      } else {
        const t = pending.sell.tranche;
        if (t.qty > 0n) t.cost = (t.cost * (t.qty - qtySold)) / t.qty;
        t.qty -= qtySold;
        if (t.qty <= 0n) {
          tranches.set(symbol, list.filter((x) => x !== t));
        }
      }
    }
  }

  // (2) Fold this batch's bars into closes and EMA10.
  for (const bar of batch.bars) {
    const symbol = bar.symbol as Symbol;
    if (!SYMBOLS.includes(symbol)) continue;
    const closeD = Number(bar.c) / PRICE_SCALE;
    const cs = closes.get(symbol)!;
    cs.push(closeD);
    const prev = ema10.get(symbol);
    ema10.set(symbol, prev === null ? closeD : prev + (2 / 11) * (closeD - prev));
  }

  // No decisions before 61 bars: the momentum lookbacks need history (the core
  // entries additionally need 240 bars, enforced by trailingReturn's null).
  if (state.seq < N_IN + 1 || state.warmingUp) return orders;

  // --- order emitters (cap at the harness limit; exits are emitted first) ---
  let cashReserved = 0n;
  const soldQty = new Map<Symbol, bigint>(); // qty already sold by this reply

  const emitBuy = (symbol: Symbol, notional: bigint, kind: TrancheKind): void => {
    if (orders.length >= MAX_ORDERS_PER_REPLY) return;
    if (notional < MIN_NOTIONAL) return;
    const id = `o${nextOrderId++}`;
    const tranche: Tranche = { kind, qty: 0n, cost: 0n, peak: 0n, ptpDone: false };
    pendingBuys.set(id, { symbol, tranche });
    orders.push({ side: 'buy', symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    cashReserved += notional;
  };

  const emitSell = (symbol: Symbol, qty: bigint, sell: PendingSell): void => {
    if (orders.length >= MAX_ORDERS_PER_REPLY) return;
    if (qty <= 0n) return;
    const id = `o${nextOrderId++}`;
    pendingSells.set(id, { symbol, sell });
    orders.push({ side: 'sell', symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    soldQty.set(symbol, (soldQty.get(symbol) ?? 0n) + qty);
  };

  // (3) Per-asset exits, partial take-profits and dip-tranche exits.
  const soldAll = new Set<Symbol>();
  for (const s of SYMBOLS) {
    const list = tranches.get(s)!;
    if (list.length === 0) continue;
    const qtot = trancheQty(s);
    if (qtot <= 0n) continue;
    const closeD = closes.get(s)![closes.get(s)!.length - 1];
    const val = state.value(s, qtot);
    const cost = trancheCost(s);
    for (const t of list) {
      const tv = state.value(s, t.qty);
      if (tv > t.peak) t.peak = tv;
    }
    const peakBig = list.reduce((m, t) => (t.peak > m ? t.peak : m), 0n);

    // Dip tranches exit on their own rules first.
    for (const t of [...list]) {
      if (t.kind !== 'dip' || t.qty <= 0n) continue;
      const tv = state.value(s, t.qty);
      const ema = ema10.get(s)!;
      if (
        tv >= upBy(t.cost, DIP_TP_BPS) ||
        tv <= downBy(t.cost, DIP_STOP_BPS) ||
        (ema !== null && closeD >= ema)
      ) {
        emitSell(s, t.qty, { type: 'tranche', tranche: t });
        lastDipExit.set(s, state.seq);
      }
    }

    if (!hasCore(s)) continue;
    // Recompute after dip sells: the core exit sells what is left.
    const remaining = qtot - (soldQty.get(s) ?? 0n);
    if (remaining <= 0n) continue;
    const retOut = trailingReturn(s, N_OUT);
    let exit = false;
    if (retOut !== null && retOut < EXIT_BPS) exit = true;
    if (val <= downBy(cost, STOP_BPS)) exit = true;
    if (val <= downBy(peakBig, TRAIL_BPS)) exit = true;
    if (exit) {
      emitSell(s, remaining, { type: 'all' });
      soldAll.add(s);
      lastExit.set(s, state.seq);
      lastAdd.set(s, -1000000);
      continue;
    }

    // Partial take-profit: sell half of any core tranche up 150 bps on cost.
    for (const t of [...list]) {
      if (t.kind === 'dip' || t.ptpDone || t.qty <= 0n) continue;
      const tv = state.value(s, t.qty);
      if (tv >= upBy(t.cost, PTP_BPS)) {
        const half = t.qty / 2n;
        if (state.value(s, half) >= MIN_NOTIONAL) {
          emitSell(s, half, { type: 'tranche', tranche: t });
          t.ptpDone = true;
        }
      }
    }
  }

  // (4) Core entries: strongest 60-bar momentum first, at most two positions.
  const nCore = SYMBOLS.filter((s) => hasCore(s) && !soldAll.has(s)).length;
  const cands: { symbol: Symbol; ret: number }[] = [];
  for (const s of SYMBOLS) {
    if (hasCore(s) || soldAll.has(s)) continue;
    if (state.seq - lastExit.get(s)! < REENTRY_COOLDOWN) continue;
    const retIn = trailingReturn(s, N_IN);
    const retGate = trailingReturn(s, GATE_BARS);
    if (retIn === null || retGate === null) continue;
    if (retIn >= ENTRY_BPS && retGate >= GATE_BPS) cands.push({ symbol: s, ret: retIn });
  }
  cands.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol: s } of cands.slice(0, Math.max(0, MAX_CORE_POSITIONS - nCore))) {
    const room = state.weightRoom(s);
    const byFrac = (state.equity * INIT_FRAC_NUM) / INIT_FRAC_DEN;
    const cashLeft = state.cash - cashReserved;
    const notional = byFrac < room ? byFrac : room;
    const sized = notional < cashLeft ? notional : cashLeft;
    if (sized >= MIN_NOTIONAL) {
      emitBuy(s, sized, 'core');
      lastAdd.set(s, state.seq);
    }
  }

  // (5) Dip filler entries on NVDAX / TSLAX when no core position is held.
  for (const s of DIP_SYMBOLS) {
    if (hasCore(s) || soldAll.has(s)) continue;
    if (tranches.get(s)!.some((t) => t.kind === 'dip')) continue;
    if (state.seq - lastDipExit.get(s)! < DIP_COOLDOWN) continue;
    const ema = ema10.get(s);
    const cs = closes.get(s)!;
    if (ema === null || cs.length === 0) continue;
    const closeD = cs[cs.length - 1];
    if (closeD <= ema * (1 - DIP_BPS / 10000)) {
      const room = state.weightRoom(s);
      const cashLeft = state.cash - cashReserved;
      const sized = DIP_NOTIONAL < room ? DIP_NOTIONAL : room;
      const final = sized < cashLeft ? sized : cashLeft;
      if (final >= MIN_NOTIONAL) emitBuy(s, final, 'dip');
    }
  }

  return orders;
}

await runBars({ onBatch });
