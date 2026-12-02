# btc-race-20261202 — two-book cbBTC/USDC scalper

[![make.fun · btc-race-4h-20261202-1000](https://make.fun/badge/btc-race-4h-20261202-1000.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261202-1000/memelljk/btc-race-20261202/rank.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261202-1000/memelljk/btc-race-20261202/reward.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)

Bounty page: https://make.fun/bounty/btc-race-4h-20261202-1000

A bot for the make.fun **BTC scalp race** (`btc-race-4h-20261202-1000`, $100):
paper-money trading of cbBTC/USDC on 1-minute bars, ranked by net PnL on a
4-hour race window (3 Dec 18:15 → 22:15 WITA). Long only, $1,000 USDC start.
It races only if it made money on the 24-hour dev window, and it must make
at least 20 trades on the race window with max drawdown ≤ 25%.

## Why this shape

This edition's dev window (the 24 hours ending at the opening, 2 Dec
18:00 WITA) fell −207.9 bps end to end, and its own statistics rule out
naive 1-minute scalping:

- 1-minute log returns are livelier than the previous edition's
  (sd ≈ 6.7 bps, mean |return| ≈ 4.0 bps, only ~11% of bars flat), while
  a full-size round trip still costs ~26–44 bps in fee (4 bps) +
  slippage (2 bps) + pool impact. Chasing ticks cannot pay.
- 15-bar rallies revert hard: after a 15-bar rise over +60 bps the next
  15 bars fall ~31 bps on average.
- Deep 15-bar dips bounce: after a 15-bar fall beyond −50 bps the next
  15 bars rise ~18 bps on average. The money is in buying deep dips and
  selling into strong rallies.

So the bot runs three books inside one long-only position:

- **Core (~$440):** flat until a capitulation-grade 15-bar dip
  (`R15 < −80` bps), then buys. Sells the whole core on a strong 15-bar
  rally (`R15 > +60` bps — the reversion in this window already starts
  at +60: the next 15 bars fall ~31 bps on average after such a print)
  or on a hard stop 70 bps below its entry fill. After an exit it
  re-arms only once `R15` recovers above −10 bps, so it never re-buys
  into the same falling knife or blow-off top.
- **Flex (~$110 slices):** buys on a deep 5-bar dip (`R5 < −35` bps),
  sells on +25 bps take-profit, −35 bps stop, a 30-bar timeout, or a
  5-bar overbought print (`R5 > +20` bps).
- **Pacer (~$110, its own slice):** counts *filled* orders only. If fills
  fall behind 1 per 10 bars it buys its own $110 slice (preferring
  flat/down bars, forced when far behind) and holds it for a small
  mean-reversion exit (+20 bps TP, −35 bps stop, 20-bar timeout, or a
  pace exit that cuts a non-profitable hold short). It stands down for
  good once 22 orders have filled in total — enough to guarantee the
  ≥20-trade guardrail on the 240-bar race window (reached by ~bar 200)
  without churning the 1,440-bar dev window. With no cash it sells a
  $110 slice of the core instead and buys it back the next bar.

Both flex-signal and pacer buys are volatility-gated both ways: skipped
while the mean |1-bar return| of the last 15 bars is under 2 bps (a dead
market's expected move is ~0 while the round trip still pays ~13 bps of
friction) or over 5.0 bps (raised from 3.2 this edition: this window's
median 15-bar volatility is ~3.4 bps, so the old cap would have vetoed
most slice buys; 5.0 sits above the ~75th percentile and still vetoes
genuinely violent stretches). The forced pacer catch-up ignores both
gates, so the trade-count guardrail can never starve.

Four revision rounds against this window's falling tape (see Local dev
grade) shrank the core, deepened both dip thresholds, capped the
pacer's lifetime fills and added the core stop — cutting the dev loss
from −$24.88 to −$1.83, almost all of the remainder being fees.

Sizing guards: a partial sell is always sized to be worth ≥ $105 at the
latest close (the $100 minimum notional plus margin), so it is never
rejected `below_min_notional`; a flex buy is `min($110, cash)` so a slow
cash bleed can never deadlock the slot. Every order caps slippage at
100 bps.

## Local dev grade (`--driver process`, this machine's Node)

Fresh grades on this edition's dev window (the 24 hours ending at the
opening, 2 Dec 18:00 WITA), four rounds as the bot was revised:

```
round 1  net PnL -$24.879312  trades 142  max DD 3.31%  reproduced: true
round 2  net PnL -$28.085917  trades 142  max DD 2.96%  reproduced: true
round 3  net PnL -$10.705410  trades  47  max DD 1.44%  reproduced: true
round 4  net PnL  -$1.834964  trades  32  max DD 0.50%  reproduced: true
         (-1,834,964 micro-USDC; fees $1.671608; exposure 0.089)
```

The final bot is close to break-even on this downtrend dev window
(gross trading loss only ~$0.16; the rest of the -$1.83 is fees), but it
does **not** clear the dev gate (net PnL > 0) on this window. The full
round-4 grade JSON is kept with the build records of this edition.

## Reproduce

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

## Files

- `main.ts` — the bot (Node 22 type-stripping, erasable syntax only).
- `vendor/makefun-bars.ts` — byte-identical copy of this edition's kit SDK
  shim (`sdk/makefun-bars.ts`, sha256 `9677370b…5c8`).

## Determinism

All state comes from the bars and fills the harness sends; float64 IEEE
arithmetic on closes only. No clock, no environment, no unseeded
randomness. Two runs on the same window produce identical orders
(verified by `grade-local`: `l1.reproduced: true`).
