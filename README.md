# Rizkijack/pumpfun-pulse-trader

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Rizkijack/pumpfun-pulse-trader/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Rizkijack/pumpfun-pulse-trader/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A paper-trading bot for the pump.fun bonding-curve replay: it reads each slot's trades, enters
only while a curve shows broad and accelerating buy pressure (many distinct buyers, net SOL
inflow, rising but not stretched price), and exits on a hard stop, a trailing stop, a take
profit, a flow reversal or a time limit. A tiny probe lane keeps a pace of 0.01 SOL round trips
so the run always ends with round trips on at least 20 coins. Deterministic: it never reads the
clock, the environment or `Math.random`.

## Run it

```sh
node main.ts
```

`main.ts` reads the harness's `agent-fun/replay/v2` stream on stdin and writes one JSON reply per
batch on stdout. The vendored shim in `vendor/makefun-bot.ts` is the kit's SDK, byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?ref=37kydg3g&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
