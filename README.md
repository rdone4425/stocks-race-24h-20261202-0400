# Stocks 24h race bot — stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/rdone4425/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/rdone4425/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A tokenized-stock trading bot for the [make.fun stocks 24-hour race](https://make.fun/bounty/stocks-race-24h-20261202-0400)
($100 USDC, 50 places, 1st $20). It trades four xStocks — NVDAX, QQQX, SPYX,
TSLAX — against USDC on 1-minute on-chain bars with $1,000 of paper money.
Long only, no leverage, no shorts.

## Strategy: ride the slow move, bank it in tranches, buy trade count cheap

The dev window (2026-12-01 04:00 UTC → 2026-12-02 04:00 UTC, 1,440 bars) is
almost flat overall — the four names end +0.15% / +0.51% / +0.22% / +1.33% —
but it holds one slow move: NVDAX +2.6% and TSLAX +1.9% over hours 06–12,
then a fall into the close. Buy-and-hold of the four names nets only +$1.96,
and every high-frequency rule tested (Donchian breakouts, EMA crosses,
RSI/Bollinger, ADX momentum, the house momentum baseline) loses $13–$65
after the ~42 bps round-trip cost. So the bot does two things:

1. **Core sleeve — buy early, scale in once, bank the move in tranches.**
   At bar 5 it buys half of each name's 25% allocation ($125 each); when a
   name closes above its 60-bar high it tops up the other half ($125).
   Gains are banked on a volatility-scaled ladder (a third at the first
   rung, half of the rest at the second), and whatever is left rides a
   trailing stop below the peak close. The rungs and stops are scaled to
   each name's own noise — NVDAX moves ~9 bps a minute, SPYX ~1.4 bps —
   so SPYX banks at 50/100 bps where NVDAX waits for 120/240. After a
   full core exit the name is **not** re-entered: re-entries tested on
   the dev window bought back into the falling leg and cost ~$5.
2. **Scalp sleeve — small pullback tickets that buy trade count.**
   The core alone makes ~16 trades in 24 hours, below the race's 20-trade
   bar. On NVDAX/TSLAX only, when the 60-bar trend is up and the price
   has dipped 60 bps off its 30-bar high, the bot buys $50 and exits at
   +60 bps, −60 bps, or after 180 bars. A round trip costs ~$0.21, so
   the sleeve adds 14 trades for about $0.42 of drag on the dev window.

State is driven by fills only: every order carries a sleeve tag in its
client_id (`k1`/`k2` core entries, `p0`/`p1` ladder sells, `x` trailing
sells, `s` scalp orders), and the books — quantities, blended entry
prices, peaks — move only when a fill with that tag is reported. A
rejected order changes nothing and is retried on the next bar while its
reason still holds.

## Parameters

| Parameter | Value |
|---|---|
| Core allocation | 25% of equity per symbol (100% fully built) |
| Core tranche 1 | 50% of allocation at bar 5 |
| Core tranche 2 (top-up) | 50% of allocation on a close above the 60-bar high, once |
| Profit ladder (gain bps, fraction) | NVDAX (120, ⅓), (240, ½); TSLAX (100, ⅓), (200, ½); QQQX (60, ⅓), (120, ½); SPYX (50, ⅓), (100, ½) |
| Trailing stop (bps below peak) | NVDAX 250; TSLAX 200; QQQX 120; SPYX 100 |
| Core re-entry after full exit | none |
| Scalp (NVDAX/TSLAX only) | $50; pullback ≥ 60 bps off 30-bar high with 60-bar return > 0; exit +60 / −60 bps or 180 bars; 30-bar cooldown |
| Max slippage per order | 300 bps |
| Orders per reply | at most 6 |
| Client ids | `k1-N`, `k2-N`, `p0-N`, `p1-N`, `x-N`, `s-N` (deterministic, unique) |

No randomness, no wall clock, no environment reads, no network, no files
outside the repository. Two runs on the same bars produce byte-identical
action logs (verified: two official `grade-local` runs share the same
`action_log_sha256`).

## Backtest (official `grade-local`, dev window, Node 22.23.5)

| Metric | Value |
|---|---|
| Net PnL | **+$8.840717** (> $0, dev gate passes) |
| Return | +0.88% |
| Trades | 30 (race bar is 20) |
| Max drawdown | 0.48% (race bar is 25%) |
| Fees | $2.707731 |
| Rejected orders | 0 |
| Net PnL at 2x fees | +$6.128490 |
| Win rate | 83.3% |
| 90% bootstrap interval of net PnL | +$3.81 to +$14.58 |
| Per symbol PnL | NVDAX +$3.72 (15 trades), TSLAX +$3.62 (8), QQQX +$1.44 (4), SPYX +$0.06 (3) |

Reference points on the same window (official grades): buy-and-hold
+$1.96 (4 trades); house momentum −$36.40; EMA-cross −$64.77;
RSI-Bollinger −$31.87; ADX-momentum −$54.51.

Sub-window check (same strategy, each 6-hour block standalone with $1,000):
0–6 h −$1.34 (8 trades), 6–12 h +$2.33 (20), 12–18 h −$4.81 (8),
18–24 h −$11.85 (8). The profit comes from the one rising block; in a
falling block the bot loses a little less than buy-and-hold on the same
stretch, because the trailing stops exit near the peak.

## Run it

```sh
# From the kit directory, with the kit's Node 22:
NODE_USE_ENV_PROXY=1 node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process --json
```

`main.ts` runs under Node 22 type stripping (erasable TypeScript only,
standard library plus the vendored SDK shim in `vendor/`). The shim is a
byte-identical copy of the kit's `sdk/makefun-bars.ts`.

## Known risks

- **The edge is one slow move.** If the race window has no multi-hour
  trend, the core sleeve earns roughly buy-and-hold minus costs, and the
  scalp sleeve drags ~$0.40. On a falling day like the dev window's
  second half the bot can lose ~$13 — slightly less than buy-and-hold,
  but still a loss.
- **The dev window is a single 24-hour sample.** All parameters were
  chosen on it; the trailing stops and ladder rungs are deliberately
  round, volatility-scaled numbers rather than fitted optima, but the
  strategy has still only ever been tested on this one day.
- **QQQX/SPYX barely move.** Their whole daily range is ~100 bps, so
  their ladder rungs and stops fire rarely; they mostly ride to the
  end-of-window flatten. Their contribution on dev is +$1.44 / +$0.06.
- **Trade count depends on the scalp sleeve.** If the race day is
  quieter than dev (fewer 60 bps pullbacks on NVDAX/TSLAX), the total
  could fall toward the core's ~16 trades and miss the 20-trade bar.
  The scalp triggers need real pullbacks; it cannot be forced.
- **No re-entry** means a second up-move later in the race day, after
  the core has trailed out, is missed entirely.
