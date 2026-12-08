# pump-paper-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Theizsst/pump-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Theizsst/pump-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Disiplin is a deterministic paper-trading bot for the pump.fun 6-hour replay that treats the guardrails as the objective: round trips of at least 0.01 SOL on at least 20 coins, drawdown at most 50%, and a finish above zero. It trades rarely and small, because on bonding curves the fees (about 1.25% per side, plus a fee on every order sent) punish activity: a curve must be mature and liquid, with accelerating net inflow from several distinct buyers, its price near the window high, and a tape dense enough for stop lines to track, before one small position opens. Exits are mechanical (hard stop, trailing stop, flow fade, time limit), tiny probe round trips on the deepest curves bank the 20-coin guardrail early, and a two-line drawdown brake stops new entries, then closes everything, long before the 50% line can be reached. On the kit's 24-hour calibration window it finishes within a few hundredths of a SOL of break-even with drawdown under 1%, where the house momentum pilot loses most of its stack.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=theizsst&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
