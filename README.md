# makefun-pump-dec17b

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/QLJolly/makefun-pump-dec17b/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/QLJolly/makefun-pump-dec17b/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint (Dec 17) on make.fun. On the dev window, staking real size on early momentum loses once fees and fill latency are priced in, and bundled coins that reach deep reserve in seconds through a few huge wallets gap to near zero in one sell. So this bot refuses concentrated coins (largest net-long wallet over 22% of real reserve), enters three breadth cohorts — extreme breadth (280+ distinct buyers), deep reserve (40–65 SOL with 100+ buyers) and cheap breadth (60+ buyers, 4–14 SOL reserve) — with small probe stakes only, and pyramids to full tier size (0.18–0.7 SOL) only after a coin rises at least 12% on still-positive flow. Tiny 0.011 SOL pacing probes keep the distinct-coin count on pace for the 20-coin guardrail. Exits are mechanical: a −10% stop before confirmation, near-breakeven after it, half off at +35%, a trailing give-back, creator-dump and flow-fade exits, and a time stop. It never rebuys a coin and never averages down. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=qjsvexkp&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
