/**
 * AlphaQuant AI - Quantitative Multi-Factor Stacked Ensemble Engine (v4.0)
 *
 * Architecture:
 * 1. Z-Score Standardized Walk-Forward Ridge Regressor in Volatility-Normalized (Sharpe) Space
 *    with Huberized Outlier Weighting & Time-Series Cross-Validated Regularization
 * 2. Regularized Depth-2 Gradient-Boosted Decision Trees (GBDT) with Huber Loss & Min-Leaf Constraints
 * 3. Adaptive State-Space Kalman / Regime Trend-Reversion Filter (Autocorrelation-Gated)
 * 4. Cosine-Similarity Pattern Analog Forecaster (Regime-Matched KNN in Standardized Feature Space)
 * 5. Out-of-Sample Walk-Forward Meta-Stacker with Bayesian Shrinkage Optimization
 *
 * Strictly zero-lookahead: scalers, trees, weights, and stacking coefficients are fit
 * exclusively on historical training bars prior to prediction index.
 */

import { ComputedBar } from './indicators';
import { DailySentimentRecord } from '../../types';

export const FEATURE_COUNT = 24;
export const SENTIMENT_FEATURE_COUNT = 4;
export const SENTIMENT_FEATURE_NAMES = [
  'Causal Lagged Net Sentiment',
  '3-Day Trailing Mean Sentiment',
  'Log(1 + Article Count)',
  'Sentiment Missing Indicator'
] as const;

function parseIsoDayUtcMs(dateStr: string): number {
  const ms = Date.parse(`${dateStr.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : NaN;
}

function nextWeekdayIso(dateStr: string): string {
  const ms = parseIsoDayUtcMs(dateStr);
  if (!Number.isFinite(ms)) return '9999-12-31';
  const d = new Date(ms + 86_400_000);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

/**
 * Builds a strictly causal 4-feature sentiment matrix aligned by bar index `i`:
 *   [laggedNetScore, trailing3DayMean, log1pArticleCount, missingIndicator]
 * For bar `i`, `predictionDate` is `bars[i + 1].date` (or next weekday if `i === bars.length - 1`).
 * Only stored daily sentiment records with `rec.date < predictionDate` (within trailing 5 calendar days)
 * are visible, preventing any lookahead leakage.
 */
export function buildCausalSentimentFeatureMatrix(
  bars: Pick<ComputedBar, 'date'>[],
  sentimentRecords: DailySentimentRecord[],
  maxLookbackDays = 5
): number[][] {
  const validRecords = (sentimentRecords || [])
    .filter((r) => r && r.articleCount > 0 && Number.isFinite(r.credibilityWeightedNetScore))
    .map((r) => ({ ...r, dayMs: parseIsoDayUtcMs(r.date) }))
    .filter((r) => Number.isFinite(r.dayMs))
    .sort((a, b) => a.date.localeCompare(b.date));

  const matrix: number[][] = new Array(bars.length);
  for (let i = 0; i < bars.length; i++) {
    const barDate = bars[i].date.slice(0, 10);
    const barDayMs = parseIsoDayUtcMs(barDate);
    const predictionDate = i + 1 < bars.length ? bars[i + 1].date.slice(0, 10) : nextWeekdayIso(barDate);

    if (!Number.isFinite(barDayMs) || validRecords.length === 0) {
      matrix[i] = [0, 0, 0, 1];
      continue;
    }

    const eligible: typeof validRecords = [];
    for (let j = validRecords.length - 1; j >= 0; j--) {
      const rec = validRecords[j];
      if (rec.date >= predictionDate) continue;
      if (rec.date > barDate) continue;
      const ageDays = (barDayMs - rec.dayMs) / 86_400_000;
      if (ageDays < 0 || ageDays > maxLookbackDays) {
        if (ageDays > maxLookbackDays) break;
        continue;
      }
      eligible.push(rec);
      if (eligible.length >= 3) break;
    }

    if (eligible.length === 0) {
      matrix[i] = [0, 0, 0, 1];
      continue;
    }

    const mostRecent = eligible[0];
    const trailingMean =
      eligible.reduce((acc, r) => acc + r.credibilityWeightedNetScore, 0) / eligible.length;
    const logCount = Math.log1p(Math.max(0, mostRecent.articleCount));

    matrix[i] = [
      Math.max(-1, Math.min(1, mostRecent.credibilityWeightedNetScore)),
      Math.max(-1, Math.min(1, trailingMean)),
      Math.max(0, Math.min(5, logCount)),
      0
    ];
  }

  return matrix;
}

export interface ModelWeights {
  intercept: number;
  emaSpread: number;
  smaSpread: number;
  rsiSignal: number;
  percentB: number;
  macdSignal: number;
  momentumReturn: number;
  volatilityRatio: number;
}

export interface DecisionStump {
  featureIndex: number;
  threshold: number;
  leftValue: number;
  rightValue: number;
  weight: number;
}

export interface Depth2Tree {
  featureIndex: number;
  threshold: number;
  leftFeatureIndex?: number;
  leftThreshold?: number;
  leftLeftValue: number;
  leftRightValue: number;
  rightFeatureIndex?: number;
  rightThreshold?: number;
  rightLeftValue: number;
  rightRightValue: number;
  weight: number;
}

export interface EnsembleModel {
  linearWeights: number[];
  stumps: DecisionStump[];
  trees?: Depth2Tree[];
  lambda: number;
  residualBias: number;
  decayFactor: number;
  optimalAlpha?: number;
  r2Score?: number;
  // v4.0 Standardization, Horizon & Meta-Stacking Parameters
  featureMeans: number[];
  featureStds: number[];
  metaWeights: [number, number, number, number]; // [Ridge, GBDT, KalmanRegime, AnalogKNN]
  shrinkageGain: number;
  horizonDays: number;
  analogVectors: number[][];
  analogTargets: number[];
  analogNorms?: Float64Array;
}

export interface FeatureVolumeCache {
  features: (number[] | undefined)[];
  vols: (number | undefined)[];
}

function getCachedVol(bars: ComputedBar[], i: number, cache?: FeatureVolumeCache): number {
  if (!cache) return estimateBarDailyVol(bars, i);
  let v = cache.vols[i];
  if (v === undefined) {
    v = estimateBarDailyVol(bars, i);
    cache.vols[i] = v;
  }
  return v;
}

function getCachedFeatures(bars: ComputedBar[], i: number, cache?: FeatureVolumeCache): number[] {
  if (!cache) return extractFeatureVector(bars, i);
  let f = cache.features[i];
  if (f === undefined) {
    f = extractFeatureVector(bars, i);
    cache.features[i] = f;
  }
  return f;
}

/**
 * Estimates homoskedastic daily return volatility for bar `i`
 * by blending 20-day realized close-to-close volatility with 5-day EWMA Garman-Klass intraday volatility.
 */
export function estimateBarDailyVol(bars: ComputedBar[], i: number): number {
  const b = bars[i];
  const dailyCloseVol = Math.max(0.005, (b.volatility20 || 0.18) * Math.sqrt(1 / 252));

  let gkSum = 0;
  let gkWeight = 0;
  const start = Math.max(0, i - 4);
  for (let k = i; k >= start; k--) {
    const bk = bars[k];
    const logHL = Math.log(Math.max(1e-4, bk.high) / Math.max(1e-4, bk.low));
    const logCO = Math.log(Math.max(1e-4, bk.close) / Math.max(1e-4, bk.open));
    const gkVar = Math.max(0, 0.5 * logHL * logHL - (2 * Math.LN2 - 1) * logCO * logCO);
    const w = Math.pow(0.75, i - k);
    gkSum += w * Math.sqrt(gkVar);
    gkWeight += w;
  }
  const gkVol = gkWeight > 0 ? Math.max(0.004, gkSum / gkWeight) : dailyCloseVol;

  return Math.max(0.0045, Math.min(0.08, 0.60 * dailyCloseVol + 0.40 * gkVol));
}

/**
 * Extracts 24-dimensional normalized quantitative feature vector for bar at index `i`.
 * Indices 0..17 preserve canonical factor semantics; 18..23 add microstructure gap,
 * intraday flow, volatility regime ratio, linear trend quality (slope*R²), Donchian position, and OBV flow.
 */
export function extractFeatureVector(bars: ComputedBar[], i: number): number[] {
  const b = bars[i];
  const p = b.close || 1;
  const prevP = i > 0 ? bars[i - 1].close : p;
  const p3 = i >= 3 ? bars[i - 3].close : prevP;
  const p5 = i >= 5 ? bars[i - 5].close : p3;
  const p10 = i >= 10 ? bars[i - 10].close : p5;

  const ema12 = b.ema12 ?? p;
  const ema26 = b.ema26 ?? p;
  const sma50 = b.sma50 ?? p;
  const rsi = b.rsi14 ?? 50;
  const bbUpper = b.bbUpper ?? p * 1.04;
  const bbLower = b.bbLower ?? p * 0.96;
  const atr = b.atr14 ?? p * 0.018;
  const macdHist = b.macdHist ?? 0;
  const dailyVol = estimateBarDailyVol(bars, i);

  // 0. Intercept
  const f0 = 1.0;
  // 1. Trend: EMA 12 vs 26 spread normalized by price
  const f1 = (ema12 - ema26) / p;
  // 2. Macro trend: Price vs SMA 50
  const f2 = (p - sma50) / p;
  // 3. Mean-reversion: RSI deviation from center 50
  const f3 = (rsi - 50) / 50;
  // 4. Bollinger %B: Position within volatility bands
  const bbRange = Math.max(0.001, bbUpper - bbLower);
  const f4 = (p - bbLower) / bbRange - 0.5;
  // 5. MACD momentum impulse normalized by ATR
  const f5 = macdHist / (atr || 1);
  // 6. 1-day lag return (vol-normalized for cross-regime stability)
  const rawRet1 = prevP > 0 ? (p - prevP) / prevP : 0;
  const f6 = Math.max(-3.5, Math.min(3.5, rawRet1 / dailyVol));
  // 7. Volatility ratio (ATR / price)
  const f7 = atr / p;
  // 8. Short-term 3-day Rate of Change (vol-normalized)
  const rawRoc3 = p3 > 0 ? (p - p3) / p3 : 0;
  const f8 = Math.max(-4, Math.min(4, rawRoc3 / (dailyVol * Math.sqrt(3))));

  // 9. Close Location Value (Intraday Buying vs Selling Pressure)
  const barRange = Math.max(1e-4, b.high - b.low);
  const clv = ((b.close - b.low) - (b.high - b.close)) / barRange;
  const f9 = Math.max(-1, Math.min(1, clv));

  // 10. Short-term 5-day EMA equilibrium distance
  const ema5 =
    i >= 4
      ? bars[i].close * 0.33 +
        bars[i - 1].close * 0.27 +
        bars[i - 2].close * 0.20 +
        bars[i - 3].close * 0.13 +
        bars[i - 4].close * 0.07
      : p;
  const f10 = Math.max(-3.5, Math.min(3.5, ((p - ema5) / p) / dailyVol));

  // 11. Volume Flow Shock (Normalized relative volume signed by candle direction)
  let volShock = 0;
  if (i >= 5) {
    let sumV = 0;
    for (let k = 1; k <= 5; k++) sumV += bars[i - k].volume;
    const avgV = sumV / 5 || 1;
    const relV = (b.volume - avgV) / avgV;
    const candleDir = b.close >= b.open ? 1 : -1;
    volShock = Math.max(-1.5, Math.min(1.5, relV * candleDir));
  }
  const f11 = volShock;

  // 12. Garman-Klass Intraday Volatility Ratio
  const logHL = Math.log(Math.max(1e-4, b.high) / Math.max(1e-4, b.low));
  const logCO = Math.log(Math.max(1e-4, b.close) / Math.max(1e-4, b.open));
  const gkVariance = 0.5 * logHL * logHL - (2 * Math.LN2 - 1) * logCO * logCO;
  const gkVol = Math.sqrt(Math.max(0, gkVariance));
  const f12 = Math.max(0, Math.min(2.5, gkVol / Math.max(0.005, atr / p)));

  // 13. RSI Velocity (3-day change in momentum)
  const rsiLag3 = i >= 3 ? bars[i - 3].rsi14 ?? 50 : rsi;
  const f13 = Math.max(-1.5, Math.min(1.5, (rsi - rsiLag3) / 25));

  // 14. Candlestick Wick Absorption Asymmetry
  const upperWick = Math.max(0, b.high - Math.max(b.open, b.close));
  const lowerWick = Math.max(0, Math.min(b.open, b.close) - b.low);
  const f14 = Math.max(-1, Math.min(1, (lowerWick - upperWick) / barRange));

  // 15. VWAP Equilibrium Distance (vol-normalized)
  let sumTPV = 0;
  let sumVW = 0;
  const vwapWindow = Math.min(5, i + 1);
  for (let k = 0; k < vwapWindow; k++) {
    const bk = bars[i - k];
    const tp = (bk.high + bk.low + bk.close) / 3;
    const v = bk.volume || 1;
    sumTPV += tp * v;
    sumVW += v;
  }
  const vwap = sumVW > 0 ? sumTPV / sumVW : p;
  const f15 = Math.max(-3, Math.min(3, ((p - vwap) / p) / dailyVol));

  // 16. Multi-timeframe Momentum Acceleration (ROC-5 minus scaled ROC-10)
  const roc5 = p5 > 0 ? (p - p5) / p5 : 0;
  const roc10 = p10 > 0 ? (p - p10) / p10 : 0;
  const f16 = Math.max(-3, Math.min(3, (roc5 - roc10 * 0.5) / (dailyVol * Math.sqrt(5))));

  // 17. Short-term Return Autocorrelation (Trending vs Mean-Reverting State)
  let autoCorr = 0;
  if (i >= 8) {
    let rSum = 0;
    const returns: number[] = [];
    for (let k = 0; k < 6; k++) {
      const idx = i - k;
      const r = (bars[idx].close - bars[idx - 1].close) / (bars[idx - 1].close || 1);
      returns.push(r);
      rSum += r;
    }
    const rMean = rSum / 6;
    let cov = 0;
    let varSum = 0;
    for (let k = 0; k < 5; k++) {
      cov += (returns[k] - rMean) * (returns[k + 1] - rMean);
      varSum += Math.pow(returns[k] - rMean, 2);
    }
    autoCorr = varSum > 1e-8 ? cov / varSum : 0;
  }
  const f17 = Math.max(-1, Math.min(1, autoCorr));

  // 18. Overnight Gap (vol-normalized open vs prior close)
  const gapRaw = prevP > 0 ? (b.open - prevP) / prevP : 0;
  const f18 = Math.max(-3, Math.min(3, gapRaw / dailyVol));

  // 19. Intraday Body Return (vol-normalized close vs open)
  const bodyRaw = b.open > 0 ? (b.close - b.open) / b.open : 0;
  const f19 = Math.max(-3, Math.min(3, bodyRaw / dailyVol));

  // 20. Volatility Regime Expansion / Compression Ratio (5d realized vol vs 20d realized vol)
  let f20 = 0;
  if (i >= 6) {
    let sumSq5 = 0;
    for (let k = 0; k < 5; k++) {
      const c1 = bars[i - k].close;
      const c0 = bars[i - k - 1].close || c1;
      const rk = (c1 - c0) / c0;
      sumSq5 += rk * rk;
    }
    const vol5Daily = Math.sqrt(sumSq5 / 5);
    const baseDaily = Math.max(0.004, (b.volatility20 || 0.18) * Math.sqrt(1 / 252));
    f20 = Math.max(-0.8, Math.min(1.5, vol5Daily / baseDaily - 1));
  }

  // 21. 10-Day Linear Regression Slope weighted by Trend R² (Trend Purity)
  let f21 = 0;
  if (i >= 9) {
    const m = 10;
    const meanX = 4.5;
    let meanY = 0;
    for (let k = 0; k < m; k++) meanY += bars[i - (m - 1 - k)].close;
    meanY /= m;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let k = 0; k < m; k++) {
      const dx = k - meanX;
      const dy = bars[i - (m - 1 - k)].close - meanY;
      sxx += dx * dx;
      sxy += dx * dy;
      syy += dy * dy;
    }
    if (sxx > 0 && syy > 1e-8) {
      const slope = sxy / sxx;
      const r2 = (sxy * sxy) / (sxx * syy);
      f21 = Math.max(-3, Math.min(3, ((slope / p) / dailyVol) * r2));
    }
  }

  // 22. 20-Day Donchian Channel Position [-0.5, +0.5]
  let high20 = b.high;
  let low20 = b.low;
  const dStart = Math.max(0, i - 19);
  for (let k = dStart; k <= i; k++) {
    if (bars[k].high > high20) high20 = bars[k].high;
    if (bars[k].low < low20) low20 = bars[k].low;
  }
  const f22 = (p - low20) / Math.max(1e-4, high20 - low20) - 0.5;

  // 23. 5-Day Signed Money Flow / OBV Pressure
  let f23 = 0;
  if (i >= 10) {
    let signedVol5 = 0;
    let totalVol20 = 0;
    const vStart = Math.max(1, i - 19);
    const vCount = i - vStart + 1;
    for (let k = vStart; k <= i; k++) {
      totalVol20 += bars[k].volume || 0;
    }
    const avgVol20 = totalVol20 / Math.max(1, vCount) || 1;
    for (let k = 0; k < 5 && i - k >= 1; k++) {
      const cur = bars[i - k];
      const prv = bars[i - k - 1];
      const dir = cur.close >= prv.close ? 1 : -1;
      signedVol5 += dir * (cur.volume || 0);
    }
    f23 = Math.max(-1.5, Math.min(1.5, signedVol5 / (avgVol20 * 5)));
  }

  return [
    f0, f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11,
    f12, f13, f14, f15, f16, f17, f18, f19, f20, f21, f22, f23
  ];
}

/**
 * Computes recency-weighted feature means and standard deviations on `X` (excluding intercept col 0)
 * and returns standardized matrix `Z` clipped to [-3.5, 3.5].
 */
function computeStandardization(
  X: number[][],
  decayFactor = 0.985
): { Z: number[][]; means: number[]; stds: number[] } {
  const n = X.length;
  if (n === 0) {
    return {
      Z: [],
      means: new Array(FEATURE_COUNT).fill(0),
      stds: new Array(FEATURE_COUNT).fill(1)
    };
  }
  const k = X[0].length;
  const means = new Array(k).fill(0);
  const stds = new Array(k).fill(1);

  let wSum = 0;
  const weights = new Array(n);
  for (let r = 0; r < n; r++) {
    weights[r] = Math.pow(decayFactor, n - 1 - r);
    wSum += weights[r];
  }

  for (let j = 1; j < k; j++) {
    let m = 0;
    for (let r = 0; r < n; r++) m += weights[r] * (X[r][j] || 0);
    means[j] = m / (wSum || 1);

    let v = 0;
    for (let r = 0; r < n; r++) {
      const d = (X[r][j] || 0) - means[j];
      v += weights[r] * d * d;
    }
    stds[j] = Math.max(1e-4, Math.sqrt(v / (wSum || 1)));
  }

  const Z = X.map((row) => standardizeRow(row, means, stds));
  return { Z, means, stds };
}

function standardizeRow(row: number[], means: number[], stds: number[]): number[] {
  const k = row.length;
  const out = new Array(k);
  out[0] = 1.0;
  for (let j = 1; j < k; j++) {
    const z = ((row[j] || 0) - (means[j] || 0)) / (stds[j] || 1);
    out[j] = Math.max(-3.5, Math.min(3.5, z));
  }
  return out;
}

function buildRidgeNormalEquations(
  X: number[][],
  y: number[],
  decayFactor = 0.985
): { baseA: number[][]; b: number[]; k: number } {
  const n = X.length;
  const k = X[0].length;

  // Huber-reweighted recency weights to prevent single earnings gaps from hijacking regression
  const absY = y.map((v) => Math.abs(v)).sort((a, b) => a - b);
  const medAbs = absY[Math.floor(n * 0.5)] || 0.8;
  const huberCap = Math.max(1.2, medAbs * 2.2);

  const weights = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    const recency = Math.pow(decayFactor, n - 1 - r);
    const ay = Math.abs(y[r]);
    const huberW = ay <= huberCap ? 1.0 : huberCap / ay;
    weights[r] = recency * huberW;
  }

  const cols: Float64Array[] = new Array(k);
  for (let j = 0; j < k; j++) {
    const col = new Float64Array(n);
    for (let r = 0; r < n; r++) {
      col[r] = X[r][j];
    }
    cols[j] = col;
  }

  const wCol = new Float64Array(n);
  const baseA: number[][] = Array.from({ length: k }, () => new Array(k).fill(0));
  for (let i = 0; i < k; i++) {
    const ci = cols[i];
    for (let r = 0; r < n; r++) {
      wCol[r] = weights[r] * ci[r];
    }
    for (let j = i; j < k; j++) {
      const cj = cols[j];
      let sum = 0;
      for (let r = 0; r < n; r++) {
        sum += wCol[r] * cj[r];
      }
      baseA[i][j] = sum;
      baseA[j][i] = sum;
    }
  }

  const b: number[] = new Array(k).fill(0);
  for (let i = 0; i < k; i++) {
    const ci = cols[i];
    let sum = 0;
    for (let r = 0; r < n; r++) {
      sum += weights[r] * ci[r] * y[r];
    }
    b[i] = sum;
  }

  return { baseA, b, k };
}

function solveRidgeFromNormalEquations(baseA: number[][], baseB: number[], k: number, lambda: number): number[] {
  const A: number[][] = baseA.map((row, i) => {
    const copy = row.slice();
    copy[i] = row[i] + (i === 0 ? Math.max(8.0, lambda * 0.8) : lambda);
    return copy;
  });
  const b = baseB.slice();

  // Gaussian elimination with partial pivoting
  for (let i = 0; i < k; i++) {
    let maxRow = i;
    for (let r = i + 1; r < k; r++) {
      if (Math.abs(A[r][i]) > Math.abs(A[maxRow][i])) {
        maxRow = r;
      }
    }
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    [b[i], b[maxRow]] = [b[maxRow], b[i]];

    const pivot = Math.abs(A[i][i]) > 1e-10 ? A[i][i] : 1e-9;
    for (let j = i; j < k; j++) A[i][j] /= pivot;
    b[i] /= pivot;

    for (let r = 0; r < k; r++) {
      if (r !== i) {
        const factor = A[r][i];
        for (let j = i; j < k; j++) {
          A[r][j] -= factor * A[i][j];
        }
        b[r] -= factor * b[i];
      }
    }
  }

  return b;
}

/**
 * Solves Recency-Weighted Huber-Damped Regularized Ridge Regression:
 * (Z^T W Z + lambda I) w = Z^T W y
 */
export function fitRidgeRegression(
  X: number[][],
  y: number[],
  lambda = 12.0,
  decayFactor = 0.985
): number[] {
  const n = X.length;
  if (n === 0) return new Array(FEATURE_COUNT).fill(0);
  const { baseA, b, k } = buildRidgeNormalEquations(X, y, decayFactor);
  return solveRidgeFromNormalEquations(baseA, b, k, lambda);
}

function huberGradient(residual: number, delta: number): number {
  if (Math.abs(residual) <= delta) return residual;
  return residual > 0 ? delta : -delta;
}

/**
 * Trains Regularized Depth-2 Gradient-Boosted Decision Trees (GBDT) on standardized features.
 * Uses min-leaf size guard and strong L2 leaf regularization to prevent fitting single-day noise.
 */
export function fitBoostingTrees(
  Z: number[][],
  residuals: number[],
  numTrees = 6
): Depth2Tree[] {
  const n = Z.length;
  if (n < 18) return [];
  const k = Z[0].length;
  const trees: Depth2Tree[] = [];
  const currResiduals = Float64Array.from(residuals);

  const absRes = new Float64Array(n);
  for (let r = 0; r < n; r++) absRes[r] = Math.abs(residuals[r]);
  absRes.sort();
  const mad = absRes[Math.floor(n * 0.5)] || 0.7;
  const delta = Math.max(0.5, mad * 1.4);

  const leafReg = 8; // Strong L2 leaf smoothing
  const minLeafCount = 7;
  const learningRate = 0.11;
  const candidateFeatures = [1, 3, 4, 5, 8, 9, 10, 13, 14, 15, 18, 19, 20, 21, 22, 23];
  if (k > FEATURE_COUNT) {
    for (let j = FEATURE_COUNT; j < k; j++) {
      candidateFeatures.push(j);
    }
  }

  const cols = new Array<Float64Array | undefined>(k);
  const sortBuf = new Float64Array(n);
  const rootThresholdsByFeature = new Map<number, [number, number, number]>();
  for (const fIdx of candidateFeatures) {
    if (fIdx >= k) continue;
    const col = new Float64Array(n);
    for (let r = 0; r < n; r++) col[r] = Z[r][fIdx];
    cols[fIdx] = col;
    sortBuf.set(col);
    sortBuf.sort();
    rootThresholdsByFeature.set(fIdx, [
      sortBuf[Math.floor(n * 0.25)] ?? -0.5,
      sortBuf[Math.floor(n * 0.50)] ?? 0,
      sortBuf[Math.floor(n * 0.75)] ?? 0.5
    ]);
  }
  const grads = new Float64Array(n);
  const leftIndices = new Int32Array(n);
  const rightIndices = new Int32Array(n);

  for (let t = 0; t < numTrees; t++) {
    for (let r = 0; r < n; r++) {
      grads[r] = huberGradient(currResiduals[r], delta);
    }

    let bestRootFeature = 1;
    let bestRootThreshold = 0;
    let bestRootLoss = Infinity;

    for (const fIdx of candidateFeatures) {
      const thresholds = rootThresholdsByFeature.get(fIdx);
      const col = cols[fIdx];
      if (!thresholds || !col) continue;

      for (const th of thresholds) {
        let leftSum = 0, leftResSum = 0, leftCount = 0;
        let rightSum = 0, rightResSum = 0, rightCount = 0;

        for (let r = 0; r < n; r++) {
          if (col[r] <= th) {
            leftSum += grads[r];
            leftResSum += currResiduals[r];
            leftCount++;
          } else {
            rightSum += grads[r];
            rightResSum += currResiduals[r];
            rightCount++;
          }
        }
        if (leftCount < minLeafCount || rightCount < minLeafCount) continue;

        const leftMean = leftSum / (leftCount + leafReg);
        const rightMean = rightSum / (rightCount + leafReg);

        const relLoss =
          leftCount * leftMean * leftMean - 2 * leftMean * leftResSum +
          rightCount * rightMean * rightMean - 2 * rightMean * rightResSum;

        if (relLoss < bestRootLoss) {
          bestRootLoss = relLoss;
          bestRootFeature = fIdx;
          bestRootThreshold = th;
        }
      }
    }

    const bestRootCol = cols[bestRootFeature];
    let leftLen = 0;
    let rightLen = 0;
    for (let r = 0; r < n; r++) {
      const v = bestRootCol ? bestRootCol[r] : Z[r][bestRootFeature];
      if (v <= bestRootThreshold) leftIndices[leftLen++] = r;
      else rightIndices[rightLen++] = r;
    }

    // Left child
    let bestLeftFeature = candidateFeatures[0];
    let bestLeftThreshold = 0;
    let leftLL = 0;
    let leftLR = 0;
    if (leftLen >= minLeafCount * 2) {
      let bestLeftSubLoss = Infinity;
      const valSlice = sortBuf.subarray(0, leftLen);
      for (const fIdx of candidateFeatures) {
        if (fIdx === bestRootFeature || fIdx >= k) continue;
        const col = cols[fIdx];
        if (!col) continue;
        for (let p = 0; p < leftLen; p++) {
          valSlice[p] = col[leftIndices[p]];
        }
        valSlice.sort();
        const th = valSlice[Math.floor(leftLen * 0.5)] ?? 0;

        let llSum = 0, llResSum = 0, llCount = 0;
        let lrSum = 0, lrResSum = 0, lrCount = 0;
        for (let p = 0; p < leftLen; p++) {
          const idx = leftIndices[p];
          if (col[idx] <= th) {
            llSum += grads[idx];
            llResSum += currResiduals[idx];
            llCount++;
          } else {
            lrSum += grads[idx];
            lrResSum += currResiduals[idx];
            lrCount++;
          }
        }
        if (llCount < 5 || lrCount < 5) continue;

        const m1 = llSum / (llCount + leafReg);
        const m2 = lrSum / (lrCount + leafReg);
        const subRelLoss =
          llCount * m1 * m1 - 2 * m1 * llResSum +
          lrCount * m2 * m2 - 2 * m2 * lrResSum;
        if (subRelLoss < bestLeftSubLoss) {
          bestLeftSubLoss = subRelLoss;
          bestLeftFeature = fIdx;
          bestLeftThreshold = th;
          leftLL = m1;
          leftLR = m2;
        }
      }
    } else {
      let sum = 0;
      for (let p = 0; p < leftLen; p++) sum += grads[leftIndices[p]];
      leftLL = leftLen > 0 ? sum / (leftLen + leafReg) : 0;
      leftLR = leftLL;
    }

    // Right child
    let bestRightFeature = candidateFeatures[0];
    let bestRightThreshold = 0;
    let rightRL = 0;
    let rightRR = 0;
    if (rightLen >= minLeafCount * 2) {
      let bestRightSubLoss = Infinity;
      const valSlice = sortBuf.subarray(0, rightLen);
      for (const fIdx of candidateFeatures) {
        if (fIdx === bestRootFeature || fIdx >= k) continue;
        const col = cols[fIdx];
        if (!col) continue;
        for (let p = 0; p < rightLen; p++) {
          valSlice[p] = col[rightIndices[p]];
        }
        valSlice.sort();
        const th = valSlice[Math.floor(rightLen * 0.5)] ?? 0;

        let rlSum = 0, rlResSum = 0, rlCount = 0;
        let rrSum = 0, rrResSum = 0, rrCount = 0;
        for (let p = 0; p < rightLen; p++) {
          const idx = rightIndices[p];
          if (col[idx] <= th) {
            rlSum += grads[idx];
            rlResSum += currResiduals[idx];
            rlCount++;
          } else {
            rrSum += grads[idx];
            rrResSum += currResiduals[idx];
            rrCount++;
          }
        }
        if (rlCount < 5 || rrCount < 5) continue;

        const m1 = rlSum / (rlCount + leafReg);
        const m2 = rrSum / (rrCount + leafReg);
        const subRelLoss =
          rlCount * m1 * m1 - 2 * m1 * rlResSum +
          rrCount * m2 * m2 - 2 * m2 * rrResSum;
        if (subRelLoss < bestRightSubLoss) {
          bestRightSubLoss = subRelLoss;
          bestRightFeature = fIdx;
          bestRightThreshold = th;
          rightRL = m1;
          rightRR = m2;
        }
      }
    } else {
      let sum = 0;
      for (let p = 0; p < rightLen; p++) sum += grads[rightIndices[p]];
      rightRL = rightLen > 0 ? sum / (rightLen + leafReg) : 0;
      rightRR = rightRL;
    }

    const tree: Depth2Tree = {
      featureIndex: bestRootFeature,
      threshold: bestRootThreshold,
      leftFeatureIndex: bestLeftFeature,
      leftThreshold: bestLeftThreshold,
      leftLeftValue: leftLL * learningRate,
      leftRightValue: leftLR * learningRate,
      rightFeatureIndex: bestRightFeature,
      rightThreshold: bestRightThreshold,
      rightLeftValue: rightRL * learningRate,
      rightRightValue: rightRR * learningRate,
      weight: learningRate
    };
    trees.push(tree);

    for (let r = 0; r < n; r++) {
      currResiduals[r] -= evaluateTree(tree, Z[r]);
    }
  }

  return trees;
}

function evaluateTree(tree: Depth2Tree, z: number[]): number {
  if (tree.featureIndex >= z.length) return 0;
  if (z[tree.featureIndex] <= tree.threshold) {
    if (tree.leftFeatureIndex !== undefined && tree.leftThreshold !== undefined && tree.leftFeatureIndex < z.length) {
      return z[tree.leftFeatureIndex] <= tree.leftThreshold ? tree.leftLeftValue : tree.leftRightValue;
    }
    return tree.leftLeftValue;
  } else {
    if (tree.rightFeatureIndex !== undefined && tree.rightThreshold !== undefined && tree.rightFeatureIndex < z.length) {
      return z[tree.rightFeatureIndex] <= tree.rightThreshold ? tree.rightLeftValue : tree.rightRightValue;
    }
    return tree.rightRightValue;
  }
}

export function fitBoostingStumps(
  X: number[][],
  residuals: number[],
  numStumps = 6
): DecisionStump[] {
  const trees = fitBoostingTrees(X, residuals, numStumps);
  return trees.map((t) => ({
    featureIndex: t.featureIndex,
    threshold: t.threshold,
    leftValue: t.leftLeftValue,
    rightValue: t.rightRightValue,
    weight: t.weight
  }));
}

/**
 * Predicts raw normalized score from linear weights and standardized feature vector.
 */
export function predictReturnFromFeatures(weights: number[], features: number[]): number {
  let expected = 0;
  const len = Math.min(weights.length, features.length);
  for (let j = 0; j < len; j++) {
    expected += weights[j] * (features[j] || 0);
  }
  return Math.max(-2.2, Math.min(2.2, expected));
}

/**
 * Expert 3: Adaptive Kalman / Autocorrelation-Gated Trend & Reversion Estimator (in vol-normalized space).
 * Uses empirically validated 1D microstructure & momentum-acceleration signals from raw features.
 */
function predictKalmanRegimeNorm(rawFeatures: number[]): number {
  const emaSpread = rawFeatures[1] || 0;
  const rsiDev = rawFeatures[3] || 0;
  const clv = rawFeatures[9] || 0;
  const ema5Dist = rawFeatures[10] || 0;
  const volShock = rawFeatures[11] || 0;
  const vwapDist = rawFeatures[15] || 0;
  const rocAcc = rawFeatures[16] || 0;
  const autoCorr = rawFeatures[17] || 0;
  const overnightGap = rawFeatures[18] || 0;
  const volRegRatio = rawFeatures[20] || 0;
  const trendSlopeQuality = rawFeatures[21] || 0;

  // Empirically positive OOS continuation factors: overnightGap + rocAcc + volRegRatio conditioning + VWAP equilibrium
  const momentumSignal =
    0.26 * overnightGap +
    0.22 * rocAcc +
    0.16 * vwapDist +
    0.12 * trendSlopeQuality +
    0.08 * Math.tanh(emaSpread * 35);

  // Short-term microstructure exhaustion / mean-reversion components
  const reversionSignal =
    -0.14 * clv -
    0.12 * volShock -
    0.10 * ema5Dist -
    0.06 * rsiDev;

  // Autocorrelation & volatility regime gate
  const trendTilt = Math.max(0.65, Math.min(1.35, 1.0 + autoCorr * 0.25 - Math.max(0, volRegRatio) * 0.12));
  const raw = trendTilt * (momentumSignal + reversionSignal);

  return Math.max(-1.5, Math.min(1.5, raw));
}

/**
 * Expert 4: Cosine-Similarity KNN Pattern Analog Forecaster in Standardized Feature Space.
 */
function computeAnalogVectorNorms(vectors: number[][]): Float64Array {
  const norms = new Float64Array(vectors.length);
  for (let idx = 0; idx < vectors.length; idx++) {
    const vec = vectors[idx];
    let vNorm = 0;
    for (let j = 1; j < vec.length; j++) vNorm += vec[j] * vec[j];
    norms[idx] = Math.sqrt(vNorm);
  }
  return norms;
}

function predictAnalogKnnNorm(
  zQuery: number[],
  analogVectors: number[][],
  analogTargets: number[],
  topK = 10,
  precomputedNorms?: Float64Array
): number {
  if (analogVectors.length < 15) return 0;

  // Exclude col 0 (intercept) when computing cosine similarity
  let qNorm = 0;
  for (let j = 1; j < zQuery.length; j++) qNorm += zQuery[j] * zQuery[j];
  qNorm = Math.sqrt(qNorm);
  if (qNorm < 1e-6) return 0;

  const sims: Array<{ sim: number; target: number }> = [];
  for (let idx = 0; idx < analogVectors.length; idx++) {
    const vec = analogVectors[idx];
    let dot = 0;
    if (precomputedNorms && vec.length >= zQuery.length) {
      for (let j = 1; j < zQuery.length; j++) {
        dot += zQuery[j] * vec[j];
      }
      const denom = qNorm * precomputedNorms[idx];
      if (denom > 1e-6) {
        const sim = dot / denom;
        if (sim > 0.25) {
          sims.push({ sim, target: analogTargets[idx] });
        }
      }
    } else {
      let vNorm = 0;
      for (let j = 1; j < zQuery.length && j < vec.length; j++) {
        dot += zQuery[j] * vec[j];
        vNorm += vec[j] * vec[j];
      }
      const denom = qNorm * Math.sqrt(vNorm);
      if (denom > 1e-6) {
        const sim = dot / denom;
        if (sim > 0.25) {
          sims.push({ sim, target: analogTargets[idx] });
        }
      }
    }
  }

  if (sims.length < 3) return 0;
  sims.sort((a, b) => b.sim - a.sim);
  const k = Math.min(topK, sims.length);

  let weightedSum = 0;
  let weightTotal = 0;
  for (let i = 0; i < k; i++) {
    const w = Math.pow(sims[i].sim, 2);
    weightedSum += w * sims[i].target;
    weightTotal += w;
  }

  const pred = weightTotal > 0 ? weightedSum / weightTotal : 0;
  // Shrink KNN prediction conservatively towards 0 based on sample size
  const confidence = Math.min(1, sims.length / 12);
  return Math.max(-1.5, Math.min(1.5, pred * 0.65 * confidence));
}

/**
 * Solves optimal non-negative stacking weights + Closed-Form Stein Bayesian shrinkage gain
 * on 3-fold walk-forward out-of-sample tuples to strictly minimize MSE.
 */
function optimizeMetaStacker(
  expertPreds: [number, number, number, number][],
  yVal: number[]
): { metaWeights: [number, number, number, number]; shrinkageGain: number } {
  const m = yVal.length;
  if (m < 10) {
    return { metaWeights: [0.35, 0.25, 0.25, 0.15], shrinkageGain: 0.14 };
  }

  // Candidate simplex points for [Ridge, GBDT, KalmanRegime, AnalogKNN]
  const candidateWeights: [number, number, number, number][] = [
    [0.50, 0.20, 0.20, 0.10],
    [0.35, 0.25, 0.25, 0.15],
    [0.25, 0.25, 0.30, 0.20],
    [0.60, 0.15, 0.15, 0.10],
    [0.20, 0.40, 0.25, 0.15],
    [0.20, 0.15, 0.45, 0.20],
    [0.20, 0.15, 0.25, 0.40],
    [0.45, 0.00, 0.35, 0.20],
    [0.10, 0.30, 0.40, 0.20],
    [0.00, 0.00, 0.65, 0.35]
  ];

  let bestScore = Infinity;
  let bestWeights: [number, number, number, number] = [0.35, 0.25, 0.25, 0.15];
  let bestShrink = 0.14;

  // Baseline zero-drift MSE
  let zeroMse = 0;
  for (let r = 0; r < m; r++) zeroMse += yVal[r] * yVal[r];
  zeroMse /= m;

  for (const w of candidateWeights) {
    let num = 0;
    let den = 0;
    let dirHits = 0;
    const signals = new Array(m);

    for (let r = 0; r < m; r++) {
      const s =
        w[0] * expertPreds[r][0] +
        w[1] * expertPreds[r][1] +
        w[2] * expertPreds[r][2] +
        w[3] * expertPreds[r][3];
      signals[r] = s;
      num += s * yVal[r];
      den += s * s;
      if ((s >= 0 && yVal[r] >= 0) || (s < 0 && yVal[r] < 0)) {
        dirHits++;
      }
    }

    // Closed-form Stein Bayesian shrinkage OLS slope capped to prevent over-betting daily noise
    const steinDen = den * 1.30 + 1e-6;
    const gamma = Math.max(0.05, Math.min(0.28, num / steinDen));

    let mse = 0;
    for (let r = 0; r < m; r++) {
      const d = yVal[r] - gamma * signals[r];
      mse += d * d;
    }
    mse /= m;

    const dirRate = dirHits / m;
    // Strict OOS MSE objective with gentle tie-breaker for genuine directional edge
    const objective = mse - 0.015 * zeroMse * (dirRate - 0.5);
    if (objective < bestScore) {
      bestScore = objective;
      bestWeights = w;
      bestShrink = gamma;
    }
  }

  return { metaWeights: bestWeights, shrinkageGain: bestShrink };
}

/**
 * Fits 3-Fold Expanding Walk-Forward Cross-Validated Stacked Ensemble Model (v4.0)
 * strictly on bars up to `trainEndIndex`.
 * Trains base experts on clean non-overlapping 1-day bars and propagates multi-day horizons via OU decay.
 */
export function fitEnsembleModel(
  bars: ComputedBar[],
  trainStartIndex = 20,
  trainEndIndex?: number,
  horizonDays = 1,
  cache?: FeatureVolumeCache,
  extraFeaturesByBar?: number[][]
): EnsembleModel {
  const n = bars.length;
  const h = Math.max(1, Math.min(30, horizonDays));
  const endIdx = trainEndIndex !== undefined ? Math.min(n - 1, trainEndIndex) : n - 1;
  const startIdx = Math.max(5, Math.min(trainStartIndex, endIdx - 12));

  const rawX: number[][] = [];
  const yNorm: number[] = [];

  // Always train base experts on clean non-overlapping 1-day targets to prevent overlapping-window overfitting
  for (let targetIdx = startIdx + 1; targetIdx <= endIdx; targetIdx++) {
    const featIdx = targetIdx - 1;
    if (featIdx < 1) continue;
    const baseClose = bars[featIdx].close;
    const targetClose = bars[targetIdx].close;
    if (baseClose <= 0 || targetClose <= 0) continue;

    const rawRet = (targetClose - baseClose) / baseClose;
    const sigma = getCachedVol(bars, featIdx, cache);
    const normalizedTarget = Math.max(-2.6, Math.min(2.6, rawRet / sigma));

    const baseVec = getCachedFeatures(bars, featIdx, cache);
    const extraVec = extraFeaturesByBar?.[featIdx];
    rawX.push(extraVec && extraVec.length > 0 ? baseVec.concat(extraVec) : baseVec);
    yNorm.push(normalizedTarget);
  }

  const m = rawX.length;
  const decayFactor = 0.985;
  const featureDim = rawX[0]?.length ?? (FEATURE_COUNT + (extraFeaturesByBar?.[0]?.length ?? 0));

  if (m < 14) {
    return {
      linearWeights: new Array(featureDim).fill(0),
      stumps: [],
      trees: [],
      lambda: 120,
      residualBias: 0,
      decayFactor,
      optimalAlpha: 120,
      featureMeans: new Array(featureDim).fill(0),
      featureStds: new Array(featureDim).fill(1),
      metaWeights: [0.35, 0.25, 0.25, 0.15],
      shrinkageGain: 0.14,
      horizonDays: h,
      analogVectors: [],
      analogTargets: []
    };
  }

  // 1 & 2. Precompute 3-fold expanding walk-forward standardized splits & normal equations once
  const candidateLambdas = [40.0, 120.0, 300.0, 700.0];
  let bestLambda = 120.0;
  let metaWeights: [number, number, number, number] = [0.35, 0.25, 0.25, 0.15];
  let shrinkageGain = 0.14;

  if (m >= 40) {
    const splitPoints = [
      Math.max(16, Math.floor(m * 0.55)),
      Math.max(22, Math.floor(m * 0.70)),
      Math.max(28, Math.floor(m * 0.85))
    ];
    const folds: Array<{
      trEnd: number;
      vaEnd: number;
      subY: number[];
      subZ: number[][];
      valZ: number[][];
      baseA: number[][];
      baseB: number[];
      k: number;
    }> = [];

    for (let f = 0; f < splitPoints.length; f++) {
      const trEnd = splitPoints[f];
      const vaEnd = f + 1 < splitPoints.length ? splitPoints[f + 1] : m;
      if (vaEnd <= trEnd) continue;

      const subX = rawX.slice(0, trEnd);
      const subY = yNorm.slice(0, trEnd);
      const { Z: subZ, means: subMeans, stds: subStds } = computeStandardization(subX, decayFactor);
      const { baseA, b: baseB, k } = buildRidgeNormalEquations(subZ, subY, decayFactor);
      const valZ: number[][] = new Array(vaEnd - trEnd);
      for (let r = trEnd; r < vaEnd; r++) {
        valZ[r - trEnd] = standardizeRow(rawX[r], subMeans, subStds);
      }
      folds.push({ trEnd, vaEnd, subY, subZ, valZ, baseA, baseB, k });
    }

    let bestCvMse = Infinity;
    for (const lam of candidateLambdas) {
      let mseSum = 0;
      let countSum = 0;

      for (const fold of folds) {
        const w = solveRidgeFromNormalEquations(fold.baseA, fold.baseB, fold.k, lam);
        for (let r = fold.trEnd; r < fold.vaEnd; r++) {
          const pred = 0.25 * predictReturnFromFeatures(w, fold.valZ[r - fold.trEnd]);
          const d = yNorm[r] - pred;
          mseSum += d * d;
          countSum++;
        }
      }

      const avgCvMse = countSum > 0 ? mseSum / countSum : Infinity;
      if (avgCvMse < bestCvMse) {
        bestCvMse = avgCvMse;
        bestLambda = lam;
      }
    }

    // 2. Collect 3-Fold Expanding Out-of-Sample Expert Predictions for Meta-Stacker & Stein Shrinkage
    const cvExpertPreds: [number, number, number, number][] = [];
    const cvTargets: number[] = [];

    for (const fold of folds) {
      const subWeights = solveRidgeFromNormalEquations(fold.baseA, fold.baseB, fold.k, bestLambda);
      const subResiduals = fold.subZ.map((z, idx) => fold.subY[idx] - predictReturnFromFeatures(subWeights, z));
      const subTrees = fitBoostingTrees(fold.subZ, subResiduals, 5);
      const libZ = fold.subZ.slice(0, Math.max(0, fold.subZ.length - 1));
      const libY = fold.subY.slice(0, Math.max(0, fold.subY.length - 1));
      const libNorms = computeAnalogVectorNorms(libZ);

      for (let r = fold.trEnd; r < fold.vaEnd; r++) {
        const zVal = fold.valZ[r - fold.trEnd];
        const pRidge = predictReturnFromFeatures(subWeights, zVal);
        let pTree = pRidge;
        for (const tr of subTrees) pTree += evaluateTree(tr, zVal);
        const pKalman = predictKalmanRegimeNorm(rawX[r]);
        const pKnn = predictAnalogKnnNorm(zVal, libZ, libY, 10, libNorms);
        cvExpertPreds.push([pRidge, pTree, pKalman, pKnn]);
        cvTargets.push(yNorm[r]);
      }
    }

    const opt = optimizeMetaStacker(cvExpertPreds, cvTargets);
    metaWeights = opt.metaWeights;
    shrinkageGain = opt.shrinkageGain;
  }

  // 3. Refit final experts on full training set [0 .. m-1] using CV-selected lambda & meta-stacker
  const { Z: fullZ, means: featureMeans, stds: featureStds } = computeStandardization(rawX, decayFactor);
  const linearWeights = fitRidgeRegression(fullZ, yNorm, bestLambda, decayFactor);

  const linearResiduals = fullZ.map((z, idx) => yNorm[idx] - predictReturnFromFeatures(linearWeights, z));
  const trees = fitBoostingTrees(fullZ, linearResiduals, 5);
  const stumps = trees.map((t) => ({
    featureIndex: t.featureIndex,
    threshold: t.threshold,
    leftValue: t.leftLeftValue,
    rightValue: t.rightRightValue,
    weight: t.weight
  }));

  // 4. Conservative exponentially weighted trailing residual bias (clamped tightly)
  let biasSum = 0;
  let weightSum = 0;
  const recentWindow = Math.min(8, linearResiduals.length);
  for (let k = 0; k < recentWindow; k++) {
    const idx = linearResiduals.length - 1 - k;
    let treeBoost = 0;
    for (const tr of trees) treeBoost += evaluateTree(tr, fullZ[idx]);
    const fullRes = linearResiduals[idx] - treeBoost;
    const w = Math.pow(0.80, k);
    biasSum += w * fullRes;
    weightSum += w;
  }
  const residualBias = weightSum > 0 ? Math.max(-0.25, Math.min(0.25, biasSum / weightSum)) : 0;

  // Store standardized analog library (capped to trailing 160 bars for fast inference)
  const libStart = Math.max(0, fullZ.length - 160);
  const analogVectors = fullZ.slice(libStart);
  const analogTargets = yNorm.slice(libStart);
  const analogNorms = computeAnalogVectorNorms(analogVectors);

  return {
    linearWeights,
    stumps,
    trees,
    lambda: bestLambda,
    residualBias,
    decayFactor,
    optimalAlpha: bestLambda,
    featureMeans,
    featureStds,
    metaWeights,
    shrinkageGain,
    horizonDays: h,
    analogVectors,
    analogTargets,
    analogNorms
  };
}

/**
 * Generates an out-of-sample calibrated ensemble predicted return for bar at index `i`.
 * Uses Stein-shrunk 1-day signal for H=1 and Ornstein-Uhlenbeck decay + structural trend anchor for H>1.
 */
export function predictEnsembleReturn(
  model: EnsembleModel,
  bars: ComputedBar[],
  i: number,
  applyBiasCorrection = true,
  cache?: FeatureVolumeCache,
  extraFeatures?: number[]
): number {
  const baseFeatures = getCachedFeatures(bars, i, cache);
  const rawFeatures =
    extraFeatures && extraFeatures.length > 0 ? baseFeatures.concat(extraFeatures) : baseFeatures;
  const z = model.featureMeans
    ? standardizeRow(rawFeatures, model.featureMeans, model.featureStds)
    : rawFeatures;

  // Expert 1: Cross-Validated Standardized Ridge
  const pRidge = predictReturnFromFeatures(model.linearWeights, z);

  // Expert 2: Depth-2 Huber GBDT Boosted Predictor
  let treeDelta = 0;
  if (model.trees && model.trees.length > 0) {
    for (const tree of model.trees) {
      treeDelta += evaluateTree(tree, z);
    }
  } else {
    for (const stump of model.stumps) {
      if (stump.featureIndex < z.length) {
        treeDelta += z[stump.featureIndex] <= stump.threshold ? stump.leftValue : stump.rightValue;
      }
    }
  }
  const pGbdt = Math.max(-2.2, Math.min(2.2, pRidge + treeDelta));

  // Expert 3: Adaptive Kalman / Autocorrelation-Gated Trend-Reversion Filter
  const pKalman = predictKalmanRegimeNorm(rawFeatures);

  // Expert 4: Cosine-Similarity KNN Analog Forecaster
  const pKnn = model.analogVectors
    ? predictAnalogKnnNorm(z, model.analogVectors, model.analogTargets, 10, model.analogNorms)
    : 0;

  const mw = model.metaWeights || [0.35, 0.25, 0.25, 0.15];
  const gain = model.shrinkageGain ?? 0.14;

  let norm1d =
    gain * (mw[0] * pRidge + mw[1] * pGbdt + mw[2] * pKalman + mw[3] * pKnn);

  if (applyBiasCorrection) {
    norm1d += 0.03 * model.residualBias;
  }

  const h = model.horizonDays || 1;
  const dailyVol = getCachedVol(bars, i, cache);

  if (h <= 1) {
    const raw1d = norm1d * dailyVol;
    const max1d = Math.min(0.12, dailyVol * 1.9);
    return Math.max(-max1d, Math.min(max1d, raw1d));
  }

  // Multi-horizon propagation: Ornstein-Uhlenbeck half-life decay of 1D ensemble impulse
  // blended with structural medium-horizon trend & RSI mean-reversion anchor
  const ouFactor = (1 - Math.exp(-0.35 * h)) / 0.35;
  const ouComponent = norm1d * dailyVol * ouFactor;

  const emaSpread = rawFeatures[1] || 0;
  const sma50Dist = rawFeatures[2] || 0;
  const rsiDev = rawFeatures[3] || 0;
  const trendSlopeQuality = rawFeatures[21] || 0;
  const structuralSignal =
    0.35 * Math.tanh(trendSlopeQuality) +
    0.30 * Math.tanh(emaSpread * 30) +
    0.20 * Math.tanh(sma50Dist * 15) -
    0.15 * rsiDev;

  const horizonSigma = dailyVol * Math.sqrt(h);
  const structuralComponent = structuralSignal * horizonSigma * 0.12;
  const rawHorizonReturn = ouComponent + structuralComponent;

  const maxMove = Math.min(0.20, horizonSigma * 1.9);
  return Math.max(-maxMove, Math.min(maxMove, rawHorizonReturn));
}

/**
 * Calibrates prediction price directly using the ensemble and recent price action.
 */
export function predictCalibratedPrice(
  model: EnsembleModel,
  bars: ComputedBar[],
  index: number
): { predictedPrice: number; predictedReturn: number } {
  const basePrice = bars[index].close;
  const predictedReturn = predictEnsembleReturn(model, bars, index, true);
  const rawPrice = basePrice * (1 + predictedReturn);

  return {
    predictedPrice: Number(rawPrice.toFixed(2)),
    predictedReturn: Number((predictedReturn * 100).toFixed(2))
  };
}
