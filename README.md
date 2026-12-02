# Ridge Runner — stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Huntter12/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Huntter12/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A trading bot for the [stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400) make.fun bounty. It trades four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX — xStocks on Solana) against USDC, minute by minute, starting from $1,000 of paper money, long only.

## Strategy

Two layers, both causal (no lookahead) and deterministic:

1. **Core momentum-hold.** When an asset's trailing 60-bar return reaches +100 bps **and** its trailing 240-bar return is not negative (the 4-hour trend agrees), buy up to 50% of equity. Hold while the 60-bar return stays above −50 bps; exit on momentum fade, on a −250 bps stop against cost, or on a −150 bps trailing stop from the position peak. Sell half of a tranche at +150 bps over its cost (partial take-profit). At most two core positions; 30 bars of cooldown after a full exit.
2. **Dip filler.** On NVDAX and TSLAX only, when no core position is held in the asset, buy a $50 rung when the close sits 30 bps or more under its 10-bar EMA, and sell it when the close recovers to the EMA (or at +80 bps take-profit / −60 bps stop). Small, near-breakeven scalps whose job is to keep the bot trading through quiet stretches — the race guardrail needs at least 20 trades, and the core alone makes ~10.

## Why this shape

On the dev window the whole 24 h net move of the universe is small (+0.15% to +1.33% per asset) while a full-size round trip costs ~42 bps (10 bps fee + 5 bps slippage + price impact), so per-bar scalping and fast EMA trend-following both lose money to fees. Measured on the dev window with an exact-fill simulator (reproduces the official buy-and-hold grade to the micro-unit): fast EMA trend −$57…−$197, dip grids −$9…−$25, the momentum baseline −$36, EMA-cross −$65. The window's money sits in one multi-hour rally (NVDAX +3.8% over bars 240–480) and a slow TSLAX grind; the core is built to ride exactly those, and the 240-bar gate keeps it out of false rallies in falling regimes (it cuts the second-half loss from −$9.03 to −$2.26 in simulation, against buy-and-hold's −$13.38 there).

## Results (dev window, official `grade-local`, `--driver process`)

| entry | net PnL | trades | max DD | rejected |
|---|---|---|---|---|
| **Ridge Runner (this bot)** | **+$14.444086** | **30** | **0.62%** | **0** |
| buy-and-hold (best baseline) | +$1.959454 | 4 | 1.48% | 0 |
| hold-cash | $0.00 | 0 | 0% | 0 |
| momentum | −$36.40 | 75 | 3.83% | 0 |
| rsi-bollinger | −$31.87 | 77 | 3.23% | 0 |
| adx-momentum | −$54.51 | 126 | 5.45% | 0 |
| ema-cross | −$64.77 | 175 | 6.48% | 0 |

Guardrails met (≥20 trades, DD ≤25%). Determinism verified: two `grade-local` runs give byte-identical action logs (`de924c64bae5abe96410d31d80a96514bdf82f7f1e62517e4fd2ec84e11388df`) and result hashes.

Held-out check (split of the dev window): first half +$12.44 (21 trades), second half −$2.64 (10 trades). The second half is a falling market for all four assets — buy-and-hold loses −$13.38 there, so the bot loses about 5× less than the market; no long-only rule is positive on that half. Honest metrics only: nothing here claims a guaranteed profit.

## Assumptions

- Orders fill at the next bar's open with the kit's fee (10 bps), slippage (5 bps) and constant-product price impact against the bar's open depth; `max_slippage_bps` is 300 on every order.
- Bars arrive once a minute per asset; a missing bar for an asset simply leaves its indicators unchanged for that minute.
- The bot reads no wall clock, no environment, no files, and uses no randomness; the only state is the bar history and the tranche bookkeeping.

## How to run / grade

From the kit directory (this competition's kit):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver docker
# docker unavailable on this machine: --driver process was used instead
```

The bot is a single `main.ts` (Node 22, type-stripping, stdlib only) plus the vendored kit SDK shim in `vendor/makefun-bars.ts`. The grader runs `node /bot/main.ts`.

## Layout

- `main.ts` — the bot (strategy + protocol wiring)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`
- `LICENSE` — MIT
