// btc-race-4h-20261202-1000: a two-book cbBTC/USDC scalper for
// agent-fun/bars-replay/v1.
//
// Design (built from this edition's dev window statistics — the 24 hours
// ending at the 2026-12-02T10:00:00Z opening — not from any baseline):
// this window fell -207.9 bps end to end, and its 1-minute cbBTC bars are
// livelier than the previous edition's (sd ~6.7 bps, mean |return|
// ~4.0 bps, only ~11% of bars flat), while a full-size round trip still
// costs ~26-44 bps in fee + slippage + pool impact, so blind 1-minute
// scalping cannot pay. What this dev window does show:
//   - 15-bar rallies revert hard: after a 15-bar rise over +60 bps the
//     next 15 bars fall ~31 bps on average.
//   - Deep 15-bar dips bounce: after a 15-bar fall beyond -50 bps the
//     next 15 bars rise ~18 bps on average. So the money is in buying
//     deep dips and selling into strong rallies, not in chasing ticks.
//   - The window's R15 never exceeded +137.6 bps and its median 15-bar
//     mean |1-bar return| is ~3.4 bps — both facts size the exit and
//     volatility parameters below (see the revision note on
//     RALLY_EXIT_BPS and MAX_SLICE_VOL_BPS).
//   - Trade count is a guardrail (>= 20 filled orders on the 240-bar race
//     window), and the cheapest legal trade is a $100+ leg (~15 bps
//     friction). So a second, small book churns $110 slices on the weak
//     but real deep-dip bounce edge (R5 < -35 bps -> +24.0 bps average
//     over the next 10 bars in this window; shallow dips do not pay the
//     slice's friction), and a rate pacer tops the
//     count up to ~1 trade per 10 bars, which guarantees >= 20 race
//     trades with margin.
//
// The three books, one position (long only, max 1 open position):
//   CORE (~$880): flat until a deep 15-bar dip (R15 < -50 bps), then buys.
//     Sells the whole core when the 15-bar rally gets extreme (see
//     RALLY_EXIT_BPS). After an exit it re-arms only once R15 recovers
//     above -10 bps, so it never re-buys into the same falling knife or
//     the same blow-off top.
//   FLEX (~$110): buys on a 5-bar dip (R5 < -12 bps), sells on +25 bps take
//     profit, -35 bps stop, 30-bar timeout, or a 5-bar overbought print
//     (R5 > +20 bps, which also trims the slice when the core is holding).
//   PACER (~$110, its own slice): counts FILLED orders only. If fills fall
//     behind 1 per 10 bars it buys its own $110 slice (preferring flat/down
//     bars, forced when far behind) and holds it for a small mean-reversion
//     exit: +10 bps take profit, -35 bps stop, 20-bar timeout, or a pace exit
//     that cuts a non-profitable hold short once the fill count falls
//     further behind. If it has no cash it sells a $110 slice of the core
//     instead and buys it back the next bar.
//     Both flex-signal and pacer buys are volatility-gated both ways:
//     skipped while the mean |1-bar return| of the last 15 bars is under
//     2 bps (a dead market's expected move is ~0 while the round trip
//     still pays ~13 bps of friction) or over the slice cap (violent bars
//     make small-slice exits unreliable). The forced pacer catch-up
//     (veryBehind) ignores both gates, so the trade-count guardrail can
//     never starve.
//
// Sizing guards: a partial sell is always sized to be worth >= $105 at the
// latest close (the $100 minimum notional plus margin), so it is never
// rejected below_min_notional; a flex buy is min($110, cash) so a slow cash
// bleed can never deadlock the slot. Every order caps slippage at 100 bps.
//
// Determinism: all state comes from the bars and fills the harness sends;
// float64 IEEE arithmetic on closes only; no clock, no environment, no
// unseeded randomness. Two runs on the same window produce identical orders.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

/**
 * Core book: up to this many USDC (whole dollars).
 * Revision (round 3): halved from $880 to $440. The core's dip edge in
 * this window is real but thin (R15 < -50 bps -> only ~+3.5 bps average
 * over the next 60 bars) and the window is a -208 bps downtrend, so a
 * near-full-size core converts a thin edge into the bot's largest loss
 * source (round 1-2 grades: exposure ~0.79, net -$25 to -$28). Half
 * size keeps the dip capture while capping the downtrend bleed.
 */
const CORE_SIZE_USDC = 440;
/**
 * Core buys on a 15-bar log return below -ENTRY_DIP_BPS.
 * Revision (round 4): raised from 50 to 80 bps, and the core gains a
 * hard stop (CORE_SL_BPS). Rounds 1-3 all lost money the same way: the
 * core bought ordinary -50 bps dips in a -208 bps downtrend and rode
 * them down (this window's R15 reached -102 bps, and the average
 * forward return after a -50 dip is only ~+3.5 bps over 60 bars). Only
 * capitulation-grade dips (< -80 bps) are rare enough to be selective,
 * and the stop caps the loss when even those keep falling.
 */
const ENTRY_DIP_BPS = 80;
/** Core hard stop: exit everything this many bps below the entry fill. */
const CORE_SL_BPS = 70;
/**
 * Core sells everything on a 15-bar log return above +RALLY_EXIT_BPS.
 * Revision for this edition (round 2, after grade round 1 lost money):
 * lowered from +150 to +60 bps. In this edition's dev window R15 peaked
 * at only +137.6 bps, so a +150 exit could never fire, and the measured
 * reversion already starts at +60: after a 15-bar rise over +60 bps the
 * next 15 bars fall ~31 bps on average. Round 1's +120 exit still left
 * the core riding a -208 bps downtrend window for a net loss, so the
 * core now sells into the first strong rally instead of holding out for
 * a blow-off top that this market does not produce.
 */
const RALLY_EXIT_BPS = 60;
/** After a core exit, re-arm only once R15 recovers above -REARM_BPS. */
const REARM_BPS = 10;

/** Flex book: this many USDC a slice (whole dollars). */
const FLEX_SIZE_USDC = 110;
/**
 * Flex buys on a 5-bar log return below -FLEX_DIP_BPS.
 * Revision for this edition (rounds 2 and 4): raised from 12 to 25 and
 * then to 35 bps. At the old -12 threshold this window's average 10-bar
 * forward return after a 5-bar dip is only ~+4.4 bps — under the ~13 bps
 * a $110 round trip pays in friction, so shallow-dip churn bleeds. At
 * -25 bps the same forward return is ~+13.0 bps and at -35 bps ~+24.0
 * bps: only deep, fast dips carry enough bounce to pay for the slice,
 * and round 3's grade showed even -25 was not selective enough in this
 * downtrend. The pacer still guarantees the trade-count guardrail on
 * its own, so the flex book can afford to be selective.
 */
const FLEX_DIP_BPS = 35;
/** Flex take-profit / stop-loss, in bps from its fill price. */
const FLEX_TP_BPS = 25;
const FLEX_SL_BPS = 35;
/** Flex sells after this many bars at the latest. */
const FLEX_TIMEOUT_BARS = 30;
/** Flex slice is trimmed when the 5-bar return exceeds +FLEX_SELL_A_BPS. */
const FLEX_SELL_A_BPS = 20;

/** Volatility gate: mean |1-bar log return| (bps) over the last VOL_WINDOW_BARS bars. */
const VOL_WINDOW_BARS = 15;
/**
 * Flex and pacer buys are skipped while the market is deader than this.
 * A $110 round trip pays ~13 bps of fee + slippage + impact while a dead
 * market's expected next-bar move is ~0, so buying into flat bars is a
 * certain bleed. The pacer's forced catch-up (veryBehind) ignores the
 * gate, so the trade-count guardrail can never starve.
 */
const MIN_VOL_BPS = 2;
/**
 * Slice volatility cap: flex-signal and pacer buys are also skipped while
 * the market is more violent than this — except a veryBehind pacer buy,
 * which is forced so the trade-count guardrail can never starve.
 * Revision for this edition: raised from 3.2 to 5.0 bps. This window is
 * structurally livelier (median 15-bar mean |1-bar return| ~3.4 bps,
 * 75th percentile ~4.7 bps), so the old 3.2 cap would have vetoed the
 * majority of slice buys and starved both the flex edge and the pacer;
 * 5.0 keeps the veto for genuinely violent stretches (above the ~75th
 * percentile) while letting normal bars trade.
 */
const MAX_SLICE_VOL_BPS = 5.0;

/**
 * Pacer slice: take-profit / stop-loss, in bps from its fill price.
 * Revision (round 3): TP raised from +10 to +20 bps. A $110 round trip
 * pays ~13 bps of friction, so the old +10 TP locked in a small loss
 * even when it hit; +20 clears friction with margin.
 */
const PACER_TP_BPS = 20;
const PACER_SL_BPS = 35;
/** Pacer slice sells after this many bars at the latest. */
const PACER_TIMEOUT_BARS = 20;
/**
 * Pacer pace exit: a non-profitable pacer hold is cut once it has been
 * held at least this many bars and the fill count is more than
 * PACER_PACE_EXIT_SLACK trades behind pace.
 */
const PACER_PACE_EXIT_MIN_HOLD = 3;
const PACER_PACE_EXIT_SLACK = 2;

/** Pacer: one filled trade per PACER_RATE_BARS bars of window. */
const PACER_RATE_BARS = 10;
/**
 * Revision (round 3): the pacer stands down once this many orders have
 * filled in total. The >= 20-trade guardrail binds on the 240-bar race
 * window; pacing 1-per-10 reaches 22 fills by about bar 200 of any
 * window, so on the 1,440-bar dev window the old uncapped pacer churned
 * ~140 fills and its friction was the largest single loss in rounds 1-2
 * (fees $7.56-$9.11, net negative despite the signal books). Capping the
 * pacer at 22 lifetime fills keeps the guardrail guaranteed with margin
 * and stops the bleed; core and flex signals keep trading after it.
 */
const PACER_FILL_CAP = 22;
/** A partial sell must be worth at least this (micro-USDC) at the close. */
const MIN_SELL_VALUE = 105_000_000n;
/** One USDC in quote units. */
const ONE_USDC = 1_000_000n;

/** 15/5-bar log return in bps over the closes seen so far. */
function logReturnBps(closes: number[], k: number, lookback: number): number {
  if (k < lookback) return 0;
  return Math.log(closes[k] / closes[k - lookback]) * 10_000;
}

/** Mean absolute 1-bar log return in bps over the last `window` bars. */
function meanAbsRet1Bps(closes: number[], k: number, window: number): number {
  if (k < 1) return 0;
  const m = Math.min(window, k);
  let s = 0;
  for (let i = k - m + 1; i <= k; i++) s += Math.abs(Math.log(closes[i] / closes[i - 1]) * 10_000);
  return s / m;
}

let seq = 0;
let filledTrades = 0;
let lastFillBar = -1e9;
let coreQty = 0n;
let coreEntryPrice = 0n;
let flexQty = 0n;
let flexEntryPrice = 0n;
let flexEntryBar = -1;
let pacerQty = 0n;
let pacerEntryPrice = 0n;
let pacerEntryBar = -1;
let coreArmed = true;
const closes: number[] = [];

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
    }
    const k = closes.length - 1;
    if (k < 0) return [];

    // Fold the fills of the previous batch's orders into the three books.
    // client_id prefixes attribute every fill: c* core buy, f* flex buy,
    // p* pacer buy, cx* core sell, fx* flex sell, px* pacer sell.
    // Rejected fills change nothing.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      filledTrades++;
      lastFillBar = k;
      const id = f.client_id;
      const qty = BigInt(f.qty);
      if (id.startsWith('c') && f.side === 'buy') {
        coreQty += qty;
        coreEntryPrice = BigInt(f.price);
      }
      else if (id.startsWith('f') && f.side === 'buy') {
        flexQty += qty;
        flexEntryPrice = BigInt(f.price);
        flexEntryBar = k;
      } else if (id.startsWith('p') && f.side === 'buy') {
        pacerQty += qty;
        pacerEntryPrice = BigInt(f.price);
        pacerEntryBar = k;
      } else if (id.startsWith('cx') && f.side === 'sell') coreQty -= qty;
      else if (id.startsWith('fx') && f.side === 'sell') flexQty -= qty;
      else if (id.startsWith('px') && f.side === 'sell') pacerQty -= qty;
    }

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : BigInt(held.qty);
    if (qty === 0n) {
      coreQty = 0n;
      coreEntryPrice = 0n;
      flexQty = 0n;
      flexEntryBar = -1;
      pacerQty = 0n;
      pacerEntryBar = -1;
    }
    const posVal = Number(state.value(SYMBOL, qty));
    const close = closes[k];
    const r5 = logReturnBps(closes, k, 5);
    const r15 = logReturnBps(closes, k, 15);
    const valOf = (q: bigint): number => Number(state.value(SYMBOL, q));
    const qtyFor = (qTot: bigint, targetVal: number): bigint => {
      if (qTot === 0n || posVal <= 0) return 0n;
      const q = (qTot * BigInt(Math.round(targetVal)) + BigInt(Math.round(posVal)) - 1n) / BigInt(Math.round(posVal));
      return q > qTot ? qTot : q;
    };

    // Re-arm the core once the 15-bar return has recovered.
    if (coreQty === 0n && !coreArmed && r15 > -REARM_BPS) coreArmed = true;

    if (state.warmingUp) return [];

    // 1. Core exit: the whole core on an extreme 15-bar rally, or the
    // hard stop when the dip keeps falling through the entry price.
    const coreStop = coreQty > 0n && coreEntryPrice > 0n && (Number(BigInt(close) - coreEntryPrice) / Number(coreEntryPrice)) * 10_000 <= -CORE_SL_BPS;
    if (coreQty > 0n && (r15 > RALLY_EXIT_BPS || coreStop)) {
      coreArmed = false;
      return [{ side: 'sell', symbol: SYMBOL, qty: coreQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `cx${++seq}` } satisfies SellInput];
    }

    // 2. Flex exit: take-profit / stop-loss / timeout / overbought.
    if (flexQty > 0n && flexEntryPrice > 0n) {
      const pnlBps = (Number(BigInt(close) - flexEntryPrice) / Number(flexEntryPrice)) * 10_000;
      const heldBars = k - flexEntryBar;
      const exits = pnlBps >= FLEX_TP_BPS || pnlBps <= -FLEX_SL_BPS || heldBars >= FLEX_TIMEOUT_BARS || r5 > FLEX_SELL_A_BPS;
      if (exits) {
        // Never send a partial sell the market would refuse for size: wait
        // for the slice to recover instead of retrying a rejected order.
        if (valOf(flexQty) < Number(MIN_SELL_VALUE) && flexQty < qty) return [];
        return [{ side: 'sell', symbol: SYMBOL, qty: flexQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `fx${++seq}` } satisfies SellInput];
      }
    }

    // 2b. Pacer exit: take-profit / stop-loss / timeout, or the pace exit
    // that cuts a non-profitable hold short when the fill count falls
    // further behind pace, so the trade-count guardrail can never starve.
    if (pacerQty > 0n && pacerEntryPrice > 0n) {
      const pnlBps = (Number(BigInt(close) - pacerEntryPrice) / Number(pacerEntryPrice)) * 10_000;
      const heldBars = k - pacerEntryBar;
      const paceExit =
        heldBars >= PACER_PACE_EXIT_MIN_HOLD && filledTrades < k / PACER_RATE_BARS - PACER_PACE_EXIT_SLACK && pnlBps <= 0;
      const exits = paceExit || pnlBps >= PACER_TP_BPS || pnlBps <= -PACER_SL_BPS || heldBars >= PACER_TIMEOUT_BARS;
      if (exits) {
        if (valOf(pacerQty) < Number(MIN_SELL_VALUE) && pacerQty < qty) return [];
        return [{ side: 'sell', symbol: SYMBOL, qty: pacerQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `px${++seq}` } satisfies SellInput];
      }
    }

    // 3. Core entry: a deep 15-bar dip, once armed, keeping the flex reserve.
    if (coreQty === 0n) {
      if (k >= 15 && coreArmed && r15 < -ENTRY_DIP_BPS) {
        const size = Math.min(CORE_SIZE_USDC, Number(state.cash / ONE_USDC) - FLEX_SIZE_USDC);
        if (size >= 100) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: BigInt(size) * ONE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${++seq}` } satisfies BuyInput];
        }
      }
    }

    // 4. Flex buy: on a 5-bar dip only (the pacer is its own slice now).
    // Volatility-gated both ways: in a dead market the expected move is
    // ~0 while the round trip still pays its friction, and in a violent
    // market small-slice exits are unreliable, so skip both extremes.
    const behind = filledTrades < PACER_FILL_CAP && filledTrades < k / PACER_RATE_BARS - 1;
    const veryBehind = k - lastFillBar >= PACER_RATE_BARS + 6;
    const vol = meanAbsRet1Bps(closes, k, VOL_WINDOW_BARS);
    if (flexQty === 0n && state.cash >= 100_000_000n && posVal < 1000 * 1e6) {
      const buySize = state.cash >= BigInt(FLEX_SIZE_USDC) * ONE_USDC ? BigInt(FLEX_SIZE_USDC) * ONE_USDC : state.cash;
      if (r5 < -FLEX_DIP_BPS && vol >= MIN_VOL_BPS && vol <= MAX_SLICE_VOL_BPS) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: buySize, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `f${++seq}` } satisfies BuyInput];
      }
    }

    // 4b. Pacer buy: its own $110 slice when the fill count falls behind
    // pace, independent of the flex slice so a held flex slice can never
    // starve the count. Prefers flat/down bars; a veryBehind buy is
    // forced and waives both volatility gates.
    if (pacerQty === 0n && state.cash >= 100_000_000n && posVal < 1000 * 1e6) {
      if (behind && (r5 <= 0 || veryBehind) && (vol >= MIN_VOL_BPS || veryBehind) && (vol <= MAX_SLICE_VOL_BPS || veryBehind)) {
        const buySize = state.cash >= BigInt(FLEX_SIZE_USDC) * ONE_USDC ? BigInt(FLEX_SIZE_USDC) * ONE_USDC : state.cash;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: buySize, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `p${++seq}` } satisfies BuyInput];
      }
    }

    // 5. Pacer sell-first fallback: no cash for a flex buy, but the core is
    // big and the count is behind — sell a slice, buy it back next bar.
    if (behind && state.cash < 100_000_000n && coreQty > 0n && posVal > 600 * 1e6) {
      const q = qtyFor(coreQty, 110_000_000);
      if (q > 0n && valOf(q) >= 100_000_000) {
        return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `cx${++seq}` } satisfies SellInput];
      }
    }

    return [];
  },
});
