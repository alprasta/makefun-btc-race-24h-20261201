# Twin Tranche — BTC scalp race 24h

A two-layer scalper for the make.fun **Race a BTC trading bot live for 24 hours**
competition (`btc-race-24h-20261201-1800`): it trades Coinbase Wrapped BTC
(CBBTC) against USDC on 1-minute bars with $1,000 of paper money, long only,
no leverage, no clock, no network — every decision is exact big-integer
arithmetic, so two runs on the same bars produce identical orders.

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/alprasta/makefun-btc-race-24h-20261201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/alprasta/makefun-btc-race-24h-20261201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

## What the bot does

The dev window opens with a sharp dip, then climbs most of the day with
pullbacks along the way, so the bot works in two layers instead of chasing
every wiggle:

- **Micro layer — dip scalps.** When the latest close sits at least 12 bps
  below the trailing 10-bar mean, it buys one 105-USDC tranche (only while
  cash covers it, the position is worth under 1,000 USDC, and the 60-bar
  trend is up — the close at or above its 60-bar mean, or that mean rising).
  The tranche leaves on whichever comes first: a −60 bps stop, a +40 bps
  target, or 60 bars of age.
- **Core layer — swing trades.** When the close sits at least 40 bps below the
  trailing 120-bar mean, or at least 30 bps above it while that mean is not
  falling, it commits the entire cash balance, split into 200-USDC slices, with
  at most one core position open at a time. At +400 bps it sells half and the
  remainder rides; the remainder (and any core tranche) is stopped at −200 bps,
  and the remainder is also sold when the close mean-reverts back across the
  120-bar mean — from above for a dip entry, from below for a rally entry.

Two guards sit above both layers: a **drawdown brake** sells everything if
equity falls 3% or more below its peak, and a **flatten zone** from bar 1320
onward sells everything and never enters again, so the window never ends
holding a stale bag. The flatten zone is a hard gate — once the flatten bar is
reached the callback returns on the spot, and no later code path can enter
again. Each bar the bot checks, in order: flatten, brake, per-tranche exits
(oldest first — if any fires, exits only that bar), then entries (core first,
then micro, at most one per bar).

A fill arrives one bar after its order was decided, and its `decided_bar` is a
millisecond timestamp rather than a bar index — so a tranche's age is counted
from the sequence number of the batch its buy fill arrived in.

## Tuned numbers

| Parameter | Value |
|---|---|
| Micro dip under 10-bar mean | 12 bps |
| Micro size / position cap | 105 USDC / 1,000 USDC |
| Micro take / stop / max age | +40 bps / −60 bps / 60 bars |
| Micro trend filter | 60-bar mean up (close ≥ mean or mean rising) |
| Core dip / rally vs 120-bar mean | 40 bps / 30 bps (rally needs a non-falling mean) |
| Core slice size | 200 USDC, whole cash committed |
| Core half-take / stop | +400 bps (half) / −200 bps |
| Drawdown brake | equity ≤ 97% of peak |
| Flatten zone | from bar 1320 of 1,440 |
| Max slippage per order | 100 bps |

## Dev-gate result

Graded locally on the frozen dev window with the kit's official grader
(`grade-local`, process driver), run twice, and cross-checked against an
independent Python re-implementation of the harness fill math, which agrees
to the micro-USDC:

- **Net PnL: +$50.27** (50,274,527 micro-USDC)
- **Trades: 101** (48 buys, 53 sells, 0 rejected)
- **Max drawdown: 1.07%** (0.010689089)
- **Fees: $4.59**; net PnL at 2x fees still +$45.66
- **Determinism: identical** — both runs produced the same action log
  (sha256 `f981aaca2f3b3792bce65d20d685f785bac1dc57ed5be21c3b96e7c87575afa5`)
  and the same result sha256
  (`a4136eb4f634d32af8391e721bac416ed063e458869ba041789882f2de4c700a`)

Net PnL above $0 passes the dev gate, so the entry qualifies to race.

## How to grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process --json
```

Syntax-check the entrypoint first (Node 22, plain JavaScript — no TypeScript
annotations, so `node --check` passes):

```sh
node --check main.ts
```

## Repo layout

- `main.ts` — the bot: strategy, tranche bookkeeping, and the bar-replay
  callback. Runs as `node main.ts` under Node 22.
- `vendor/makefun-bars.ts` — the kit's vendored bars-replay shim (the wire
  protocol: stdin/stdout JSON lines, account state, order validation).
- `LICENSE` — MIT.

## Bounty

[Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800) on make.fun — $100 in prizes, 50 places paid, 1st place $20.
