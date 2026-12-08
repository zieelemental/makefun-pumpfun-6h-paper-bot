# Pump.fun 6H Paper Bot Sprint — entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zieelemental/makefun-pumpfun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zieelemental/makefun-pumpfun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Entry for the Make.fun bounty **"Pump.fun 6H Paper Bot Sprint: Free Entry,
Top 3 Win"** (`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`, $2
pool, top 3 net PnL share $1.00 / $0.60 / $0.40). Paper money only — no real
funds, no network, no shorts, no leverage.

## Run it

```sh
node main.ts
```

The bot reads replay market events on stdin (agent-fun/replay/v2 harness)
and trades paper money. Node 22+, no dependencies, deterministic.

## The idea

Most new pump.fun curves die flat, but the ones that run show it
immediately — several distinct buyers, steady net SOL inflow, a modest
run-up off the create price — and the 2-slot fill latency punishes anyone
who buys the spike itself. So this bot buys **young and small, before the
move, and exits fast**:

- **Entry (one buy per coin, 0.10 SOL max, capped at 1% of real reserve):**
  coin age ≤ 60 slots since `CreateEvent`, ≥ 5 distinct non-creator buyers,
  ≥ 6 buy trades, net inflow ≥ 1 SOL, price run-up from create price
  between 1.0x and **1.42x** (the key filter — never chase a vertical),
  real SOL reserve 2–60 SOL, creator has not sold, creator's own buy in
  the create slot ≤ 2.5 SOL, no single early sell ≥ 1 SOL.
- **No pyramiding.** One buy per coin; adds tested worse on the dev window.
- **Exits:** first take-profit at **+10%** sells **75%** of the position
  and lets the rest ride with a near-breakeven stop (−5% of remaining
  cost); full exit at +35%; hard stop −15%; trailing stop −12% once up
  15%; max hold 150 slots unless up ≥ 20%; exit at once on creator sell,
  a single sell ≥ 2 SOL, net flow < −2 SOL over 30 slots, or 300 slots
  with no trade.
- **Guardrail pacing:** if fewer than 20 distinct coins are traded after
  2h of block time, entry loosens (≥ 3 buyers, ≥ 0.5 SOL net, run-up cap
  1.8x, reserve floor 2 SOL) so the 20-coin minimum stays in reach on a
  quiet 6-hour final window.

Pure function of the batch stream: no clock, no randomness, no I/O.

## Files

- `main.ts` — entry point (grader runs `node /bot/main.ts`).
- `strategy.ts` — the strategy (original work, written for this bounty).
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored byte for
  byte (excluded from authorship counts by the kit's own rule).
- `tools/sweep.ts` — dev-only sweep driver: runs the strategy in-process
  against the real house replay engine on the full dev window and on each
  6h slice. The bot never imports it.
- `LICENSE` — MIT.

## Local backtest (dev window, 24h, 1,222 coins)

Graded locally with the real house engine (`sim/engine.ts`) and scorer
(`sim/metrics.ts`) from the kit, seed `phaseSeed(bundle, 'dev', dataset)`:

```
net +0.093154 SOL   fills 209   coins 89   trips 89   wins 38 (43%)
max drawdown 0.48%  rejected 1   failed txs 3
90% CI [-0.019 SOL, +0.220 SOL]   sharpe 0.26 (hourly)
at 2x fees -0.024799 SOL
determinism: OK identical (two runs, 63,369 replies each, byte for byte)
```

Per 6-hour slice (same engine, block-time slices of the dev window):

| slice | net PnL | coins |
| --- | --- | --- |
| 0 | +0.035 SOL | 27 |
| 1 | −0.012 SOL | 26 |
| 2 | +0.087 SOL | 32 |
| 3 | +0.006 SOL | 23 |

Median slice +0.020 SOL, worst slice −0.012 SOL — every slice clears the
20-coin guardrail with room to spare.

For comparison on the same window: the kit's equal-weight baseline
**−0.019 SOL** (only 5 coins — non-compliant, it never sells and caps at
5 open positions), hold-cash 0 SOL, momentum pilot **−9.39 SOL**, sniper
pilot **−0.49 SOL** (pilot figures as reported in the earlier
pumpfun-bot-sprint entry's README).

Parameter choice: ~40 configurations were swept (stake, run-up cap,
take-profit, stop, trail, hold time, reserve floor, entry strictness).
The chosen set sits in a flat region — stake 0.08–0.12 SOL and reserve
floor 2–2.5 SOL all land within ~0.002 SOL of each other on the full
window — rather than at a single sharp optimum.

## Honest caveats

- The edge is small and regime-dependent: the PnL is concentrated in a
  handful of runners (top 3 coins contribute +0.089 SOL of the +0.093
  total; net ex-top-3 is +0.004 SOL). One 6h slice loses −0.012 SOL.
  The final 6h window is fresh data and could land on either side; the
  90% bootstrap interval straddles zero.
- Fee-sensitive: at 2× fees the same run is −0.025 SOL. The small stakes
  keep drawdown tiny (0.48%) but also cap the upside.
- Nothing here tunes against the final tape — it does not exist yet.
  Parameters were chosen on the dev window, preferring flat regions over
  the single best cell.

---

<sub>Entered on [make.fun](https://make.fun/?ref=yxvetxp5&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
