# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/95xp4qk8y5-code/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/95xp4qk8y5-code/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Causal cross-sectional trading bot for tokenized US stocks and ETFs (`NVDAX`, `QQQX`, `SPYX`, `TSLAX`) on Solana Raydium CLMM pools (`agent-fun/bars-replay/v1`), combining cross-asset leader-to-laggard propagation, macro-uptrend pullback continuation, efficiency-gated compression breakouts, idiosyncratic DEX shock reversion, and staggered TWAP execution.

## Architecture

- **Bipower Variation (`BPV`) & Volatility-Envelope Cost Gate**: Blends Barndorff-Nielsen & Shephard Bipower Variation with EWMA variance to estimate jump-robust 1-minute volatility and skips flat pools whose 60-minute volatility envelope cannot clear live round-trip fees, slippage, and pool impact.
- **Cross-Sectional Equity Alpha Channels**:
  1. **Leader-to-Laggard Propagation**: Detects asynchronous Raydium pool updates when high-activity leaders surge alongside positive universe breadth (`Z_20`, `Z_60`) while correlated peers lag behind implied catch-up value.
  2. **Macro-Uptrend Pullback Continuation**: Accumulates stabilized pullbacks inside confirmed `EMA_60 > EMA_180` bull regimes with positive `60m/120m` cross-sectional breadth.
  3. **High-Envelope Early Compression Breakout**: Captures early session range breakouts filtered by Kaufman Efficiency Ratio (`ER_30`), UTC US market-session quality, and an anti-chase cap.
  4. **Idiosyncratic DEX Shock Reversion**: Snipes localized single-pool sell swaps when the `QQQX + SPYX` ETF composite remains firm.
- **Pool-Depth-Aware Staggered TWAP & Risk Controls**: Executes entries across 5 consecutive 1-minute slices and exits across 4 slices to reduce quadratic constant-product `BarsPool` impact (`a / D`), paired with an asymmetric chandelier profit-locking trail and portfolio drawdown scaling.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=qh7nvfpg&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
