// Cross-Sectional Tokenized Equity Alpha Bot for NVDAX, QQQX, SPYX, and TSLAX (agent-fun/bars-replay/v1).
// Speaks newline-delimited JSON (`hello`, 1-minute `batch` bars, `orders` replies) via vendor/makefun-bars.ts.

import { runBars } from './vendor/makefun-bars.ts';
import { createAssetTracker, type AssetTracker } from './src/indicators.ts';
import { DEFAULT_CONFIG } from './src/signals.ts';
import { PortfolioExecutor } from './src/execution.ts';

let executor: PortfolioExecutor | null = null;

await runBars({
  onHello(state) {
    // Deterministic symbol order matching `hello.symbols`
    const trackers = new Map<string, AssetTracker>();
    for (const sym of state.hello.symbols) {
      trackers.set(sym.symbol, createAssetTracker(sym.symbol));
    }
    executor = new PortfolioExecutor(DEFAULT_CONFIG, trackers, state.equity);
  },

  onBatch(state, batch) {
    if (executor === null) return [];
    return executor.stepBatch(state, batch);
  },

  onDone() {
    executor = null;
  },
});
