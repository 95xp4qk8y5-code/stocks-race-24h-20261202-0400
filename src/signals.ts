// Cross-sectional breadth factor, ETF composite anchor, cost gate, and 4-channel alpha scoring.

import {
  efficiencyRatio,
  logReturn,
  sigma1m,
  windowMaxClose,
  type AssetTracker,
  type SignalMode,
} from './indicators.ts';

export interface StrategyConfig {
  readonly envCostMult: number;
  readonly standaloneBreakoutVolMult: number;
  readonly leadZThresh: number;
  readonly leadBreadth20: number;
  readonly leadBreadth60: number;
  readonly pullbackBreadth60: number;
  readonly pullbackBreadth120: number;
  readonly pullbackCostMult: number;
  readonly breakoutWindow: number;
  readonly breakoutMinEr: number;
  readonly breakoutBreadth15: number;
  readonly breakoutMaxRun45Bps: number;
  readonly shockZThresh: number;
  readonly minHoldBars: number;
  readonly trailArmBps: number;
  readonly trailMinGivebackBps: number;
  readonly trailGivebackFrac: number;
  readonly exitBreadth60: number;
  readonly hardStopBps: number;
  readonly entrySlices: number;
  readonly exitSlices: number;
  readonly fullPositionWeight: number;
  readonly maxConcurrentAlpha: number;
  readonly minTargetTrades: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  envCostMult: 1.15,
  standaloneBreakoutVolMult: 1.55,
  leadZThresh: 1.85,
  leadBreadth20: 0.68,
  leadBreadth60: 0.18,
  pullbackBreadth60: 0.45,
  pullbackBreadth120: 0.35,
  pullbackCostMult: 1.30,
  breakoutWindow: 45,
  breakoutMinEr: 0.34,
  breakoutBreadth15: 0.95,
  breakoutMaxRun45Bps: 95.0,
  shockZThresh: 2.65,
  minHoldBars: 50,
  trailArmBps: 95.0,
  trailMinGivebackBps: 40.0,
  trailGivebackFrac: 0.34,
  exitBreadth60: -0.25,
  hardStopBps: 125.0,
  entrySlices: 5,
  exitSlices: 4,
  fullPositionWeight: 0.475,
  maxConcurrentAlpha: 2,
  minTargetTrades: 22,
};

export interface MarketSnapshot {
  readonly b15: number;
  readonly b20: number;
  readonly b60: number;
  readonly b120: number;
  readonly etf15Bps: number;
  readonly leaderZ20: number;
  readonly leaderRet20Bps: number;
}

export interface AlphaCandidate {
  readonly symbol: string;
  readonly mode: SignalMode;
  readonly score: number;
}

/** Mean volatility-normalized return Z-score across all universe equities at horizon `k`. */
export function computeBreadthZ(trackers: ReadonlyMap<string, AssetTracker>, symbols: readonly string[], k: number): number {
  let sum = 0;
  let count = 0;
  for (const sym of symbols) {
    const st = trackers.get(sym);
    if (st === undefined || st.logPrices.length <= 10) continue;
    const effK = Math.min(k, st.logPrices.length - 1);
    if (effK <= 0) continue;
    const z = logReturn(st, effK) / (sigma1m(st) * Math.sqrt(effK));
    sum += z;
    count++;
  }
  return count > 0 ? sum / count : 0;
}

/** Build cross-sectional equity market snapshot from current bar history. */
export function buildMarketSnapshot(trackers: ReadonlyMap<string, AssetTracker>, symbols: readonly string[]): MarketSnapshot {
  const b15 = computeBreadthZ(trackers, symbols, 15);
  const b20 = computeBreadthZ(trackers, symbols, 20);
  const b60 = computeBreadthZ(trackers, symbols, 60);
  const b120 = computeBreadthZ(trackers, symbols, 120);

  let etf15Bps = 0;
  const qqq = trackers.get('QQQX');
  const spy = trackers.get('SPYX');
  if (qqq !== undefined && spy !== undefined && qqq.logPrices.length > 15 && spy.logPrices.length > 15) {
    etf15Bps = (0.65 * logReturn(qqq, 15) + 0.35 * logReturn(spy, 15)) * 10_000;
  }

  let leaderZ20 = -99;
  let leaderRet20Bps = 0;
  for (const sym of symbols) {
    const st = trackers.get(sym);
    if (st === undefined || st.logPrices.length <= 20) continue;
    const r20 = logReturn(st, 20);
    const z20 = r20 / (sigma1m(st) * Math.sqrt(20));
    if (z20 > leaderZ20) {
      leaderZ20 = z20;
      leaderRet20Bps = r20 * 10_000;
    }
  }

  return { b15, b20, b60, b120, etf15Bps, leaderZ20, leaderRet20Bps };
}

/** Estimated round-trip fee + modelled slippage + Raydium CLMM constant-product impact in bps. */
export function estimateRoundTripCostBps(st: AssetTracker, sliceUsdc: number, feeBps: number, slippageBps: number): number {
  const depth = Math.max(50_000, st.depthUsdc);
  const singleLegImpactBps = (sliceUsdc / depth) * 10_000;
  return 2 * feeBps + 2 * slippageBps + 2 * singleLegImpactBps;
}

/** Deterministic US 24/5 equity session quality multiplier from bar close timestamp `tMs`. */
export function sessionQualityMultiplier(tMs: number): number {
  const utcMinute = Math.floor(tMs / 60_000) % 1440;
  // Regular Trading Hours 14:30-21:00 UTC (870..1260) & Pre-Market 09:00-14:30 UTC (540..870)
  if (utcMinute >= 870 && utcMinute < 1260) return 1.06;
  if (utcMinute >= 540 && utcMinute < 870) return 1.03;
  // After-Hours 21:00-01:00 UTC
  if (utcMinute >= 1260 || utcMinute < 60) return 0.94;
  // Overnight 01:00-09:00 UTC: thinner underlying reference discovery
  return 0.90;
}

/** Evaluate all 4 orthogonal alpha channels for symbol `st` at batch `seq`. */
export function scoreAssetAlpha(
  st: AssetTracker,
  seq: number,
  tMs: number,
  mkt: MarketSnapshot,
  sliceUsdc: number,
  feeBps: number,
  slippageBps: number,
  cfg: StrategyConfig,
): AlphaCandidate | null {
  if (seq < st.cooldownUntil || st.exitingSlicesLeft > 0 || st.logPrices.length < 60 || st.closes.length < 60) {
    return null;
  }
  if (st.ema20 === null || st.ema60 === null || st.ema180 === null) return null;

  const n = st.closes.length;
  const c = st.closes[n - 1]!;
  const prevC = st.closes[n - 2]!;
  const s1 = sigma1m(st);
  const vol60Bps = s1 * Math.sqrt(60) * 10_000;
  const costBps = estimateRoundTripCostBps(st, sliceUsdc, feeBps, slippageBps);

  // Strict volatility-envelope hurdle: skip pools too flat to amortize round-trip friction
  if (vol60Bps < cfg.envCostMult * costBps) return null;

  const r15Bps = logReturn(st, 15) * 10_000;
  const r20Bps = logReturn(st, 20) * 10_000;
  const r45Bps = logReturn(st, 45) * 10_000;
  const z15 = (r15Bps / 10_000) / (s1 * Math.sqrt(15));
  const z20 = (r20Bps / 10_000) / (s1 * Math.sqrt(20));

  let bestScore = -999;
  let bestMode: SignalMode | null = null;

  // Channel 1: Cross-Asset Leader -> Laggard Propagation
  // High-activity leader surged on Raydium with broad universe confirmation while target pool lagged.
  if (
    mkt.leaderZ20 >= cfg.leadZThresh &&
    mkt.b20 >= cfg.leadBreadth20 &&
    mkt.b60 >= cfg.leadBreadth60 &&
    z20 < 0.55 * mkt.leaderZ20 &&
    z20 > -0.45 &&
    c >= st.ema60
  ) {
    const impliedCatchupBps = Math.max(
      (mkt.leaderZ20 - z20) * s1 * Math.sqrt(30) * 10_000,
      0.45 * mkt.leaderRet20Bps - r20Bps,
    );
    if (impliedCatchupBps >= 1.25 * costBps) {
      const sc = impliedCatchupBps - costBps + 14.0 * mkt.b20;
      if (sc > bestScore) {
        bestScore = sc;
        bestMode = 'leadlag';
      }
    }
  }

  // Channel 2: Macro-Uptrend Pullback Continuation
  // Dip from 45m high inside a confirmed 60m/180m bull structure with immediate tick stabilization.
  const hi45 = windowMaxClose(st, 45, 0);
  const dd45Bps = hi45 > 0 ? (c / hi45 - 1) * 10_000 : 0;
  if (
    st.ema60 > st.ema180 * 1.0012 &&
    mkt.b60 >= cfg.pullbackBreadth60 &&
    mkt.b120 >= cfg.pullbackBreadth120 &&
    dd45Bps <= -Math.max(42.0, cfg.pullbackCostMult * costBps) &&
    dd45Bps >= -135.0 &&
    c > prevC &&
    c >= st.ema180 * 1.0005
  ) {
    const sc = Math.abs(dd45Bps) * 0.82 - costBps + 10.0 * mkt.b120;
    if (sc > bestScore) {
      bestScore = sc;
      bestMode = 'pullback';
    }
  }

  // Channel 3: High-Envelope Early Compression Breakout
  // Requires wider standalone volatility envelope (>= 1.55x cost) + high Kaufman efficiency + anti-chase cap.
  const prevHi = windowMaxClose(st, cfg.breakoutWindow, 1);
  const brkBps = prevHi > 0 ? (c / prevHi - 1) * 10_000 : 0;
  const er30 = efficiencyRatio(st, 30);
  const sessMult = sessionQualityMultiplier(tMs);
  if (
    vol60Bps >= cfg.standaloneBreakoutVolMult * costBps &&
    brkBps >= 3.0 &&
    er30 >= cfg.breakoutMinEr &&
    mkt.b15 >= cfg.breakoutBreadth15 &&
    mkt.b60 >= 0.05 &&
    c > st.ema20 &&
    st.ema20 > st.ema60 &&
    r45Bps <= cfg.breakoutMaxRun45Bps
  ) {
    const sc = vol60Bps * (0.65 + 0.55 * er30) * sessMult - costBps + 10.0 * mkt.b15;
    if (sc > bestScore) {
      bestScore = sc;
      bestMode = 'breakout';
    }
  }

  // Channel 4: Acute Idiosyncratic Raydium Pool Shock Reversion
  // Sharp single-pool sell swap while QQQX + SPYX index composite holds steady.
  const dev20Bps = (c / st.ema20 - 1) * 10_000;
  if (
    mkt.etf15Bps >= -3.0 &&
    mkt.b120 >= -0.40 &&
    z15 <= -cfg.shockZThresh &&
    dev20Bps <= -Math.max(62.0, 1.75 * costBps) &&
    c > prevC
  ) {
    const sc = Math.abs(dev20Bps) * 0.78 - costBps;
    if (sc > bestScore) {
      bestScore = sc;
      bestMode = 'shock';
    }
  }

  if (bestMode === null || bestScore <= 6.0) return null;
  return { symbol: st.symbol, mode: bestMode, score: bestScore };
}
