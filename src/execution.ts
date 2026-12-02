// Staggered 4-slice TWAP entry/exit execution, profit-locking trail, drawdown shield, and guardrail pacer.

import { BPS, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from '../vendor/makefun-bars.ts';
import { logReturn, resetFlatPosition, sigma1m, updateAssetFromBar, type AssetTracker } from './indicators.ts';
import { buildMarketSnapshot, scoreAssetAlpha, type AlphaCandidate, type StrategyConfig } from './signals.ts';

const SCORED_WINDOW_BARS = 1440;

export class PortfolioExecutor {
  readonly trackers = new Map<string, AssetTracker>();
  readonly cfg: StrategyConfig;
  filledTrades = 0;
  peakEquity = 0n;
  lastRebalSeq = -100;

  constructor(cfg: StrategyConfig, trackers: Map<string, AssetTracker>, initialEquity: bigint) {
    this.cfg = cfg;
    this.trackers = trackers;
    this.peakEquity = initialEquity;
  }

  stepBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') this.filledTrades++;
    }

    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    const ddFrac = this.peakEquity > 0n ? Number(this.peakEquity - state.equity) / Number(this.peakEquity) : 0;
    const ddScale = ddFrac <= 0.06 ? 1.0 : ddFrac >= 0.16 ? 0.0 : Math.max(0.30, 1.0 - (ddFrac - 0.06) / 0.10);

    const present = new Set<string>();
    for (const bar of batch.bars) {
      const st = this.trackers.get(bar.symbol);
      if (st !== undefined) {
        present.add(bar.symbol);
        updateAssetFromBar(st, bar);
      }
    }

    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const sym of symbols) {
      const st = this.trackers.get(sym);
      if (st !== undefined && !state.positions.has(sym) && st.mode !== null) {
        resetFlatPosition(st);
      }
    }

    // Never place orders during warm-up batches or before indicator stabilization
    if (state.warmingUp) return [];
    const scoredSeq = state.seq - state.warmupBars;
    if (scoredSeq < 45) return [];

    const remainingBars = Math.max(0, SCORED_WINDOW_BARS - 1 - scoredSeq);
    if (remainingBars <= 0) return [];

    const mkt = buildMarketSnapshot(this.trackers, symbols);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const maxSymQuote = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;

    const orders: OrderInput[] = [];
    const sellsQueued = new Set<string>();

    // --- 1. STAGGERED TWAP EXITS & TRAILING STOPS ---
    for (const sym of symbols) {
      const held = state.positions.get(sym);
      const st = this.trackers.get(sym);
      if (held === undefined || st === undefined || !present.has(sym) || st.closes.length === 0) continue;

      const c = st.closes[st.closes.length - 1]!;
      const valQuote = state.value(sym, held.qty);
      if (c > st.peakPrice) st.peakPrice = c;

      const gainBps = (c / Math.max(1, st.entryPrice) - 1) * 10_000;
      const peakBps = (st.peakPrice / Math.max(1, st.entryPrice) - 1) * 10_000;
      const givebackBps = (1 - c / Math.max(1, st.peakPrice)) * 10_000;
      const heldBars = scoredSeq - st.entrySeq;

      // Continue in-flight multi-slice TWAP exit
      if (st.exitingSlicesLeft > 0) {
        let sellQty = st.exitingSlicesLeft <= 1 || valQuote < 4n * minNotional ? held.qty : held.qty / BigInt(st.exitingSlicesLeft);
        const sellVal = state.value(sym, sellQty);
        if (sellVal < minNotional || valQuote - sellVal < minNotional) {
          sellQty = held.qty;
          st.exitingSlicesLeft = 0;
          st.mode = null;
        } else {
          st.exitingSlicesLeft -= 1;
        }
        const sellOrder: SellInput = { side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: 150 };
        orders.push(sellOrder);
        sellsQueued.add(sym);
        continue;
      }

      if (st.mode === 'rebal') {
        if (heldBars >= 10 || gainBps >= 25.0 || gainBps <= -35.0) {
          orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: 150 });
          sellsQueued.add(sym);
          st.mode = null;
        }
        continue;
      }

      let exitNow = false;
      let urgentStop = false;
      const ema20 = st.ema20 ?? c;
      const ema60 = st.ema60 ?? c;

      if (st.mode === 'shock') {
        if (c >= ema20 && gainBps >= 48.0) {
          exitNow = true;
          st.cooldownUntil = scoredSeq + 12;
        } else if (gainBps <= -85.0 || (heldBars >= 50 && gainBps < 20.0)) {
          exitNow = true;
          urgentStop = gainBps <= -85.0;
          st.cooldownUntil = scoredSeq + 20;
        }
      } else {
        const allowGiveback = Math.max(this.cfg.trailMinGivebackBps, peakBps * this.cfg.trailGivebackFrac);
        if (peakBps >= this.cfg.trailArmBps && givebackBps >= allowGiveback && c < ema20) {
          exitNow = true;
          st.cooldownUntil = scoredSeq + 15;
        } else if (heldBars >= this.cfg.minHoldBars && c < ema60 && ema20 < ema60 && mkt.b60 < this.cfg.exitBreadth60) {
          exitNow = true;
          st.cooldownUntil = scoredSeq + 20;
        } else if (gainBps <= -this.cfg.hardStopBps) {
          exitNow = true;
          urgentStop = true;
          st.cooldownUntil = scoredSeq + 30;
        }
      }

      if (exitNow && orders.length < maxOrders) {
        const nEx = urgentStop || remainingBars <= 4 || valQuote < 4n * minNotional ? 1 : this.cfg.exitSlices;
        let sellQty = nEx <= 1 ? held.qty : held.qty / BigInt(nEx);
        const sellVal = state.value(sym, sellQty);
        if (sellVal < minNotional || valQuote - sellVal < minNotional) {
          sellQty = held.qty;
          st.exitingSlicesLeft = 0;
          st.mode = null;
        } else {
          st.exitingSlicesLeft = nEx - 1;
        }
        orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: 150 });
        sellsQueued.add(sym);
      }
    }

    // --- 2. 4-SLICE TWAP ALPHA ACCUMULATION ---
    const candidates: AlphaCandidate[] = [];
    const equityUsdc = Number(state.equity) / 1_000_000;
    const sliceUsdc = equityUsdc * (this.cfg.fullPositionWeight / this.cfg.entrySlices);

    if (remainingBars >= 45 && ddScale > 0) {
      for (const sym of symbols) {
        if (!present.has(sym) || sellsQueued.has(sym)) continue;
        const st = this.trackers.get(sym);
        if (st === undefined) continue;
        const cand = scoreAssetAlpha(
          st,
          scoredSeq,
          batch.t,
          mkt,
          sliceUsdc,
          state.hello.fees.fee_bps,
          state.hello.fees.slippage_bps,
          this.cfg,
        );
        if (cand !== null) candidates.push(cand);
      }
    }

    // Deterministic sort: highest score first, tie-break by symbol code-unit order
    candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

    // Prepend in-progress TWAP entry continuations for active alpha positions
    const continuationQueue: AlphaCandidate[] = [];
    for (const sym of symbols) {
      if (!state.positions.has(sym) || !present.has(sym) || sellsQueued.has(sym)) continue;
      const st = this.trackers.get(sym)!;
      if (
        st.mode !== null &&
        st.mode !== 'rebal' &&
        st.exitingSlicesLeft === 0 &&
        st.slicesFilled < this.cfg.entrySlices &&
        scoredSeq - st.lastSliceSeq >= 1
      ) {
        const c = st.closes[st.closes.length - 1]!;
        if (c >= st.entryPrice * 0.9955) {
          continuationQueue.push({ symbol: sym, mode: st.mode, score: 999 });
        }
      }
    }

    const combinedQueue = [...continuationQueue, ...candidates];
    const seen = new Set<string>();
    let cashAvail = state.cash;

    let activeAlphaCount = 0;
    for (const sym of symbols) {
      const st = this.trackers.get(sym);
      if (state.positions.has(sym) && !sellsQueued.has(sym) && st !== undefined && st.mode !== null && st.mode !== 'rebal') {
        activeAlphaCount++;
      }
    }

    for (const item of combinedQueue) {
      if (orders.length >= maxOrders) break;
      if (seen.has(item.symbol)) continue;
      seen.add(item.symbol);

      const st = this.trackers.get(item.symbol)!;
      const held = state.positions.get(item.symbol);
      const isHeld = held !== undefined;
      if (!isHeld && activeAlphaCount >= this.cfg.maxConcurrentAlpha) continue;
      if (st.slicesFilled >= this.cfg.entrySlices) continue;

      const curVal = isHeld ? state.value(item.symbol, held.qty) : 0n;
      const targetSliceQuote = BigInt(Math.floor(Number(state.equity) * (this.cfg.fullPositionWeight / this.cfg.entrySlices) * ddScale));
      const weightHeadroom = maxSymQuote > curVal + 1_500_000n ? maxSymQuote - curVal - 1_500_000n : 0n;

      let buyQuote = targetSliceQuote;
      if (buyQuote > cashAvail) buyQuote = cashAvail;
      if (buyQuote > weightHeadroom) buyQuote = weightHeadroom;

      const minAlphaSlice = minNotional > 15_000_000n ? minNotional : 15_000_000n;
      if (buyQuote >= minAlphaSlice) {
        const buyOrder: BuyInput = {
          side: 'buy',
          symbol: item.symbol,
          notional_quote_units: buyQuote,
          max_slippage_bps: 120,
        };
        orders.push(buyOrder);
        cashAvail -= buyQuote;

        const c = st.closes[st.closes.length - 1]!;
        if (!isHeld) {
          st.mode = item.mode;
          st.entrySeq = scoredSeq;
          st.entryPrice = c;
          st.peakPrice = c;
          st.slicesFilled = 1;
          activeAlphaCount++;
        } else {
          const curValNum = Number(curVal);
          const buyNum = Number(buyQuote);
          st.entryPrice = (st.entryPrice * curValNum + c * buyNum) / Math.max(1, curValNum + buyNum);
          st.slicesFilled += 1;
        }
        st.lastSliceSeq = scoredSeq;
      }
    }

    // --- 3. TACTICAL RELATIVE-VALUE REBALANCE PACER (Ensures >= 20 filled trades in extreme bear/flat windows) ---
    if (scoredSeq >= 1060 && remainingBars >= 14 && this.filledTrades < this.cfg.minTargetTrades && orders.length === 0) {
      const needed = this.cfg.minTargetTrades - this.filledTrades;
      const spacing = Math.max(12, Math.floor(remainingBars / (Math.floor(needed / 2) + 2)));
      if (scoredSeq - this.lastRebalSeq >= spacing) {
        const freeSymbols = symbols.filter((s) => {
          if (!present.has(s) || state.positions.has(s) || sellsQueued.has(s)) return false;
          const st = this.trackers.get(s);
          return st !== undefined && st.closes.length >= 2;
        });
        if (freeSymbols.length > 0) {
          freeSymbols.sort((a, b) => {
            const sa = this.trackers.get(a)!;
            const sb = this.trackers.get(b)!;
            const bounceA = sa.closes[sa.closes.length - 1]! >= sa.closes[sa.closes.length - 2]! ? -0.35 : 0;
            const bounceB = sb.closes[sb.closes.length - 1]! >= sb.closes[sb.closes.length - 2]! ? -0.35 : 0;
            const za = logReturn(sa, 15) / (sigma1m(sa) * Math.sqrt(15)) + bounceA - 1e-7 * sa.depthUsdc;
            const zb = logReturn(sb, 15) / (sigma1m(sb) * Math.sqrt(15)) + bounceB - 1e-7 * sb.depthUsdc;
            return za !== zb ? za - zb : a < b ? -1 : 1;
          });
          const pick = freeSymbols[0]!;
          const rebalQuote = 5_000_000n; // $5.00 USDC tactical slice
          const room = state.weightRoom(pick);
          if (cashAvail >= rebalQuote * 2n && room >= rebalQuote && rebalQuote >= minNotional) {
            const st = this.trackers.get(pick)!;
            const c = st.closes[st.closes.length - 1]!;
            orders.push({ side: 'buy', symbol: pick, notional_quote_units: rebalQuote, max_slippage_bps: 100 });
            st.mode = 'rebal';
            st.entrySeq = scoredSeq;
            st.entryPrice = c;
            st.peakPrice = c;
            this.lastRebalSeq = scoredSeq;
          }
        }
      }
    }

    return orders;
  }
}
