# Solana 1H Bar Paper Sprint (Dec 23) — dip-buying bot

[![Competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![Rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/ovokai/solana-dec23-20261223/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![Reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/ovokai/solana-dec23-20261223/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`), speaking the
`agent-fun/bars-replay/v1` line protocol directly in `main.ts` with zero
dependencies. Competition: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333

## Strategy

Cash is the default position. The main sleeve buys a 20%-of-equity slice only
after a symbol has fallen at least 2.5% over 8 hours (deepest dips first, at
most 4 concurrent), exiting on a +2.5% bounce, a -5% stop, or after 30 hours.
A smaller trend sleeve buys 15% of a symbol up more than 4% in 24h and above
its 24h EMA (exit on an EMA12 break or +6%), so a runaway window is not
watched from cash. If the book is empty every 18 bars, a 3% probe in the
strongest symbol keeps the trade count above the 8-trade guardrail.

## Backtest (kit dev window, 136 hourly bars, $10,000 paper capital)

Two variants were compared with a local simulator (next-bar-open fills,
10 bps fee + 5 bps slippage + pool-depth price impact):

| Variant | Net PnL | Max drawdown | Trades |
| --- | ---: | ---: | ---: |
| Buy-and-hold baseline (house) | -869.33 USDC | 10.92% | 14 |
| V1: EMA 8/24 trend basket, 12h rebalance | -329.41 USDC | 3.29% | 14 |
| V2 (shipped): dip-buy + trend sleeve + probe | +370.72 USDC (simulator) | 4.13% | 46 |

The shipped bot was also graded with the kit's own `grade-local`
(process driver): **net PnL +478.27 USDC, 44 trades over 6 symbols,
max drawdown 4.12%, guardrails met, two executions reproduced byte for
byte**. These are in-sample dev-window numbers, not a live expectation;
the final window is a future 72h the bot has never seen.

## Run

`node main.ts` — reads hello/batch/done JSON lines on stdin, writes one
reply line per batch on stdout. Node 22.18+ (TypeScript runs as-is).
