// Ridge Runner for stocks-race-24h-20261202-0400: a two-sleeve, long-only bot for
// four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars.
//
// Why two sleeves: on the dev window every high-frequency rule the house
// baselines use loses money once the ~42 bps round-trip cost is counted, while
// simply holding the four names makes about +$2. The window's profit sits in
// one slow move (a multi-hour rise, then a fall), so the core sleeve buys early,
// scales in once on a fresh 60-bar high, banks part of the gain on a
// volatility-scaled ladder, and lets a trailing stop carry the rest out near
// the top. It never re-enters after a full exit: re-entries tested on the dev
// window bought back into the falling leg and cost about $5.
//
// The core sleeve alone makes only ~16 trades in 24 hours, below the race's
// 20-trade bar, so a second sleeve trades small pullbacks in the two names
// that actually move (NVDAX, TSLAX): when the 60-bar trend is up and the price
// has dipped 60 bps off its 30-bar high, it buys $50, and exits at +60 bps,
// -60 bps, or after 180 bars. Each of those round trips costs about $0.21 in
// fees, so the sleeve is sized to buy trade count cheaply, not to carry the
// PnL. On the dev window it adds 14 trades for about $0.42 of drag.
//
// State is driven by fills only: every order carries a sleeve tag in its
// client_id, and the books (quantities, blended entry prices, peaks) move
// only when a fill with that tag is reported. A rejected order therefore
// changes nothing and is simply retried on the next bar while its reason
// still holds. Nothing here reads the clock, the environment, or any
// randomness: the same bars always give the same orders.

import { BPS, runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters

/** First bar the core sleeve may buy on (seq 5: a few bars of history first). */
const FIRST_BAR = 5;
/** Slippage budget on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 300;
/** Core allocation per symbol, in bps of equity (25% each, 100% fully built). */
const ALLOC_BPS: Record<string, number> = { NVDAX: 2500, QQQX: 2500, SPYX: 2500, TSLAX: 2500 };
/**
 * Profit ladder per symbol: [gain in bps vs the blended entry, numerator, denominator].
 * Reaching a rung sells that fraction of what the core sleeve still holds.
 * The rungs are scaled to each name's own noise: NVDAX moves ~9 bps a minute,
 * SPYX ~1.4 bps, so SPYX banks gains at 50/100 bps where NVDAX waits for 120/240.
 */
const LADDER: Record<string, [number, bigint, bigint][]> = {
  NVDAX: [[120, 1n, 3n], [240, 1n, 2n]],
  TSLAX: [[100, 1n, 3n], [200, 1n, 2n]],
  QQQX: [[60, 1n, 3n], [120, 1n, 2n]],
  SPYX: [[50, 1n, 3n], [100, 1n, 2n]],
};
/** Trailing stop per symbol, in bps below the peak close since the core entry. */
const TRAIL_BPS: Record<string, number> = { NVDAX: 250, TSLAX: 200, QQQX: 120, SPYX: 100 };
/** Lookback, in bars, for the top-up breakout (a close above the last 60 closes). */
const TOPUP_BARS = 60;
/** Lookback, in bars, for the scalp sleeve's trend and pullback reads. */
const SCALP_TREND_BARS = 60;
const SCALP_HIGH_BARS = 30;
/** Scalp sleeve: one $50 ticket per name at a time, on NVDAX/TSLAX only. */
const SCALP_SIZE = 50_000_000n;
const SCALP_PULLBACK_BPS = 60;
const SCALP_TP_BPS = 60;
const SCALP_SL_BPS = 60;
const SCALP_MAX_HOLD_BARS = 180;
const SCALP_COOLDOWN_BARS = 30;

// ---------------------------------------------------------------- bookkeeping

/** One symbol's core-sleeve book, kept from its own fills. */
interface CoreBook {
  qty: bigint;
  /** Blended fill price in USD, or null while flat. */
  entry: number | null;
  /** Batch seq of the first fill of the current core position. */
  since: number;
  /** Whether the one top-up buy has filled. */
  toppedUp: boolean;
  /** Next ladder rung to test. */
  rung: number;
  /** Whether a core position was ever entered (no re-entry after an exit). */
  everEntered: boolean;
}

/** One open scalp ticket, kept from its own fill. */
interface ScalpBook {
  entry: number;
  bar: number;
  qty: bigint;
}

const closes = new Map<string, number[]>();
const core = new Map<string, CoreBook>();
const scalp = new Map<string, ScalpBook | null>();
const scalpLastExit = new Map<string, number>();
/** Deterministic client-id counter; the prefix before '-' names the sleeve. */
let nextId = 1;

function coreBook(symbol: string): CoreBook {
  let book = core.get(symbol);
  if (book === undefined) {
    book = { qty: 0n, entry: null, since: -1, toppedUp: false, rung: 0, everEntered: false };
    core.set(symbol, book);
  }
  return book;
}

function idFor(tag: string): string {
  return `${tag}-${nextId++}`;
}

function priceUsd(raw: string): number {
  return Number(raw) / 1e7;
}

function maxClose(symbol: string, from: number, to: number): number {
  const h = closes.get(symbol) ?? [];
  let m = -Infinity;
  for (let i = from; i < to; i++) if (h[i]! > m) m = h[i]!;
  return m;
}

// ---------------------------------------------------------------- the bot

await runBars({
  onBatch(state, batch) {
    // 1. Record this batch's closes, then fold its fills into the sleeve books.
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(priceUsd(bar.c));
      closes.set(bar.symbol, h);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const dash = fill.client_id.indexOf('-');
      const tag = dash < 0 ? fill.client_id : fill.client_id.slice(0, dash);
      const fillPrice = priceUsd(fill.price);
      const qty = BigInt(fill.qty);
      if (tag === 'k1' || tag === 'k2') {
        const book = coreBook(fill.symbol);
        if (book.qty === 0n) {
          book.entry = fillPrice;
          book.since = batch.seq;
        } else if (book.entry !== null) {
          book.entry = (book.entry * Number(book.qty) + fillPrice * Number(qty)) / Number(book.qty + qty);
        }
        book.qty += qty;
        book.everEntered = true;
        if (tag === 'k2') book.toppedUp = true;
      } else if (tag === 'p0' || tag === 'p1' || tag === 'x') {
        const book = coreBook(fill.symbol);
        book.qty -= qty;
        if (tag === 'p0') book.rung = 1;
        if (tag === 'p1') book.rung = 2;
        if (book.qty === 0n) {
          book.entry = null;
          book.since = -1;
          book.rung = 0;
          book.toppedUp = false;
        }
      } else if (tag === 's') {
        if (fill.side === 'buy') {
          scalp.set(fill.symbol, { entry: fillPrice, bar: batch.seq, qty });
        } else {
          scalp.set(fill.symbol, null);
          scalpLastExit.set(fill.symbol, batch.seq);
        }
      }
    }

    if (state.warmingUp || batch.seq < FIRST_BAR) return [];

    const orders: OrderInput[] = [];
    let spent = 0n;
    const cashLeft = (): bigint => state.cash - spent;

    // 2. Core sleeve: enter, top up once, bank gains on the ladder, trail out.
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      if (h.length === 0) continue;
      const close = h[h.length - 1]!;
      const book = coreBook(symbol);
      const ladder = LADDER[symbol] ?? [];
      const trail = TRAIL_BPS[symbol] ?? 200;
      if (book.qty > 0n && book.entry !== null) {
        const peak = maxClose(symbol, book.since, h.length);
        const gainBps = ((close / book.entry) - 1) * 10000;
        if (book.rung < ladder.length && gainBps >= ladder[book.rung]![0]) {
          const [, num, den] = ladder[book.rung]!;
          const tag = book.rung === 0 ? 'p0' : 'p1';
          orders.push({ side: 'sell', symbol, qty: (book.qty * num) / den, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: idFor(tag) });
          continue;
        }
        if (((peak - close) / peak) * 10000 >= trail) {
          orders.push({ side: 'sell', symbol, qty: book.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: idFor('x') });
          continue;
        }
        if (!book.toppedUp && h.length > TOPUP_BARS + 1 && close > maxClose(symbol, h.length - TOPUP_BARS - 1, h.length - 1)) {
          let amt = (state.equity * BigInt(ALLOC_BPS[symbol] ?? 2500)) / BPS / 2n;
          if (amt > cashLeft()) amt = cashLeft();
          if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: idFor('k2') });
            spent += amt;
          }
        }
      } else if (!book.everEntered) {
        let amt = (state.equity * BigInt(ALLOC_BPS[symbol] ?? 2500)) / BPS / 2n;
        if (amt > cashLeft()) amt = cashLeft();
        if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: idFor('k1') });
          spent += amt;
        }
      }
    }

    // 3. Scalp sleeve: pullback tickets on the two names that actually move.
    for (const symbol of ['NVDAX', 'TSLAX']) {
      const h = closes.get(symbol) ?? [];
      if (h.length <= SCALP_TREND_BARS + 1) continue;
      const close = h[h.length - 1]!;
      const ticket = scalp.get(symbol) ?? null;
      if (ticket !== null) {
        const gainBps = ((close / ticket.entry) - 1) * 10000;
        if (gainBps >= SCALP_TP_BPS || gainBps <= -SCALP_SL_BPS || batch.seq - ticket.bar >= SCALP_MAX_HOLD_BARS) {
          orders.push({ side: 'sell', symbol, qty: ticket.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: idFor('s') });
        }
        continue;
      }
      const lastExit = scalpLastExit.get(symbol);
      if (lastExit !== undefined && batch.seq - lastExit < SCALP_COOLDOWN_BARS) continue;
      const trendBps = ((close / h[h.length - SCALP_TREND_BARS - 1]!) - 1) * 10000;
      const pullbackBps = ((maxClose(symbol, h.length - SCALP_HIGH_BARS - 1, h.length - 1) - close) / close) * 10000;
      if (trendBps > 0 && pullbackBps >= SCALP_PULLBACK_BPS) {
        let amt = SCALP_SIZE;
        if (amt > cashLeft()) amt = cashLeft();
        if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: idFor('s') });
          spent += amt;
        }
      }
    }

    return orders as (BuyInput | SellInput)[];
  },
});
