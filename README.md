[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/szh1113/pump-bot-sprint/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/szh1113/pump-bot-sprint/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

# VWAP-Cross Rider — a pump.fun paper-trading bot

A trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2). It trades
paper SOL on a replay of pump.fun chain data: no real money, no network, deterministic.

**Strategy.** A fresh coin's early buyers set a volume-weighted average price (VWAP).
When the live price climbs back above that average with real buying behind it, the
bot buys a small stake (0.12 SOL), then exits in stages: half at +50%, the rest at
+150% or on a 20% trailing stop, with a −35% stop-loss and a 3000-slot max hold.
One entry per coin. If the tape runs thin, the entry bar relaxes in two steps so the
bot keeps trading toward the 20-coin round-trip guardrail instead of sitting on cash.

**Run.** The grader runs `node /bot/main.ts` (Node 22, stdlib only). The bot speaks
the replay protocol on stdin/stdout through the vendored shim `vendor/makefun-bot.ts`
(a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`).
