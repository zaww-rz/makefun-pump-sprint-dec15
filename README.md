# Dip-Pyramid Door-Exit — Pump.fun 6H Paper Sprint (Dec 15)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zaww-rz/makefun-pump-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zaww-rz/makefun-pump-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
(`pumpfun-replay/v2`, ranked by net PnL on a forward 6-hour window).
Paper money only; no real funds are traded.

## Strategy

Only the top 10 bots that clear the guardrails (a >=0.01 SOL round trip on
>=20 mints, max drawdown <=50%, net PnL > 0) are paid, so this bot buys a
right tail instead of optimising expected PnL:

- **Main lane (max 3 concurrent):** enter coins whose real reserves are
  still small (3-25 SOL, so graduation can still multiply price) while
  broad net inflow persists (unique buyers, buy/sell balance, shallow dip
  off the peak), buying the full size cap (1% of real reserve per batch).
  Pyramid winners only (position already up >=12% at curve-exit value) on
  a cooldown up to 2.5 SOL per mint / 7.5 SOL total; never average down.
  New main risk halts if equity drawdown approaches the 50% guardrail.
- **Door exits:** hard stop at -22% of cost, inflow-reversal exit,
  trailing exit off the peak curve-exit value (fees included, never spot
  mark-to-market), 60% take-profit at 3x cost, and a time stop. Exits are
  retried after rejected/failed fills until they land.
- **Qualification lane:** minimum-size round trips on liquid coins until
  24 mints are qualified, banking the 20-mint guardrail early and cheaply.
- Buying stops at 5.4h and everything exits by 5.85h of the 6-hour window.

Deterministic: no clock, no randomness, no network; decisions use only
past events. Fees (95+30 bps per side + 105,000 lamports per order) are
counted in every exit-value estimate.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the types). The bot
speaks the `agent-fun/replay/v2` hello/batch/orders protocol on stdin/stdout
through the vendored shim in `vendor/makefun-bot.ts` (byte-identical copy
of the kit SDK). `node test.mjs` runs the offline protocol tests.
