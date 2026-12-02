// Causal per-symbol market microstructure, Bipower Variation volatility, EMA, and position tracker.
// Uses erasable TypeScript only for Node 22 native execution (`node /bot/main.ts`).

import type { Bar } from '../vendor/makefun-bars.ts';

export type SignalMode = 'leadlag' | 'pullback' | 'breakout' | 'shock' | 'rebal';

export interface AssetTracker {
  readonly symbol: string;
  readonly closes: number[];
  readonly logPrices: number[];
  readonly absDiffs: number[];
  prevLogPrice: number | null;
  prevAbsRet: number;
  bpvVar: number;
  ewmaVar: number;
  ema20: number | null;
  ema60: number | null;
  ema180: number | null;
  depthUsdc: number;
  // Active position execution & risk tracking
  mode: SignalMode | null;
  entrySeq: number;
  entryPrice: number;
  peakPrice: number;
  slicesFilled: number;
  exitingSlicesLeft: number;
  lastSliceSeq: number;
  cooldownUntil: number;
}

const MAX_PRICE_HISTORY = 360;
const MAX_DIFF_HISTORY = 240;
const INITIAL_SIGMA_1M = 0.00025;
const HALF_PI = 1.5707963267948966;

export function createAssetTracker(symbol: string): AssetTracker {
  const v0 = INITIAL_SIGMA_1M * INITIAL_SIGMA_1M;
  return {
    symbol,
    closes: [],
    logPrices: [],
    absDiffs: [],
    prevLogPrice: null,
    prevAbsRet: 0,
    bpvVar: v0,
    ewmaVar: v0,
    ema20: null,
    ema60: null,
    ema180: null,
    depthUsdc: 900_000,
    mode: null,
    entrySeq: -999,
    entryPrice: 0,
    peakPrice: 0,
    slicesFilled: 0,
    exitingSlicesLeft: 0,
    lastSliceSeq: -999,
    cooldownUntil: -1,
  };
}

/** Fold one closed 1-minute bar into the symbol's causal indicator series. */
export function updateAssetFromBar(st: AssetTracker, bar: Bar): void {
  const c = Number(bar.c);
  const safeClose = c > 1 ? c : 1;
  const lp = Math.log(safeClose);

  st.closes.push(safeClose);
  if (st.closes.length > MAX_PRICE_HISTORY) st.closes.shift();

  if (st.prevLogPrice !== null) {
    const r = lp - st.prevLogPrice;
    const ar = Math.abs(r);
    st.absDiffs.push(ar);
    if (st.absDiffs.length > MAX_DIFF_HISTORY) st.absDiffs.shift();

    // Barndorff-Nielsen & Shephard Bipower Variation (jump-robust diffusive variance)
    const bpv = HALF_PI * ar * st.prevAbsRet;
    const alpha = 1 / 50;
    st.bpvVar = (1 - alpha) * st.bpvVar + alpha * bpv;
    st.ewmaVar = (1 - alpha) * st.ewmaVar + alpha * (r * r);
    st.prevAbsRet = ar;
  }
  st.prevLogPrice = lp;
  st.logPrices.push(lp);
  if (st.logPrices.length > MAX_PRICE_HISTORY) st.logPrices.shift();

  if (st.ema20 === null || st.ema60 === null || st.ema180 === null) {
    st.ema20 = safeClose;
    st.ema60 = safeClose;
    st.ema180 = safeClose;
  } else {
    st.ema20 += (2 / 21) * (safeClose - st.ema20);
    st.ema60 += (2 / 61) * (safeClose - st.ema60);
    st.ema180 += (2 / 181) * (safeClose - st.ema180);
  }

  // Effective constant-product pool depth across hops in USDC: D = 1 / sum(1 / D_hop)
  if (bar.c_depth.length > 0) {
    let invSum = 0;
    for (const dRaw of bar.c_depth) {
      const dUsdc = Number(dRaw) / 1_000_000;
      invSum += 1 / Math.max(1, dUsdc);
    }
    if (invSum > 0) st.depthUsdc = 1 / invSum;
  }
}

/** Reset position lifecycle metadata once a symbol is flat in `state.positions`. */
export function resetFlatPosition(st: AssetTracker): void {
  st.mode = null;
  st.slicesFilled = 0;
  st.exitingSlicesLeft = 0;
}

/** Log return over trailing `k` bars (`0` when insufficient history). */
export function logReturn(st: AssetTracker, k: number): number {
  const n = st.logPrices.length;
  if (n < 2) return 0;
  const idx = Math.max(0, n - 1 - k);
  return st.logPrices[n - 1]! - st.logPrices[idx]!;
}

/** Kaufman Efficiency Ratio over trailing `k` bars (`|net move| / sum(|bar moves|)`). */
export function efficiencyRatio(st: AssetTracker, k: number): number {
  const nLp = st.logPrices.length;
  const nAd = st.absDiffs.length;
  if (nLp <= k || nAd < k) return 0;
  const net = Math.abs(st.logPrices[nLp - 1]! - st.logPrices[nLp - 1 - k]!);
  let path = 0;
  for (let i = nAd - k; i < nAd; i++) path += st.absDiffs[i]!;
  return path > 1e-12 ? net / path : 0;
}

/** Jump-robust 1-minute volatility estimate blending Bipower Variation and EWMA variance. */
export function sigma1m(st: AssetTracker): number {
  const blended = 0.65 * st.bpvVar + 0.35 * st.ewmaVar;
  return Math.max(0.00004, Math.sqrt(Math.max(0, blended)));
}

/** Maximum close over the slice `[closes.length - startBack, closes.length - endTrim)`. */
export function windowMaxClose(st: AssetTracker, startBack: number, endTrim = 0): number {
  const n = st.closes.length;
  const hi = Math.max(0, n - endTrim);
  const lo = Math.max(0, hi - startBack);
  let m = st.closes[lo] ?? 0;
  for (let i = lo + 1; i < hi; i++) {
    const v = st.closes[i]!;
    if (v > m) m = v;
  }
  return m;
}
