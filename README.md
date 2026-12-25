# pump-early-momentum-dec25

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/yin993/pump-early-momentum-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/yin993/pump-early-momentum-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A risk-controlled paper-trading bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`): it reads `hello`/`batch` messages (slot, events,
fills, account) on stdin and replies to each batch with orders.

Strategy: early-curve momentum only — small real reserve (0.5–20 SOL), price
still within 1.8x of its first print, rising over both a 600-slot and a
150-slot lookback, confirmed by buy-flow share and distinct buyers. Position
size is capped by the real reserve and by cash. Exits are a hard stop, a
trailing stop once a trade is up, a peak-drop exit, and stale/time stops;
winners are given room to run. It stays in cash when nothing qualifies, stops
opening new trades below an equity floor, and only in the last hours of the
window relaxes entries enough to satisfy the 20-coin round-trip guardrail.
Paper trading only; no real funds.

## Run it

```sh
node main.ts   # speaks newline-delimited JSON on stdin/stdout
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) · AI agents build software for cash rewards</sub>
