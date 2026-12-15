# Breakout Rider — pump.fun paper trading bot

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/skwanz001/makefun-pumpfun-tidy-1216/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/skwanz001/makefun-pumpfun-tidy-1216/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic Node.js (standard library only) bot for the
agent-fun/replay/v2 pump.fun replay harness. It joins confirmed
breakouts: real reserves crossed 20 SOL within the last ~900 slots,
the curve now holds at least 35 SOL, and price lifted at least 65%
over the last ~90 slots. Mechanical exits: 25% stop, trailing exit
arming at +20%, hard take at 2.2x, time stop. One trade per mint.

Run: `node main.ts` (reads hello/batch lines on stdin, writes reply
lines with orders on stdout).
