import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { createApp, getJwtSecret } from '../server';
import { computeKS2Sample } from '../src/server/math/driftDetector';
import { computeCorrelationMatrix } from '../src/server/math/correlation';
import { computeAllIndicators, PriceBar } from '../src/server/math/indicators';
import {
  runModelEvaluation,
  computeProjectWideAccuracy,
  runAggregateModelEvaluation,
  clearEvaluationCaches,
  computeSummaryStats,
  computeWilson95Interval,
  computeBinomialOneSidedPValue,
  computeDateClusteredBootstrapCI,
  computeTwoSidedSignTestPValue,
  computeBreakdownStatsForEvaluations,
  buildModelAuditPayload,
  isModelEvaluationAvailable,
  checkPooledDirectionalSanity,
  DIRECTIONAL_SANITY_MIN_PCT,
  DIRECTIONAL_SANITY_MAX_PCT,
  evaluateSentimentAblationOnSeries
} from '../src/server/math/evaluation';
import {
  runConformalPrediction,
  MIN_CONFORMAL_BARS
} from '../src/server/math/conformal';
import { optimizePortfolioHoldings } from '../src/server/math/portfolioOptimizer';
import { DEFAULT_CONFORMAL_CONFIDENCE } from '../src/shared/modelConfig';
import { buildAuditCsv } from '../src/shared/auditExport';
import {
  acknowledgeAllTriggeredAlerts,
  acknowledgeTriggeredAlert,
  canToggleAlertRules,
  clearTriggerCooldowns,
  clearTriggeredAlertHistory,
  countTriggeredToday,
  countUnacknowledgedTriggeredAlerts,
  DEFAULT_ALERT_SOUND_PREFS,
  evaluateMeanReversionTrigger,
  evaluatePriceAlertTrigger,
  isMeanReversionAlertRule,
  isPriceAlertRule,
  readAlertSoundPreferences,
  readTriggeredAlertHistory,
  recordTriggeredAlert,
  setGlobalSoundMuted,
  shouldTriggerWithCooldown,
  subscribeAlertSoundPreferences,
  subscribeTriggeredAlertHistory
} from '../src/utils/alertNotifications';
import {
  BUILTIN_ALERT_TEMPLATES,
  buildAlertPayloadFromTemplate,
  deleteCustomAlertTemplate,
  readAlertTemplates,
  saveCustomAlertTemplate,
  subscribeAlertTemplates
} from '../src/utils/alertTemplates';
import { createAlertSchema, profileUpdateSchema } from '../src/server/middleware/validation';
import { AlertRule, DailyHitRecord, DailySentimentRecord, HistoricalBar, PortfolioHolding, isConformalPredictionAvailable } from '../src/types';

const TEST_JWT_SECRET = 'test-jwt-secret-key-at-least-32-characters-long';

describe('AlphaQuant Real App Auth, Rate Limiting & Security', () => {
  it('returns 401 on protected /api/auth/me with no token and with invalid token when ALLOW_DEMO_MODE is unset', async () => {
    const prevAllowDemo = process.env.ALLOW_DEMO_MODE;
    delete process.env.ALLOW_DEMO_MODE;

    try {
      const app = createApp({ jwtSecret: TEST_JWT_SECRET });

      const noTokenRes = await request(app).get('/api/auth/me');
      assert.equal(noTokenRes.status, 401);

      const badTokenRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer invalid.jwt.token');
      assert.equal(badTokenRes.status, 401);
    } finally {
      if (prevAllowDemo === undefined) delete process.env.ALLOW_DEMO_MODE;
      else process.env.ALLOW_DEMO_MODE = prevAllowDemo;
    }
  });

  it('resolves missing token to the demo user when ALLOW_DEMO_MODE=true', async () => {
    const prevAllowDemo = process.env.ALLOW_DEMO_MODE;
    process.env.ALLOW_DEMO_MODE = 'true';

    try {
      const app = createApp({ jwtSecret: TEST_JWT_SECRET });
      const res = await request(app).get('/api/auth/me');
      assert.equal(res.status, 200);
      assert.equal(res.body.email, 'alex.morgan@alphaquant.ai');
      assert.equal(res.body.isDemoUser, true);
    } finally {
      if (prevAllowDemo === undefined) delete process.env.ALLOW_DEMO_MODE;
      else process.env.ALLOW_DEMO_MODE = prevAllowDemo;
    }
  });

  it('rejects wrong demo password with 401 and accepts correct password with JWT token', async () => {
    const prevAllowDemo = process.env.ALLOW_DEMO_MODE;
    delete process.env.ALLOW_DEMO_MODE;

    try {
      const app = createApp({ jwtSecret: TEST_JWT_SECRET });

      const badLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'alex.morgan@alphaquant.ai', password: 'wrong-password' });
      assert.equal(badLogin.status, 401);

      const goodLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'alex.morgan@alphaquant.ai', password: 'demo1234' });
      assert.equal(goodLogin.status, 200);
      assert.ok(typeof goodLogin.body.token === 'string' && goodLogin.body.token.length > 20);
    } finally {
      if (prevAllowDemo === undefined) delete process.env.ALLOW_DEMO_MODE;
      else process.env.ALLOW_DEMO_MODE = prevAllowDemo;
    }
  });

  it('returns 429 on the 6th rapid request to /api/auth/login', async () => {
    const app = createApp({ jwtSecret: TEST_JWT_SECRET, allowDemoMode: false });

    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'alex.morgan@alphaquant.ai', password: 'wrong-password' });
      assert.equal(res.status, 401, `Attempt ${attempt} should return 401 before rate limit`);
    }

    const sixthRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alex.morgan@alphaquant.ai', password: 'wrong-password' });
    assert.equal(sixthRes.status, 429, '6th rapid login attempt must return HTTP 429');
  });

  it('rejects missing, short, and known placeholder JWT_SECRET values in production mode', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSecret = process.env.JWT_SECRET;
    process.env.NODE_ENV = 'production';

    try {
      delete process.env.JWT_SECRET;
      assert.throws(() => getJwtSecret(), /required/i);

      process.env.JWT_SECRET = 'too-short-secret';
      assert.throws(() => getJwtSecret(), /32 characters/i);

      process.env.JWT_SECRET = 'super_secret_jwt_alphaquant_key_replace_in_production_32char_min';
      assert.throws(() => getJwtSecret(), /placeholder/i);

      process.env.JWT_SECRET = 'a_valid_random_production_secret_with_more_than_32_characters_123';
      assert.equal(getJwtSecret(), 'a_valid_random_production_secret_with_more_than_32_characters_123');
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevSecret;
    }
  });
});

describe('AlphaQuant Quantitative Model Evaluation (Real Function & Fixture)', () => {
  const fixturePath = path.resolve(process.cwd(), 'tests/fixtures/synthetic_ohlcv.json');
  const rawBars: PriceBar[] = JSON.parse(fs.readFileSync(fixturePath, 'utf-8'));

  it('maintains strict walk-forward causality, computes coverage from backtestSeries, and includes all baselines', () => {
    const computedBars = computeAllIndicators(rawBars);
    const evalBaseline = runModelEvaluation(computedBars, 'SYNTH.TEST');

    assert.ok(evalBaseline.backtestSeries.length > 20, 'Expected non-trivial backtestSeries');
    assert.ok(evalBaseline.conformalCoverage !== undefined);
    assert.ok(
      evalBaseline.conformalCoverage >= 0 && evalBaseline.conformalCoverage <= 100,
      'Conformal coverage must be between 0 and 100'
    );

    // Verify conformalCoverage matches the empirical in-bounds fraction of backtestSeries
    const inBounds = evalBaseline.backtestSeries.filter(
      (pt) => pt.actual >= pt.lower && pt.actual <= pt.upper
    ).length;
    const expectedCoverage = Number(((inBounds / evalBaseline.backtestSeries.length) * 100).toFixed(1));
    assert.equal(evalBaseline.conformalCoverage, expectedCoverage);

    // (a) Walk-forward causality: changing bars strictly AFTER targetIdx must not alter prediction for targetIdx
    const testStartIndex = rawBars.length - evalBaseline.backtestSeries.length;
    const offset = 10;
    const targetIdx = testStartIndex + offset;

    const mutatedRawBars: PriceBar[] = rawBars.map((bar, idx) => {
      if (idx <= targetIdx) return { ...bar };
      return {
        ...bar,
        open: Number((bar.open * 4.5).toFixed(2)),
        high: Number((bar.high * 4.8).toFixed(2)),
        low: Number((bar.low * 4.2).toFixed(2)),
        close: Number((bar.close * 4.6).toFixed(2)),
        volume: bar.volume * 8,
      };
    });

    const evalMutated = runModelEvaluation(computeAllIndicators(mutatedRawBars), 'SYNTH.TEST');
    assert.equal(
      evalMutated.backtestSeries[offset].predicted,
      evalBaseline.backtestSeries[offset].predicted,
      'Changing bars strictly after bar i must not alter predicted price for bar i'
    );
    assert.equal(
      evalMutated.backtestSeries[offset].lower,
      evalBaseline.backtestSeries[offset].lower,
      'Changing bars strictly after bar i must not alter lower bound for bar i'
    );
    assert.equal(
      evalMutated.backtestSeries[offset].upper,
      evalBaseline.backtestSeries[offset].upper,
      'Changing bars strictly after bar i must not alter upper bound for bar i'
    );

    // (c) Verify all required baselines are present
    const modelNames = evalBaseline.comparison.map((c) => c.model);
    assert.ok(modelNames.some((m) => m.includes('AlphaQuant Production')), 'Production model row missing');
    assert.ok(modelNames.some((m) => m.includes('SMA-20')), 'SMA baseline row missing');
    assert.ok(modelNames.some((m) => m.includes('Linear Model (OLS)')), 'OLS baseline row missing');
    const naiveRow = evalBaseline.comparison.find((c) => c.model.includes('Naive Last-Price'));
    assert.ok(naiveRow, 'Naive Last-Price baseline row missing');
    assert.equal(naiveRow.directionalAccuracy, null, 'Naive Last-Price directionalAccuracy must be null');

    const alwaysUpRow = evalBaseline.comparison.find((c) => c.model === 'Always Up');
    assert.ok(alwaysUpRow, 'Always Up directional baseline row missing');
    assert.equal(typeof alwaysUpRow.directionalAccuracy, 'number');

    const persistRow = evalBaseline.comparison.find((c) => c.model.includes('Persistence'));
    assert.ok(persistRow, 'Persistence directional baseline row missing');
    assert.equal(typeof persistRow.directionalAccuracy, 'number');

    // (d) Item 1: naivePriceAccuracy = 100 - naiveMape and skill = 1 - mae/naiveMae within 1e-9
    assert.ok(typeof evalBaseline.naiveMape === 'number' && Number.isFinite(evalBaseline.naiveMape));
    assert.ok(typeof evalBaseline.naivePriceAccuracy === 'number' && Number.isFinite(evalBaseline.naivePriceAccuracy));
    assert.ok(
      Math.abs(evalBaseline.naivePriceAccuracy - (100 - evalBaseline.naiveMape)) < 1e-9,
      `Expected naivePriceAccuracy === 100 - naiveMape, got ${evalBaseline.naivePriceAccuracy} vs ${100 - evalBaseline.naiveMape}`
    );
    assert.ok(typeof naiveRow.mae === 'number' && naiveRow.mae > 0);
    assert.ok(typeof evalBaseline.mae === 'number' && evalBaseline.mae > 0);
    assert.ok(typeof evalBaseline.maeSkillVsNaive === 'number');
    assert.ok(
      Math.abs(evalBaseline.maeSkillVsNaive - (1 - evalBaseline.mae / naiveRow.mae)) < 1e-9,
      `Expected maeSkillVsNaive === 1 - mae/naiveMae, got ${evalBaseline.maeSkillVsNaive}`
    );
    assert.ok(typeof naiveRow.rmse === 'number' && naiveRow.rmse > 0);
    assert.ok(typeof evalBaseline.rmse === 'number' && evalBaseline.rmse > 0);
    assert.ok(typeof evalBaseline.rmseSkillVsNaive === 'number');
    assert.ok(
      Math.abs(evalBaseline.rmseSkillVsNaive - (1 - evalBaseline.rmse / naiveRow.rmse)) < 1e-9,
      `Expected rmseSkillVsNaive === 1 - rmse/naiveRmse, got ${evalBaseline.rmseSkillVsNaive}`
    );
    assert.equal(naiveRow.mape, evalBaseline.naiveMape);
    assert.equal(naiveRow.priceAccuracy, evalBaseline.naivePriceAccuracy);
    assert.equal(evalBaseline.currency, 'USD');
  });

  it('refuses evaluation on synthetic series and returns 503 when no live market data is available', async () => {
    const computedBars = computeAllIndicators(rawBars);

    // 1. Direct evaluation refuses synthetic provenance
    assert.throws(() => runModelEvaluation(computedBars, 'SYNTH.TEST', 'synthetic'), /synthetic/i);

    // 2. Project-wide accuracy & aggregate evaluation skip synthetic and return { available: false }
    clearEvaluationCaches();
    const synthFetcher = async () => ({ bars: computedBars, source: 'synthetic' as const });

    const projUnavailable = await computeProjectWideAccuracy(synthFetcher, ['AAA', 'BBB']);
    assert.equal(projUnavailable.available, false);
    assert.equal(projUnavailable.reason, 'No live market data');
    assert.equal(projUnavailable.evaluatedAssetsCount, 0);

    const aggUnavailable = await runAggregateModelEvaluation(synthFetcher, [{ ticker: 'AAA', name: 'AAA' }]);
    assert.equal(aggUnavailable.available, false);
    assert.equal(aggUnavailable.reason, 'No live market data');
    assert.equal(aggUnavailable.evaluatedAssetsCount, 0);

    // 3. Mixed: only live series are evaluated, synthetic series are skipped
    clearEvaluationCaches();
    const mixedFetcher = async (ticker: string) => ({
      bars: computedBars,
      source: ticker === 'LIVE.NS' ? ('live' as const) : ('synthetic' as const)
    });
    const projMixed = await computeProjectWideAccuracy(mixedFetcher, ['FAKE1', 'LIVE.NS', 'FAKE2']);
    assert.equal(projMixed.available, true);
    assert.equal(projMixed.dataSource, 'live');
    assert.equal(projMixed.evaluatedAssetsCount, 1);

    // 4. Real Express endpoints return 503 with explicit reason when only synthetic data exists
    clearEvaluationCaches();
    const app = createApp({
      jwtSecret: TEST_JWT_SECRET,
      fetchHistoryWithSource: synthFetcher
    });

    const singleRes = await request(app).get('/api/model/metrics?ticker=NVDA');
    assert.equal(singleRes.status, 503);
    assert.equal(singleRes.body.available, false);
    assert.equal(singleRes.body.reason, 'No live market data');

    const allRes = await request(app).get('/api/model/metrics?ticker=ALL');
    assert.equal(allRes.status, 503);
    assert.equal(allRes.body.available, false);
    assert.equal(allRes.body.reason, 'No live market data');

    const accRes = await request(app).get('/api/metrics/accuracy');
    assert.equal(accRes.status, 503);
    assert.equal(accRes.body.available, false);
    assert.equal(accRes.body.reason, 'No live market data');

    clearEvaluationCaches();
  });

  it('refuses fabricated fallback bounds in runConformalPrediction and returns 422 when history < MIN_CONFORMAL_BARS', async () => {
    const shortBars = computeAllIndicators(rawBars.slice(0, 12));
    const directRes = runConformalPrediction(shortBars, 'SHORT.TEST');
    assert.equal(directRes.available, false);
    assert.equal(isConformalPredictionAvailable(directRes), false);
    assert.ok(
      'reason' in directRes && directRes.reason.includes(`>= ${MIN_CONFORMAL_BARS}`),
      `Expected reason mentioning >= ${MIN_CONFORMAL_BARS}, got ${JSON.stringify(directRes)}`
    );
    assert.equal('lowerBound' in directRes, false, 'Unavailable response must not fabricate lowerBound');
    assert.equal('upperBound' in directRes, false, 'Unavailable response must not fabricate upperBound');

    // Verify full history still produces valid prediction intervals
    const fullBars = computeAllIndicators(rawBars);
    const okRes = runConformalPrediction(fullBars, 'SYNTH.TEST');
    assert.equal(isConformalPredictionAvailable(okRes), true);

    // Verify HTTP endpoint GET /api/predictions/:ticker returns 422 with reason
    const app = createApp({
      jwtSecret: TEST_JWT_SECRET,
      fetchHistoryWithSource: async () => ({ bars: shortBars, source: 'live' as const })
    });
    const apiRes = await request(app).get('/api/predictions/NVDA');
    assert.equal(apiRes.status, 422);
    assert.equal(apiRes.body.available, false);
    assert.ok(String(apiRes.body.reason).includes(`>= ${MIN_CONFORMAL_BARS}`));
  });
});

describe('Kolmogorov-Smirnov 2-Sample Test', () => {
  it('computes exact KS statistic and p-value for identical and shifted distributions', () => {
    const sampleA = [1.2, 1.4, 1.5, 1.3, 1.6, 1.4, 1.5];
    const sampleIdentical = [1.2, 1.4, 1.5, 1.3, 1.6, 1.4, 1.5];
    const identicalKS = computeKS2Sample(sampleA, sampleIdentical);
    assert.equal(identicalKS.ksStatistic, 0, 'Identical distributions must have KS statistic of 0');
    assert.equal(identicalKS.pValue, 1.0, 'Identical distributions must have p-value of 1.0');

    const sampleShifted = [10.1, 10.5, 10.8, 11.2, 10.9, 11.5, 12.0];
    const shiftedKS = computeKS2Sample(sampleA, sampleShifted);
    assert.equal(shiftedKS.ksStatistic, 1.0, 'Disjoint distributions must have KS statistic of 1.0');
    assert.ok(shiftedKS.pValue < 0.05, 'Disjoint distributions must indicate statistical significance (p < 0.05)');
  });
});

describe('Correlation Matrix Engine', () => {
  it('computes identity diagonal and bounded [-1, 1] pairwise correlations', () => {
    const makeBars = (base: number, step: number): HistoricalBar[] => {
      return Array.from({ length: 65 }, (_, i) => ({
        date: `2026-01-${String(i + 1).padStart(2, '0')}`,
        open: base + i * step,
        high: base + i * step + 1,
        low: base + i * step - 1,
        close: base + i * step,
        volume: 100000
      }));
    };
    const historyMap = {
      'RELIANCE.NS': makeBars(2500, 5),
      'TCS.NS': makeBars(3500, 7)
    };
    const corrResult = computeCorrelationMatrix(['RELIANCE.NS', 'TCS.NS'], historyMap, {
      'RELIANCE.NS': 'Bullish',
      'TCS.NS': 'Bullish'
    });
    assert.equal(corrResult.matrix[0][0], 1.0, 'Self-correlation must be 1.0');
    assert.equal(corrResult.matrix[1][1], 1.0, 'Self-correlation must be 1.0');
    assert.ok(corrResult.matrix[0][1] >= -1.0 && corrResult.matrix[0][1] <= 1.0, 'Correlation must be in [-1, 1]');
  });
});

describe('Portfolio Optimizer Reproducibility', () => {
  it('returns identical weights and lookback metadata across identical calls', () => {
    const makeSeries = (start: number, drift: number, amp: number): HistoricalBar[] =>
      Array.from({ length: 110 }, (_, i) => {
        const close = Number((start + i * drift + Math.sin(i * 0.4) * amp).toFixed(2));
        return {
          date: `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
          open: close - 0.5,
          high: close + 1.0,
          low: close - 1.0,
          close,
          volume: 100000
        };
      });

    const holdings: PortfolioHolding[] = [
      {
        id: 'h1',
        ticker: 'AAPL',
        companyName: 'Apple Inc',
        quantity: 10,
        avgBuyPrice: 180,
        currentPrice: 200,
        totalInvested: 1800,
        currentValue: 2000,
        pnl: 200,
        pnlPercent: 11.1,
        purchaseDate: '2026-01-01'
      },
      {
        id: 'h2',
        ticker: 'NVDA',
        companyName: 'NVIDIA Corp',
        quantity: 15,
        avgBuyPrice: 100,
        currentPrice: 140,
        totalInvested: 1500,
        currentValue: 2100,
        pnl: 600,
        pnlPercent: 40.0,
        purchaseDate: '2026-01-01'
      },
      {
        id: 'h3',
        ticker: 'MSFT',
        companyName: 'Microsoft Corp',
        quantity: 5,
        avgBuyPrice: 400,
        currentPrice: 420,
        totalInvested: 2000,
        currentValue: 2100,
        pnl: 100,
        pnlPercent: 5.0,
        purchaseDate: '2026-01-01'
      }
    ];

    const histMap: Record<string, HistoricalBar[]> = {
      AAPL: makeSeries(150, 0.45, 2.5),
      NVDA: makeSeries(90, 0.50, 4.0),
      MSFT: makeSeries(350, 0.60, 3.0)
    };

    const run1 = optimizePortfolioHoldings(holdings, histMap, 'max_sharpe', 0.05, 0.55, 0.04);
    const run2 = optimizePortfolioHoldings(holdings, histMap, 'max_sharpe', 0.05, 0.55, 0.04);

    assert.equal(run1.lookbackDays, 90);
    assert.equal(run1.covarianceShrinkage, 0.2);
    assert.deepEqual(
      run1.suggestions.map((s) => ({ ticker: s.ticker, optimalWeightPct: s.optimalWeightPct, action: s.action })),
      run2.suggestions.map((s) => ({ ticker: s.ticker, optimalWeightPct: s.optimalWeightPct, action: s.action }))
    );
  });
});

describe('Model Config & Renamed Strategy Endpoints', () => {
  it('uses ensemble_conformal strategy name and unified 90% default coverage', async () => {
    const fixturePath = path.resolve(process.cwd(), 'tests/fixtures/synthetic_ohlcv.json');
    const rawBars: PriceBar[] = JSON.parse(fs.readFileSync(fixturePath, 'utf-8'));
    const computedBars = computeAllIndicators(rawBars);

    const app = createApp({
      jwtSecret: TEST_JWT_SECRET,
      fetchHistoryWithSource: async () => ({ bars: computedBars, source: 'live' as const })
    });

    const healthRes = await request(app).get('/api/model/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.body.conformalCoverageTarget, DEFAULT_CONFORMAL_CONFIDENCE);
    assert.ok(String(healthRes.body.predictionEngine).includes('AlphaQuant Ensemble'));

    const backtestRes = await request(app).get('/api/backtest/automated?ticker=AAPL&strategy=ensemble_conformal');
    assert.equal(backtestRes.status, 200);
    assert.equal(backtestRes.body.strategyName, 'AlphaQuant Ensemble + Split-Conformal Quantile Strategy');

    const defaultBacktestRes = await request(app).get('/api/backtest/automated?ticker=AAPL');
    assert.equal(defaultBacktestRes.status, 200);
    assert.equal(defaultBacktestRes.body.strategyName, 'AlphaQuant Ensemble + Split-Conformal Quantile Strategy');
  });
});

describe('Statistical Power, 2-Year Evaluation Window, Wilson CI, Binomial Test & Model Audit API', () => {
  function generateDeterministic2YearBars(count = 520, slope = 0.08): HistoricalBar[] {
    const startMs = Date.UTC(2024, 0, 2);
    const bars: HistoricalBar[] = [];
    let price = 120.0;
    let dayOffset = 0;

    while (bars.length < count) {
      const d = new Date(startMs + dayOffset * 86400_000);
      dayOffset++;
      const dow = d.getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const idx = bars.length;
      const ret = 0.0004 + Math.sin(idx * 0.27) * 0.011 + slope * 0.001;
      const open = Number((price * (1 + Math.cos(idx * 0.19) * 0.002)).toFixed(2));
      price = Math.max(10, price * (1 + ret));
      const close = Number(price.toFixed(2));
      const high = Number((Math.max(open, close) * 1.008).toFixed(2));
      const low = Number((Math.min(open, close) * 0.992).toFixed(2));
      bars.push({
        date: d.toISOString().split('T')[0],
        open,
        high,
        low,
        close,
        volume: 1_500_000 + (idx % 17) * 50_000
      });
    }
    return bars;
  }

  it('computes accurate summary stats, Wilson 95% CI, and exact one-sided binomial p-values even at large n', () => {
    const stats = computeSummaryStats([10, 20, 30, 40]);
    assert.equal(stats.mean, 25);
    assert.equal(stats.median, 25);
    assert.equal(stats.min, 10);
    assert.equal(stats.max, 40);

    // 60/100 Wilson 95% CI is approx [50.20%, 69.06%]
    const [ciLo, ciHi] = computeWilson95Interval(60, 100);
    assert.ok(ciLo > 49.5 && ciLo < 51.0, `Expected lower ~50.2, got ${ciLo}`);
    assert.ok(ciHi > 68.5 && ciHi < 69.8, `Expected upper ~69.06, got ${ciHi}`);

    // Exact binomial test P(X >= 9 | n=10, p=0.5) = (10 + 1) / 1024 = 0.0107421875
    const pSmall = computeBinomialOneSidedPValue(9, 10, 0.5);
    assert.ok(Math.abs(pSmall - 11 / 1024) < 1e-9, `Expected 11/1024, got ${pSmall}`);

    // Large n = 6000 pooled test predictions must stay finite in [0, 1]
    const pLarge = computeBinomialOneSidedPValue(3300, 6000, 0.52);
    assert.ok(Number.isFinite(pLarge) && pLarge >= 0 && pLarge <= 1);
    assert.ok(pLarge < 0.001);

    // Exact two-sided sign test against p = 0.5 verified against hand computation
    // n = 10, wins = 9, losses = 1 => 2 * (1 + 10) / 1024 = 22 / 1024
    const pSign9of10 = computeTwoSidedSignTestPValue(9, 1);
    assert.ok(Math.abs(pSign9of10 - 22 / 1024) < 1e-9, `Expected 22/1024, got ${pSign9of10}`);

    // n = 10, wins = 8, losses = 2 => 2 * (1 + 10 + 45) / 1024 = 112 / 1024
    const pSign8of10 = computeTwoSidedSignTestPValue(8, 2);
    assert.ok(Math.abs(pSign8of10 - 112 / 1024) < 1e-9, `Expected 112/1024, got ${pSign8of10}`);

    // Symmetric tie returns 1.0
    assert.equal(computeTwoSidedSignTestPValue(5, 5), 1);
    assert.equal(computeTwoSidedSignTestPValue(0, 0), 1);
  });

  it('computes deterministic date-clustered bootstrap 95% CI that contains the point estimate', () => {
    const sampleSeries: DailyHitRecord[][] = Array.from({ length: 5 }, (_a, assetIdx) =>
      Array.from({ length: 40 }, (_d, dayIdx) => {
        const date = `2026-03-${String((dayIdx % 28) + 1).padStart(2, '0')}-${Math.floor(dayIdx / 28)}`;
        // Deterministic pattern where model generally beats Always-Up with varying daily cross-sectional correlation
        const marketUp = (dayIdx + assetIdx) % 3 !== 0;
        const modelHit = (dayIdx * 7 + assetIdx * 3) % 10 < 7;
        return { date, modelHit, alwaysUpHit: marketUp };
      })
    );

    const runA = computeDateClusteredBootstrapCI(sampleSeries);
    const runB = computeDateClusteredBootstrapCI(sampleSeries);

    assert.equal(runA.resamples, 2000);
    assert.deepEqual(runA.ci95, runB.ci95, 'Date-clustered bootstrap CI must be deterministic');
    assert.equal(runA.probEdgePositive, runB.probEdgePositive, 'Bootstrap P(edge > 0) must be deterministic');
    assert.ok(
      runA.ci95[0] <= runA.pointEdgePct && runA.pointEdgePct <= runA.ci95[1],
      `Expected bootstrap CI [${runA.ci95[0]}, ${runA.ci95[1]}] to contain point edge ${runA.pointEdgePct}`
    );
    assert.ok(runA.probEdgePositive >= 0 && runA.probEdgePositive <= 1);
  });

  it('uses >= 120 trading day walk-forward test window on 2-year history and aggregates across ALL live catalog tickers', async () => {
    const raw520 = generateDeterministic2YearBars(520);
    const computed520 = computeAllIndicators(raw520);

    const singleEval = runModelEvaluation(computed520, 'TEST2Y.NS', 'live');
    assert.ok(singleEval.totalBacktestSamples >= 120, `Expected >= 120 test days, got ${singleEval.totalBacktestSamples}`);
    assert.ok(singleEval.testWindowStart && singleEval.testWindowEnd);
    assert.ok(singleEval.testWindowStart! < singleEval.testWindowEnd!);
    assert.ok(singleEval.directionalStats);
    assert.equal(singleEval.directionalStats.totalTestPredictions, singleEval.totalBacktestSamples);
    assert.ok(
      singleEval.directionalStats.wilson95CI[0] <= singleEval.directionalStats.pooledDirectionalAccuracyPct &&
      singleEval.directionalStats.pooledDirectionalAccuracyPct <= singleEval.directionalStats.wilson95CI[1]
    );

    // Build 22 catalog entries (more than old 18 cap) and confirm ALL live ones are evaluated and days >= 500 requested
    clearEvaluationCaches();
    const requestedDays: number[] = [];
    const catalog = Array.from({ length: 22 }, (_, i) => ({
      ticker: `LIVE${i + 1}.NS`,
      name: `Live Test Asset ${i + 1}`
    }));

    const agg = await runAggregateModelEvaluation(async (ticker, days) => {
      requestedDays.push(days);
      return { bars: computed520, source: 'live' as const };
    }, catalog);

    assert.ok(isModelEvaluationAvailable(agg));
    assert.equal(agg.currency, 'INR');
    assert.ok(typeof agg.mae === 'number' && typeof agg.rmse === 'number');
    assert.ok(requestedDays.every((d) => d >= 500), 'Must request >= 2 years (>= 500 days) of history');
    assert.equal(agg.evaluatedAssetsCount, 22, 'Must evaluate all live catalog tickers without 18-ticker truncation');
    assert.equal(agg.assetBreakdown?.length, 22);
    assert.ok(agg.summaryStats);
    assert.ok(typeof agg.summaryStats.priceAccuracy?.mean === 'number' && typeof agg.summaryStats.priceAccuracy?.median === 'number');
    assert.ok(typeof agg.summaryStats.naivePriceAccuracy?.mean === 'number' && typeof agg.summaryStats.naivePriceAccuracy?.median === 'number');
    assert.ok(typeof agg.summaryStats.naiveMape?.mean === 'number' && typeof agg.summaryStats.naiveMape?.median === 'number');
    assert.ok(agg.summaryStats.maeSkillVsNaive && typeof agg.summaryStats.maeSkillVsNaive.mean === 'number' && typeof agg.summaryStats.maeSkillVsNaive.median === 'number');
    assert.ok(agg.summaryStats.rmseSkillVsNaive && typeof agg.summaryStats.rmseSkillVsNaive.mean === 'number' && typeof agg.summaryStats.rmseSkillVsNaive.median === 'number');
    assert.ok(typeof agg.beatNaiveLabel === 'string' && agg.beatNaiveLabel.endsWith(' of 22'));
    assert.ok(agg.directionalStats);
    assert.equal(agg.directionalStats.totalTestPredictions, 22 * singleEval.totalBacktestSamples);
    assert.ok(Array.isArray(agg.directionalStats.directionalEdgeVsAlwaysUp95CI) && agg.directionalStats.directionalEdgeVsAlwaysUp95CI.length === 2);
    assert.ok(typeof agg.directionalStats.directionalEdgeVsAlwaysUpPct === 'number');
    assert.ok(
      agg.directionalStats.directionalEdgeVsAlwaysUp95CI[0] <= agg.directionalStats.directionalEdgeVsAlwaysUpPct &&
      agg.directionalStats.directionalEdgeVsAlwaysUpPct <= agg.directionalStats.directionalEdgeVsAlwaysUp95CI[1]
    );
    assert.ok(typeof agg.directionalStats.bootstrapProbEdgePositive === 'number');
    assert.equal(
      (agg.directionalStats.signTestWins ?? 0) + (agg.directionalStats.signTestLosses ?? 0) + (agg.directionalStats.signTestTies ?? 0),
      22
    );
    assert.ok(typeof agg.directionalStats.signTestPValue === 'number' && agg.directionalStats.signTestPValue >= 0 && agg.directionalStats.signTestPValue <= 1);
    clearEvaluationCaches();
  });

  it('exposes GET /api/model/audit returning per-asset provenance, windows, summary stats, reproducible metadata, skippedTickers, and 503 when unavailable', async () => {
    const raw520 = generateDeterministic2YearBars(520);
    const computed520 = computeAllIndicators(raw520);
    const prevGitCommit = process.env.GIT_COMMIT;

    try {
      process.env.GIT_COMMIT = 'deadbeef1234567890';
      clearEvaluationCaches();
      const unavailApp = createApp({
        jwtSecret: TEST_JWT_SECRET,
        fetchHistoryWithSource: async () => ({ bars: computed520, source: 'synthetic' as const })
      });
      const res503 = await request(unavailApp).get('/api/model/audit');
      assert.equal(res503.status, 503);
      assert.equal(res503.body.available, false);
      assert.equal(res503.body.gitCommit, 'deadbeef1234567890');
      assert.ok(res503.body.evaluationParams);
      assert.ok(Array.isArray(res503.body.skippedTickers) && res503.body.skippedTickers.length > 0);
      assert.equal(res503.body.skippedTickers[0].reason, 'synthetic_data');
      assert.ok(!Number.isNaN(Date.parse(res503.body.evaluatedAt)));

      delete process.env.GIT_COMMIT;
      clearEvaluationCaches();
      const liveApp = createApp({
        jwtSecret: TEST_JWT_SECRET,
        fetchHistoryWithSource: async () => ({ bars: computed520, source: 'live' as const })
      });
      const res200 = await request(liveApp).get('/api/model/audit?ticker=NVDA');
      assert.equal(res200.status, 200);
      assert.equal(res200.body.available, true);
      assert.equal(res200.body.dataSource, 'live');
      assert.ok(res200.body.gitCommit === null || typeof res200.body.gitCommit === 'string');
      assert.ok(!Number.isNaN(Date.parse(res200.body.evaluatedAt)));
      assert.deepEqual(res200.body.skippedTickers, []);
      assert.equal(res200.body.evaluationParams.historyDays, 730);
      assert.equal(res200.body.evaluationParams.minBarsRequired, MIN_CONFORMAL_BARS);
      assert.equal(res200.body.evaluationParams.conformalCoverageTarget, DEFAULT_CONFORMAL_CONFIDENCE);
      assert.equal(res200.body.evaluationParams.bootstrapResamples, 2000);
      assert.equal(res200.body.evaluationParams.bootstrapSeed, 20261114);
      assert.ok(typeof res200.body.evaluationParams.testWindowRule === 'string' && res200.body.evaluationParams.testWindowRule.length > 0);
      assert.ok(res200.body.totalTestPredictions >= 120);
      assert.ok(typeof res200.body.naivePriceAccuracy === 'number');
      assert.ok(typeof res200.body.naiveMape === 'number');
      assert.ok(typeof res200.body.beatNaiveLabel === 'string');
      assert.ok(Array.isArray(res200.body.assets) && res200.body.assets.length === 1);
      assert.equal(res200.body.assets[0].dataSource, 'live');
      assert.ok(res200.body.assets[0].testWindowStart && res200.body.assets[0].testWindowEnd);
      assert.ok(res200.body.directionalStats.wilson95CI.length === 2);
      assert.ok(typeof res200.body.directionalStats.binomialPValueVsAlwaysUp === 'number');
      assert.ok(res200.body.directionalStats.directionalEdgeVsAlwaysUp95CI.length === 2);
      assert.ok(typeof res200.body.directionalStats.bootstrapProbEdgePositive === 'number');
      assert.ok(typeof res200.body.directionalStats.signTestPValue === 'number');

      const csv = buildAuditCsv(res200.body, 'NVDA');
      assert.ok(csv.includes('Reproducible Audit Metadata (NVDA)'));
      assert.ok(csv.includes('The date-bootstrap interval is the one to cite.'));
      assert.ok(csv.includes('NVDA,'));
    } finally {
      if (prevGitCommit === undefined) delete process.env.GIT_COMMIT;
      else process.env.GIT_COMMIT = prevGitCommit;
      clearEvaluationCaches();
    }
  });

  it('tracks skippedTickers reasons (synthetic_data, insufficient_history, fetch_error) in aggregate evaluation', async () => {
    const raw520 = generateDeterministic2YearBars(520);
    const computed520 = computeAllIndicators(raw520);
    const shortComputed = computed520.slice(0, 12);

    clearEvaluationCaches();
    const mixedCatalog = [
      { ticker: 'GOOD.NS', name: 'Good Live Asset' },
      { ticker: 'SYNTH.NS', name: 'Synthetic Fallback Asset' },
      { ticker: 'SHORT.NS', name: 'Short History Asset' },
      { ticker: 'ERR.NS', name: 'Errored Asset' }
    ];

    const agg = await runAggregateModelEvaluation(async (ticker) => {
      if (ticker === 'SYNTH.NS') return { bars: computed520, source: 'synthetic' as const };
      if (ticker === 'SHORT.NS') return { bars: shortComputed, source: 'live' as const };
      if (ticker === 'ERR.NS') throw new Error('Network error');
      return { bars: computed520, source: 'live' as const };
    }, mixedCatalog);

    assert.ok(isModelEvaluationAvailable(agg));
    assert.equal(agg.evaluatedAssetsCount, 1);
    assert.deepEqual(agg.skippedTickers, [
      { ticker: 'SYNTH.NS', reason: 'synthetic_data', barsCount: computed520.length },
      { ticker: 'SHORT.NS', reason: 'insufficient_history', barsCount: 12 },
      { ticker: 'ERR.NS', reason: 'fetch_error' }
    ]);
    clearEvaluationCaches();
  });

  it('excludes flat days (actualDiff === 0) equally for model and baselines, returns null on fully flat series, and excludes lowActivity (>10% flat) from pooled/breakdown directional results while keeping them in CSV', async () => {
    function buildBarsFromCloses(closes: number[], startYear = 2025): HistoricalBar[] {
      const startMs = Date.UTC(startYear, 0, 2);
      const bars: HistoricalBar[] = [];
      let dayOffset = 0;
      for (const close of closes) {
        let d = new Date(startMs + dayOffset * 86_400_000);
        dayOffset++;
        while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
          d = new Date(startMs + dayOffset * 86_400_000);
          dayOffset++;
        }
        const prev = bars.length > 0 ? bars[bars.length - 1].close : close;
        const isFlat = close === prev;
        bars.push({
          date: d.toISOString().split('T')[0],
          open: close,
          high: isFlat ? close : Number((close * 1.004).toFixed(2)),
          low: isFlat ? close : Number((close * 0.996).toFixed(2)),
          close,
          volume: 1_000_000
        });
      }
      return bars;
    }

    // 1. Fully flat series -> no directional result anywhere
    const flatCloses = Array.from({ length: 180 }, () => 100.0);
    const flatComputed = computeAllIndicators(buildBarsFromCloses(flatCloses));
    const flatEval = runModelEvaluation(flatComputed, 'FLAT.NS', 'live');
    assert.equal(flatEval.flatDaysExcluded, flatEval.totalBacktestSamples);
    assert.equal(flatEval.directionalEligibleDays, 0);
    assert.equal(flatEval.lowActivity, true);
    assert.equal(flatEval.directionalAccuracy, null);
    assert.equal(flatEval.alwaysUpAccuracy, null);
    assert.equal(flatEval.directionalStats, undefined);
    assert.equal(flatEval.summaryStats?.directionalAccuracy, null);
    for (const row of flatEval.comparison) {
      assert.equal(row.directionalAccuracy, null, `${row.model} directionalAccuracy must be null on fully flat series`);
    }

    const flatConf = runConformalPrediction(flatComputed, 'FLAT.NS', 1);
    if (isConformalPredictionAvailable(flatConf)) {
      assert.equal(flatConf.directionalAccuracy, undefined);
    }

    // 2. Series with EXACT 50% flat days (60 flat / 60 upward out of 120 test bars).
    // Model, Always-Up, and Persistence must all be scored on the EXACT same 60 non-flat days without flat-day inflation.
    // Bars 0..199 step smoothly up every day; bars 200..259 (60 of 120 test bars = 50%) remain flat.
    const halfFlatCloses: number[] = [];
    let p = 100;
    for (let i = 0; i < 260; i++) {
      if (i > 0 && i < 200) {
        p = Number((p * 1.015).toFixed(2));
      }
      halfFlatCloses.push(p);
    }
    const halfFlatComputed = computeAllIndicators(buildBarsFromCloses(halfFlatCloses, 2024));
    const halfFlatEval = runModelEvaluation(halfFlatComputed, 'HALF_FLAT.NS', 'live');

    assert.equal(halfFlatEval.totalBacktestSamples, 120);
    assert.equal(halfFlatEval.flatDaysExcluded, 60, 'Expected exact 50% (60/120) flat days excluded');
    assert.equal(halfFlatEval.directionalEligibleDays, 60);
    assert.equal(
      (halfFlatEval.flatDaysExcluded ?? 0) + (halfFlatEval.directionalEligibleDays ?? 0),
      halfFlatEval.totalBacktestSamples
    );
    assert.equal(halfFlatEval.lowActivity, true, '>10% flat days must flag lowActivity=true');
    assert.equal(halfFlatEval.directionalStats?.totalTestPredictions, halfFlatEval.directionalEligibleDays);
    assert.equal(halfFlatEval.directionalStats?.flatDaysExcluded, halfFlatEval.flatDaysExcluded);
    assert.equal(
      halfFlatEval.directionalAccuracy,
      halfFlatEval.alwaysUpAccuracy,
      'On monotonically rising non-flat days with 50% flat days, model and Always-Up must score identically on non-flat days'
    );
    assert.equal(halfFlatEval.directionalAccuracy, 100);
    assert.equal(halfFlatEval.alwaysUpAccuracy, 100);
    const persistRow = halfFlatEval.comparison.find((c) => c.model.startsWith('Persistence'));
    assert.ok(persistRow);
    assert.equal(persistRow.directionalAccuracy, 100);

    // 3. lowActivity boundary + exclusion from aggregate & breakdown directional results while retained in CSV
    const normalCloses: number[] = [];
    let np = 100;
    for (let i = 0; i < 180; i++) {
      np = Number((np * (1 + 0.005 + Math.sin(i * 0.31) * 0.012)).toFixed(2));
      normalCloses.push(np);
    }
    const normalComputed = computeAllIndicators(buildBarsFromCloses(normalCloses, 2024));

    // Exactly 10% flat days in 45-bar test window is max 4/45 (8.89%) -> NOT lowActivity; 5/45 (11.11%) -> lowActivity
    const lowActBoundaryCloses: number[] = [];
    let bp = 100;
    for (let i = 0; i < 180; i++) {
      // Test window is indices [135..179] (45 bars). Make 4 flat bars at 140, 145, 150, 155 -> 4/45 = 8.89% <= 10%
      const isFlatInTest = i === 140 || i === 145 || i === 150 || i === 155;
      if (i > 0 && !isFlatInTest) {
        bp = Number((bp * (1 + 0.004 + Math.cos(i * 0.29) * 0.011)).toFixed(2));
      }
      lowActBoundaryCloses.push(bp);
    }
    const boundaryComputed = computeAllIndicators(buildBarsFromCloses(lowActBoundaryCloses, 2024));
    const boundaryEval = runModelEvaluation(boundaryComputed, 'BOUND.NS', 'live');
    assert.equal(boundaryEval.flatDaysExcluded, 4);
    assert.equal(boundaryEval.lowActivity, false, '4/45 (8.9%) flat days must not trigger lowActivity');

    // Manually verify exact 10% threshold (5/50 is not lowActivity, 6/50 is) via computeBreakdownStatsForEvaluations,
    // and test full runAggregateModelEvaluation exclusion with HALF_FLAT.NS (lowActivity) + AAPL + BOUND.NS
    clearEvaluationCaches();
    const mixedUniverse = [
      { ticker: 'NORM1', name: 'Normal One' },
      { ticker: 'NORM2', name: 'Normal Two' },
      { ticker: 'FLATLOW', name: 'Half Flat Low Activity' }
    ];
    const metaLookup = new Map([
      ['NORM1', { name: 'Normal One', country: 'US', exchange: 'XNAS', exchangeCode: 'XNAS' }],
      ['NORM2', { name: 'Normal Two', country: 'US', exchange: 'XNAS', exchangeCode: 'XNAS' }],
      ['FLATLOW', { name: 'Half Flat Low Activity', country: 'US', exchange: 'XNAS', exchangeCode: 'XNAS' }]
    ]);

    const aggWithLowAct = await runAggregateModelEvaluation(
      async (t) => ({
        bars: t === 'FLATLOW' ? halfFlatComputed : normalComputed,
        source: 'live' as const
      }),
      mixedUniverse,
      { tickerMetaLookup: metaLookup, includeBreakdowns: true, minBreakdownAssets: 1 }
    );
    assert.ok(isModelEvaluationAvailable(aggWithLowAct));
    assert.equal(aggWithLowAct.evaluatedAssetsCount, 3, 'lowActivity asset remains in evaluated asset count & CSV');
    assert.equal(aggWithLowAct.assetBreakdown?.length, 3);
    assert.equal(aggWithLowAct.lowActivityExcludedAssetsCount, 1);
    assert.equal(aggWithLowAct.lowActivityExcludedPredictionsCount, halfFlatEval.totalBacktestSamples);
    assert.equal(aggWithLowAct.totalFlatDaysExcluded, halfFlatEval.flatDaysExcluded);

    const normOnlyEval = runModelEvaluation(normalComputed, 'NORM1', 'live');
    assert.equal(
      aggWithLowAct.directionalStats?.totalTestPredictions,
      2 * (normOnlyEval.directionalEligibleDays ?? 0),
      'Pooled directional predictions must exclude lowActivity FLATLOW'
    );
    assert.equal(
      (aggWithLowAct.directionalStats?.signTestWins ?? 0) +
        (aggWithLowAct.directionalStats?.signTestLosses ?? 0) +
        (aggWithLowAct.directionalStats?.signTestTies ?? 0),
      2,
      'Per-asset sign test must exclude lowActivity asset'
    );
    assert.equal(aggWithLowAct.countryBreakdowns?.US.assetsCount, 3);
    assert.equal(aggWithLowAct.countryBreakdowns?.US.lowActivityExcludedAssetsCount, 1);
    assert.equal(aggWithLowAct.countryBreakdowns?.US.directionalStats?.totalTestPredictions, 2 * (normOnlyEval.directionalEligibleDays ?? 0));

    // Only lowActivity assets -> breakdown directionalAccuracy & directionalStats omitted/null
    const flatOnlyBreakdown = computeBreakdownStatsForEvaluations([halfFlatEval, flatEval], 'FLAT_GROUP', 'FLAT_GROUP');
    assert.equal(flatOnlyBreakdown.directionalAccuracy, null);
    assert.equal(flatOnlyBreakdown.alwaysUpAccuracy, null);
    assert.equal(flatOnlyBreakdown.directionalStats, undefined);
    assert.equal(flatOnlyBreakdown.lowActivityExcludedAssetsCount, 2);

    const auditWithLowAct = buildModelAuditPayload(aggWithLowAct);
    const csv = buildAuditCsv(auditWithLowAct, 'LOW_ACT_TEST');
    assert.match(csv, /FLATLOW,/);
    assert.match(csv, /lowActivityAssetsExcluded=1/);
    assert.match(csv, /,true,/);
    clearEvaluationCaches();
  });

  it('treats predDiff === 0 as a no-call for every method (model, Always-Up, Persistence, SMA, OLS, conformal, bootstrap, sign test, and aggregate ablation)', () => {
    function buildEquilibriumComputedBar(date: string, prevClose: number, close: number): ReturnType<typeof computeAllIndicators>[number] {
      const isBalanced = close === prevClose;
      return {
        date,
        open: prevClose,
        high: isBalanced ? close + 1 : Math.max(prevClose, close) + 0.5,
        low: isBalanced ? close - 1 : Math.min(prevClose, close) - 0.5,
        close,
        volume: 1_000_000,
        sma20: close,
        sma50: close,
        ema12: close,
        ema26: close,
        rsi14: 50,
        macd: 0,
        macdSignal: 0,
        macdHist: 0,
        bbUpper: close + 2,
        bbMiddle: close,
        bbLower: close - 2,
        atr14: 1,
        volatility20: 0.16,
        returns: prevClose > 0 ? (close - prevClose) / prevClose : 0
      };
    }

    // Generate weekday ISO dates
    const makeDates = (count: number, startYear = 2025): string[] => {
      const startMs = Date.UTC(startYear, 0, 2);
      const dates: string[] = [];
      let offset = 0;
      while (dates.length < count) {
        const d = new Date(startMs + offset * 86_400_000);
        offset++;
        if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) {
          dates.push(d.toISOString().split('T')[0]);
        }
      }
      return dates;
    };

    // Case A: First 135 training bars sit in exact zero-signal equilibrium at 100.
    // Bar 135 jumps to 105 (so actualDiff = +5 !== 0, while model predDiff = 0, smaDiff = 0, linDiff = 0).
    // Bars 136..179 remain flat at 105 (actualDiff = 0).
    // Every non-flat test bar has predDiff === 0 -> all methods must return null / undefined directional accuracy.
    const dates = makeDates(180);
    const allNoCallBars = dates.map((dt, idx) =>
      buildEquilibriumComputedBar(dt, idx < 135 ? 100 : idx === 135 ? 100 : 105, idx < 135 ? 100 : 105)
    );
    const noCallEval = runModelEvaluation(allNoCallBars, 'NOCALL.NS', 'live');
    assert.equal(noCallEval.totalBacktestSamples, 45);
    assert.equal(noCallEval.noCallDaysExcluded, 1);
    assert.equal(noCallEval.flatDaysExcluded, 44);
    assert.equal(noCallEval.directionalEligibleDays, 0);
    assert.equal(noCallEval.directionalAccuracy, null);
    assert.equal(noCallEval.alwaysUpAccuracy, null);
    assert.equal(noCallEval.directionalStats, undefined);
    for (const row of noCallEval.comparison) {
      assert.equal(row.directionalAccuracy, null, `${row.model} must report null when all non-flat days are no-call`);
    }

    const noCallConf = runConformalPrediction(allNoCallBars, 'NOCALL.NS', 1);
    if (isConformalPredictionAvailable(noCallConf)) {
      assert.equal(noCallConf.directionalAccuracy, undefined);
    }

    // Case B: Bar 135 is an upward move (+5) with predDiff === 0 (no-call); bars 136..179 step strictly downward (-1/day).
    // If Always-Up or Persistence did NOT exclude bar 135, Always-Up would score 1/45 (2.2%) instead of 0/44 (0%).
    const mixedBars = dates.map((dt, idx) => {
      if (idx < 135) return buildEquilibriumComputedBar(dt, 100, 100);
      if (idx === 135) return buildEquilibriumComputedBar(dt, 100, 105);
      const prev = 105 - (idx - 136);
      return buildEquilibriumComputedBar(dt, prev, prev - 1);
    });
    const mixedEval = runModelEvaluation(mixedBars, 'MIX_NOCALL.NS', 'live');
    assert.equal(mixedEval.totalBacktestSamples, 45);
    assert.equal(mixedEval.noCallDaysExcluded, 1);
    assert.equal(mixedEval.flatDaysExcluded, 0);
    assert.equal(mixedEval.directionalEligibleDays, 44);
    assert.equal(mixedEval.directionalStats?.totalTestPredictions, 44);
    assert.equal(mixedEval.directionalStats?.noCallDaysExcluded, 1);
    assert.equal(mixedEval.alwaysUpAccuracy, 0, 'Always-Up must exclude the bar-135 upward no-call day and score 0/44');
    const persistMixed = mixedEval.comparison.find((c) => c.model.startsWith('Persistence'));
    assert.ok(persistMixed);
    assert.equal(persistMixed.directionalAccuracy, 97.7, 'Persistence excludes bar 135 and has 1 miss on bar 136 out of 44 eligible days (43/44 = 97.7%)');

    // Case C: Aggregate / paired ablation evaluator excludes predDiff === 0 identically
    // With 200 bars, testSize = 45 -> testStartIndex = 155.
    const dates200 = makeDates(200);
    const ablationBars = dates200.map((dt, idx) => {
      if (idx < 155) return buildEquilibriumComputedBar(dt, 100, 100);
      if (idx === 155) return buildEquilibriumComputedBar(dt, 100, 105);
      const prev = 105 - (idx - 156) * 0.5;
      return buildEquilibriumComputedBar(dt, prev, prev - 0.5);
    });
    const ablationSentiment: DailySentimentRecord[] = dates200.slice(152).map((dt) => ({
      date: dt,
      ticker: 'NOCALL_ABL',
      articleCount: 2,
      credibilityWeightedNetScore: 0,
      sentimentSource: 'finbert',
      updatedAt: `${dt}T21:00:00.000Z`
    }));
    const ablRes = evaluateSentimentAblationOnSeries(
      [{ ticker: 'NOCALL_ABL', bars: ablationBars, sentimentRecords: ablationSentiment }],
      { minMatchedSamples: 30, minMatchedDates: 10, resamples: 200 }
    );
    assert.equal(ablRes.available, true);
    assert.ok(ablRes.available && ablRes.priceOnly);
    const priceOnly = ablRes.priceOnly;
    assert.equal(priceOnly.noCallDaysExcluded, 1);
    assert.equal(
      (priceOnly.directionalEligibleSamples ?? 0) +
        (priceOnly.noCallDaysExcluded ?? 0) +
        (priceOnly.flatDaysExcluded ?? 0),
      priceOnly.samples
    );
    assert.equal(priceOnly.alwaysUpAccuracy, 0, 'Ablation Always-Up must also exclude the upward no-call bar');
  });

  it('scores direction identically from unrounded forecasts even when 2-decimal rounding snaps predicted price to prior close', () => {
    // Construct a realistic 200-bar series with prices ~0.95..1.05 quoted at 0.01 increments (like KMR.IR)
    // plus an identical 1000x scaled version (~950..1050) where .toFixed(2) cannot collapse the forecast to prevClose.
    const startMs = Date.UTC(2025, 0, 2);
    const lowBars: HistoricalBar[] = [];
    let dayOffset = 0;
    let price = 1.00;
    for (let i = 0; i < 200; i++) {
      let d = new Date(startMs + dayOffset * 86_400_000);
      dayOffset++;
      while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
        d = new Date(startMs + dayOffset * 86_400_000);
        dayOffset++;
      }
      // Alternating/trending step of at least 0.01 so actualDiff !== 0 while predicted return ~0.1-0.4% < 0.005 EUR
      const step = i % 3 === 0 ? 0.02 : i % 3 === 1 ? -0.01 : 0.01;
      if (i > 0) price = Number((price + step).toFixed(2));
      lowBars.push({
        date: d.toISOString().split('T')[0],
        open: price,
        high: Number((price + 0.01).toFixed(2)),
        low: Number((price - 0.01).toFixed(2)),
        close: price,
        volume: 500_000
      });
    }

    const lowComputed = computeAllIndicators(lowBars);
    const lowEval = runModelEvaluation(lowComputed, 'KMR.IR', 'live');

    // Verify .toFixed(2) actually collapsed many displayed predictions right onto prevClose
    const n = lowComputed.length;
    const testSize = Math.min(45, Math.floor(n * 0.3));
    const testStart = n - testSize;
    let roundedEqualToPrevCount = 0;
    for (let k = 0; k < lowEval.backtestSeries.length; k++) {
      const prevClose = lowComputed[testStart + k - 1].close;
      if (lowEval.backtestSeries[k].predicted === prevClose) {
        roundedEqualToPrevCount++;
      }
    }
    assert.ok(
      roundedEqualToPrevCount >= 20,
      `Expected >=20 test days where rounded .toFixed(2) predicted === prevClose on low-price series, got ${roundedEqualToPrevCount}`
    );

    // Despite rounded predicted === prevClose, unrounded predDiff scores every eligible day instead of collapsing to no-calls or ~1%
    assert.equal(lowEval.noCallDaysExcluded, 0);
    assert.equal(lowEval.directionalEligibleDays, lowEval.totalBacktestSamples);
    assert.ok(lowEval.directionalAccuracy !== null && lowEval.directionalAccuracy > 30);

    // Direct invariance test: check a raw close stream with identical unrounded forecast returns at 1x vs 1000x scale
    const highComputed = computeAllIndicators(
      lowBars.map((b) => ({
        ...b,
        open: b.open * 1000,
        high: b.high * 1000,
        low: b.low * 1000,
        close: b.close * 1000
      }))
    );
    // Align rounded technical indicators only so both scales share exact indicator values while differing by 1000x price level
    const parityLowComputed = highComputed.map((b) => ({
      ...b,
      open: b.open / 1000,
      high: b.high / 1000,
      low: b.low / 1000,
      close: b.close / 1000,
      sma20: b.sma20 !== undefined ? b.sma20 / 1000 : undefined,
      sma50: b.sma50 !== undefined ? b.sma50 / 1000 : undefined,
      sma200: b.sma200 !== undefined ? b.sma200 / 1000 : undefined,
      ema12: b.ema12 !== undefined ? b.ema12 / 1000 : undefined,
      ema26: b.ema26 !== undefined ? b.ema26 / 1000 : undefined,
      macd: b.macd !== undefined ? b.macd / 1000 : undefined,
      macdSignal: b.macdSignal !== undefined ? b.macdSignal / 1000 : undefined,
      macdHist: b.macdHist !== undefined ? b.macdHist / 1000 : undefined,
      bbUpper: b.bbUpper !== undefined ? b.bbUpper / 1000 : undefined,
      bbMiddle: b.bbMiddle !== undefined ? b.bbMiddle / 1000 : undefined,
      bbLower: b.bbLower !== undefined ? b.bbLower / 1000 : undefined,
      atr14: b.atr14 !== undefined ? b.atr14 / 1000 : undefined
    }));
    const parityLowEval = runModelEvaluation(parityLowComputed, 'KMR.IR', 'live');
    const parityHighEval = runModelEvaluation(highComputed, 'HIGH.US', 'live');

    assert.equal(parityLowEval.directionalAccuracy, parityHighEval.directionalAccuracy);
    assert.equal(parityLowEval.alwaysUpAccuracy, parityHighEval.alwaysUpAccuracy);
    assert.equal(parityLowEval.noCallDaysExcluded, parityHighEval.noCallDaysExcluded);
    assert.equal(
      parityLowEval.directionalStats?.pooledDirectionalAccuracyPct,
      parityHighEval.directionalStats?.pooledDirectionalAccuracyPct
    );
  });

  it('produces directional accuracy within sampling error of 50% on pure random-walk series and warns when pooled accuracy leaves [45%, 55%]', async () => {
    // Deterministic Mulberry32 PRNG zero-drift geometric random walk across 6 seeded assets (~156 OOS predictions each = ~936 predictions)
    function mulberry32(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    function buildRandomWalkBars(seed: number, length = 520) {
      const rand = mulberry32(seed);
      const bars: HistoricalBar[] = [];
      let close = 100;
      const startMs = Date.UTC(2024, 0, 2);
      let dayOffset = 0;
      for (let i = 0; i < length; i++) {
        let d = new Date(startMs + dayOffset * 86_400_000);
        dayOffset++;
        while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
          d = new Date(startMs + dayOffset * 86_400_000);
          dayOffset++;
        }
        // Symmetric binary / continuous zero-mean step avoiding flat closes
        const sign = rand() < 0.5 ? -1 : 1;
        const mag = 0.004 + rand() * 0.012;
        if (i > 0) {
          close = close * (1 + sign * mag);
        }
        bars.push({
          date: d.toISOString().split('T')[0],
          open: close,
          high: close * 1.005,
          low: close * 0.995,
          close,
          volume: 1_000_000 + Math.floor(rand() * 200_000)
        });
      }
      return computeAllIndicators(bars);
    }

    clearEvaluationCaches();
    const rwTickers = ['RW1', 'RW2', 'RW3', 'RW4', 'RW5', 'RW6'];
    const rwSeries = new Map(rwTickers.map((t, idx) => [t, buildRandomWalkBars(10007 + idx * 97)]));
    const aggRw = await runAggregateModelEvaluation(
      async (t) => ({ bars: rwSeries.get(t)!, source: 'live' as const }),
      rwTickers.map((t) => ({ ticker: t, name: t }))
    );
    assert.ok(isModelEvaluationAvailable(aggRw));
    const pooledN = aggRw.directionalStats?.totalTestPredictions ?? 0;
    const pooledAcc = aggRw.directionalStats?.pooledDirectionalAccuracyPct ?? 0;
    assert.ok(pooledN >= 800, `Expected >=800 random-walk test predictions, got ${pooledN}`);
    // 3.5 * binomial standard error around 50%: SE = 50 / sqrt(N) ~ 1.64 pp -> 3.5*SE ~ 5.8 pp
    const sePct = 50 / Math.sqrt(pooledN);
    assert.ok(
      Math.abs(pooledAcc - 50) <= 3.5 * sePct,
      `Expected random-walk pooled directional accuracy ${pooledAcc}% within +/-${(3.5 * sePct).toFixed(2)}% of 50% (N=${pooledN})`
    );
    clearEvaluationCaches();

    // Sanity check threshold assertions [45%, 55%]
    assert.equal(DIRECTIONAL_SANITY_MIN_PCT, 45);
    assert.equal(DIRECTIONAL_SANITY_MAX_PCT, 55);
    assert.equal(checkPooledDirectionalSanity(45, 'TEST'), null);
    assert.equal(checkPooledDirectionalSanity(50.4, 'TEST'), null);
    assert.equal(checkPooledDirectionalSanity(55, 'TEST'), null);
    const lowWarn = checkPooledDirectionalSanity(44.99, 'TEST');
    const highWarn = checkPooledDirectionalSanity(55.01, 'TEST');
    assert.ok(lowWarn && /manual review/i.test(lowWarn));
    assert.ok(highWarn && /manual review/i.test(highWarn));
  });
});

describe('Audible Stock Price Alert Evaluation & Sound Preferences', () => {
  it('evaluates price_above, price_below, percentage_change, and disabled stock alerts accurately', () => {
    const baseAlert = (overrides: Partial<AlertRule>): AlertRule => ({
      id: 'a-1',
      ticker: 'RELIANCE.NS',
      type: 'price_above',
      label: 'Test alert',
      enabled: true,
      createdAt: '2026-11-29T00:00:00.000Z',
      ...overrides
    });

    const quote = {
      ticker: 'RELIANCE.NS',
      price: 2985.5,
      changePercent: -3.6,
      currency: 'INR'
    };

    // price_above: triggers at or above threshold, silent below
    const aboveHit = evaluatePriceAlertTrigger(baseAlert({ type: 'price_above', threshold: 2980 }), quote);
    assert.equal(aboveHit.triggered, true);
    assert.match(aboveHit.message, /RELIANCE\.NS/);
    assert.equal(
      evaluatePriceAlertTrigger(baseAlert({ type: 'price_above', threshold: 3000 }), quote).triggered,
      false
    );

    // price_below: triggers at or below threshold with Critical Tail Risk severity
    const belowHit = evaluatePriceAlertTrigger(baseAlert({ type: 'price_below', threshold: 2990 }), quote);
    assert.equal(belowHit.triggered, true);
    assert.equal(belowHit.severity, 'Critical Tail Risk');
    assert.equal(
      evaluatePriceAlertTrigger(baseAlert({ type: 'price_below', threshold: 2950 }), quote).triggered,
      false
    );

    // percentage_change: evaluates absolute intraday move against percentChangeThreshold
    const pctHit = evaluatePriceAlertTrigger(
      baseAlert({ type: 'percentage_change', percentChangeThreshold: 3.5 }),
      quote
    );
    assert.equal(pctHit.triggered, true);
    assert.equal(
      evaluatePriceAlertTrigger(
        baseAlert({ type: 'percentage_change', percentChangeThreshold: 4.0 }),
        quote
      ).triggered,
      false
    );

    // Disabled rules never fire even if price matches
    assert.equal(
      evaluatePriceAlertTrigger(baseAlert({ enabled: false, type: 'price_above', threshold: 100 }), quote).triggered,
      false
    );

    assert.equal(isPriceAlertRule(baseAlert({ type: 'price_above' })), true);
    assert.equal(isPriceAlertRule(baseAlert({ type: 'price_below' })), true);
    assert.equal(isPriceAlertRule(baseAlert({ type: 'percentage_change' })), true);
    assert.equal(isPriceAlertRule(baseAlert({ type: 'rsi_cross' })), false);

    // Non-browser environment falls back cleanly to default sound prefs
    assert.deepEqual(readAlertSoundPreferences(), DEFAULT_ALERT_SOUND_PREFS);
  });

  it('gates alert rule toggling until browser notification permission is requested and propagates global sound mute state', () => {
    assert.equal(canToggleAlertRules('default'), false);
    assert.equal(canToggleAlertRules('granted'), true);
    assert.equal(canToggleAlertRules('denied'), true);
    assert.equal(canToggleAlertRules('unsupported'), true);

    const parsed = profileUpdateSchema.safeParse({
      notifications: { muteSoundAlerts: true }
    });
    assert.equal(parsed.success, true);

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
    const storageMap = new Map<string, string>();
    const listeners = new Map<string, Set<(ev: unknown) => void>>();

    class MockCustomEvent<T = unknown> {
      type: string;
      detail: T;
      constructor(type: string, init?: { detail?: T }) {
        this.type = type;
        this.detail = init?.detail as T;
      }
    }

    (globalThis as { CustomEvent?: unknown }).CustomEvent = MockCustomEvent;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v);
        }
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (ev: { type: string }) => {
        listeners.get(ev.type)?.forEach((fn) => fn(ev));
        return true;
      }
    };

    try {
      const observedSoundStates: boolean[] = [];
      const unsubscribe = subscribeAlertSoundPreferences((prefs) => {
        observedSoundStates.push(prefs.soundEnabled);
      });

      const mutedPrefs = setGlobalSoundMuted(true);
      assert.equal(mutedPrefs.soundEnabled, false);
      assert.equal(readAlertSoundPreferences().soundEnabled, false);

      const unmutedPrefs = setGlobalSoundMuted(false);
      assert.equal(unmutedPrefs.soundEnabled, true);
      assert.equal(readAlertSoundPreferences().soundEnabled, true);

      assert.deepEqual(observedSoundStates, [false, true]);
      unsubscribe();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { CustomEvent?: unknown }).CustomEvent = prevCustomEvent;
    }
  });

  it('tracks triggered alerts today, unacknowledged counts, acknowledgments, and cooldown deduplication', () => {
    clearTriggerCooldowns();
    assert.equal(shouldTriggerWithCooldown('rule-1:3000', 1000, false), true);
    assert.equal(shouldTriggerWithCooldown('rule-1:3000', 2000, false), false);
    assert.equal(shouldTriggerWithCooldown('rule-1:3000', 2000, true), true);

    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
    const storageMap = new Map<string, string>();
    const listeners = new Map<string, Set<(ev: unknown) => void>>();

    class MockCustomEvent<T = unknown> {
      type: string;
      detail: T;
      constructor(type: string, init?: { detail?: T }) {
        this.type = type;
        this.detail = init?.detail as T;
      }
    }

    (globalThis as { CustomEvent?: unknown }).CustomEvent = MockCustomEvent;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v);
        }
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (ev: { type: string }) => {
        listeners.get(ev.type)?.forEach((fn) => fn(ev));
        return true;
      }
    };

    try {
      const observedUnackCounts: number[] = [];
      const unsubscribe = subscribeTriggeredAlertHistory((events) => {
        observedUnackCounts.push(countUnacknowledgedTriggeredAlerts(events));
      });

      const todayIso = new Date(2026, 10, 29, 10, 15, 0).toISOString();
      const yesterdayIso = new Date(2026, 10, 28, 15, 0, 0).toISOString();
      const refToday = new Date(2026, 10, 29, 12, 0, 0);

      recordTriggeredAlert({
        id: 'ev-yesterday',
        alertId: 'a-0',
        ticker: 'TCS.NS',
        message: 'Yesterday move',
        severity: 'Warning',
        triggeredAt: yesterdayIso,
        soundPlayed: false,
        desktopNotified: false,
        acknowledged: true
      });
      recordTriggeredAlert({
        id: 'ev-1',
        alertId: 'a-1',
        ticker: 'RELIANCE.NS',
        message: 'Price breakout',
        severity: 'High Risk',
        triggeredAt: todayIso,
        soundPlayed: true,
        desktopNotified: true
      });
      recordTriggeredAlert({
        id: 'ev-2',
        alertId: 'a-2',
        ticker: 'NVDA',
        message: 'Stop-loss hit',
        severity: 'Critical Tail Risk',
        triggeredAt: todayIso,
        soundPlayed: true,
        desktopNotified: false
      });

      const history = readTriggeredAlertHistory();
      assert.equal(history.length, 3);
      assert.equal(countTriggeredToday(history, refToday), 2);
      assert.equal(countUnacknowledgedTriggeredAlerts(history), 2);

      const afterSingleAck = acknowledgeTriggeredAlert('ev-1');
      assert.equal(countUnacknowledgedTriggeredAlerts(afterSingleAck), 1);

      const afterAllAck = acknowledgeAllTriggeredAlerts();
      assert.equal(countUnacknowledgedTriggeredAlerts(afterAllAck), 0);

      clearTriggeredAlertHistory();
      assert.equal(readTriggeredAlertHistory().length, 0);
      assert.deepEqual(observedUnackCounts, [0, 1, 2, 1, 0, 0]);

      unsubscribe();
      clearTriggerCooldowns();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { CustomEvent?: unknown }).CustomEvent = prevCustomEvent;
    }
  });

  it('provides built-in Volatility Spike & Mean Reversion templates, supports saving/deleting custom templates, and evaluates Mean Reversion triggers', () => {
    const volSpikeTpl = BUILTIN_ALERT_TEMPLATES.find((t) => t.name === 'Volatility Spike');
    const meanRevTpl = BUILTIN_ALERT_TEMPLATES.find((t) => t.name === 'Mean Reversion');

    assert.ok(volSpikeTpl, 'Built-in Volatility Spike template must exist');
    assert.equal(volSpikeTpl.alertType, 'percentage_change');
    assert.equal(volSpikeTpl.isBuiltIn, true);

    assert.ok(meanRevTpl, 'Built-in Mean Reversion template must exist');
    assert.equal(meanRevTpl.alertType, 'mean_reversion');
    assert.equal(meanRevTpl.maLookbackDays, 20);
    assert.equal(meanRevTpl.isBuiltIn, true);

    const volPayload = buildAlertPayloadFromTemplate(volSpikeTpl, 'nvda');
    assert.equal(volPayload.ticker, 'NVDA');
    assert.equal(volPayload.type, 'percentage_change');
    assert.equal(volPayload.percentChangeThreshold, 3.5);

    const meanRevPayload = buildAlertPayloadFromTemplate(meanRevTpl, 'reliance.ns');
    assert.equal(meanRevPayload.ticker, 'RELIANCE.NS');
    assert.equal(meanRevPayload.type, 'mean_reversion');
    assert.equal(meanRevPayload.maLookbackDays, 20);
    assert.equal(meanRevPayload.maDeviationPct, 4.0);

    const schemaCheck = createAlertSchema.safeParse(meanRevPayload);
    assert.equal(schemaCheck.success, true, 'createAlertSchema must accept mean_reversion payload');

    const meanRule: AlertRule = {
      id: 'mr-1',
      ticker: 'RELIANCE.NS',
      type: 'mean_reversion',
      threshold: 4.0,
      maLookbackDays: 20,
      maDeviationPct: 4.0,
      label: 'Mean Reversion test',
      enabled: true,
      createdAt: '2026-11-29T00:00:00.000Z'
    };
    assert.equal(isMeanReversionAlertRule(meanRule), true);

    // 20D SMA = 1000, live price = 1045 -> +4.5% deviation >= 4.0% triggers
    const mrTriggered = evaluateMeanReversionTrigger(
      meanRule,
      { ticker: 'RELIANCE.NS', price: 1045, currency: 'INR' },
      1000
    );
    assert.equal(mrTriggered.triggered, true);
    assert.ok(Math.abs((mrTriggered.deviationPct ?? 0) - 4.5) < 1e-6);
    assert.match(mrTriggered.message, /20D SMA/);

    // Negative deviation <= -4.0% triggers too
    const mrNegativeTriggered = evaluateMeanReversionTrigger(
      meanRule,
      { ticker: 'RELIANCE.NS', price: 950, currency: 'INR' },
      1000
    );
    assert.equal(mrNegativeTriggered.triggered, true);

    // Inside ±4.0% band stays silent
    const mrSilent = evaluateMeanReversionTrigger(
      meanRule,
      { ticker: 'RELIANCE.NS', price: 1020, currency: 'INR' },
      1000
    );
    assert.equal(mrSilent.triggered, false);

    // Verify custom template persistence & built-in deletion guard
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
    const storageMap = new Map<string, string>();
    const listeners = new Map<string, Set<(ev: unknown) => void>>();

    class MockCustomEvent<T = unknown> {
      type: string;
      detail: T;
      constructor(type: string, init?: { detail?: T }) {
        this.type = type;
        this.detail = init?.detail as T;
      }
    }

    (globalThis as { CustomEvent?: unknown }).CustomEvent = MockCustomEvent;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v);
        }
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (ev: { type: string }) => {
        listeners.get(ev.type)?.forEach((fn) => fn(ev));
        return true;
      }
    };

    try {
      const counts: number[] = [];
      const unsub = subscribeAlertTemplates((list) => counts.push(list.length));

      const afterSave = saveCustomAlertTemplate({
        name: 'Earnings Gap Custom',
        description: 'Custom +/- 5% spike move',
        category: 'PRICE',
        alertType: 'percentage_change',
        threshold: '5.0',
        percentChangeThreshold: 5.0,
        riskSeverity: 'High Risk'
      });

      const saved = afterSave.find((t) => t.name === 'Earnings Gap Custom');
      assert.ok(saved && !saved.isBuiltIn);
      assert.equal(afterSave.length, BUILTIN_ALERT_TEMPLATES.length + 1);

      // Deleting a built-in template ID must keep built-ins intact
      const afterBuiltinDelete = deleteCustomAlertTemplate(volSpikeTpl.id);
      assert.ok(afterBuiltinDelete.some((t) => t.id === volSpikeTpl.id));

      // Deleting the custom template removes it
      const afterCustomDelete = deleteCustomAlertTemplate(saved.id);
      assert.equal(afterCustomDelete.length, BUILTIN_ALERT_TEMPLATES.length);
      assert.equal(readAlertTemplates().length, BUILTIN_ALERT_TEMPLATES.length);
      assert.deepEqual(counts, [
        BUILTIN_ALERT_TEMPLATES.length + 1,
        BUILTIN_ALERT_TEMPLATES.length + 1,
        BUILTIN_ALERT_TEMPLATES.length
      ]);
      unsub();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { CustomEvent?: unknown }).CustomEvent = prevCustomEvent;
    }
  });
});
