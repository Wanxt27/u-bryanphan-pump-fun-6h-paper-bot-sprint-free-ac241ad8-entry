# PatientSurge — Pump.fun 6H Paper Bot Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Wanxt27/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/badge.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Wanxt27/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Wanxt27/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Entry for [Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) — a deterministic paper-trading bot on the `pumpfun-replay/v2` harness, starting from 10 SOL paper money. No clock, no randomness, no environment reads: every decision is a pure function of harness state plus the current batch, so the two grading executions produce byte-identical action logs.

## Strategy — "PatientSurge"

Breadth over bravado. A coin is bought at most once, and only after its last 40 trades show a broad, patient crowd:

- **40-trade window** with **≥ 22 distinct buying users**
- **Buy SOL ≥ 1.3× sell SOL** over the window
- **Price change across the window within [−10%, +40%]**
- **Real quote reserves ≥ 8 SOL**, curve not complete
- **Stake = min(0.15 SOL, 1% of real quote reserves)**; skip if below 0.01 SOL
- At most 5 open positions, at most 16 orders per reply; buy slippage 3000 bps

A coin is decided exactly once — the first batch where its 40-trade window is full. If it fails the test, it is never revisited.

Exits are checked every batch for every held position (mark price from the batch's marks, falling back to the curve's latest reserves):

- **Take-profit:** mark ≥ 1.40× blended entry unit cost → sell all
- **Stop-loss:** mark ≤ 0.88× entry → sell all
- **Trailing stop:** once the peak mark reaches 1.15× entry, sell all if the mark falls to 0.92× the peak

Sell slippage 500 bps; sells always cover the full held token amount.

## Dev result (honest)

Graded locally with the kit CLI (`grade-local --driver process`, dev window):

| Run | Price band | Net PnL | Round trips | Distinct mints | Max drawdown | Compliant |
| --- | --- | --- | --- | --- | --- | --- |
| 1 (spec as written) | [−4%, +15%] | +0.1467 SOL | 5 | 5 | 0.0055 | **No** — only 5 coins pass the filter, below the 20-coin guardrail |
| 2 (one tuning pass) | [−10%, +40%] | **+0.1893 SOL** | 26 | 26 | 0.0163 | **Yes** |
| 3 (repeat of run 2) | [−10%, +40%] | +0.1893 SOL | 26 | 26 | 0.0163 | **Yes** |

Run 2 and run 3 are byte-identical: action-log hash `cdada4d90812fe397116dd7976fa9f47a735bb1b16caba3e04f01300ee3c66c3` in both. Win rate 42.3% (26 round trips, 52 fills). 90% bootstrap interval over coins: [−0.0722, +0.4900] SOL. Net PnL at 2× fees: +0.1024 SOL.

**Why the band was widened:** on the dev window the spec's [−4%, +15%] band admits only 5 of 354 coins that reach 40 trades (the median 40-trade move is +40%), so the entry could never meet the 20-coin guardrail. Widening the band to [−10%, +40%] was the single change of the tuning pass; every other threshold is as specified.

**Stress test (20 rebuilt copies of the dev window):** median −0.18 SOL, p10 −0.45 SOL, p90 +0.01 SOL; 17 of 20 copies lost money; the dev score sits above all 20 copies. The top 3 coins make 47.0% of the dev gains (net PnL without them: −0.0194 SOL). Read plainly: the dev profit does not generalize across rebuilt windows — it leans on this window's own coins. The final 6-hour window is a different draw; this entry is a reasonable free shot at the $2 top-3, not a reliable money-maker.

## Run

The grader runs `node /bot/main.ts` (Node 22, TypeScript directly, stdlib only). `vendor/makefun-bot.ts` is a byte-identical copy of the kit SDK `sdk/ts/makefun-bot.ts`.
