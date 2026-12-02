import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import path from 'node:path';
import {
  buildNewsSearchQuery,
  COUNTRY_TO_EDITIONS,
  EXCHANGE_TO_EDITIONS,
  resolveGoogleNewsEditionsForTicker,
  normalizeHeadlineDedupeKey
} from '../src/server/services/liveNewsService';
import {
  buildDailySentimentRecordsFromLiveArticles,
  scoreRawLiveArticles,
  summarizeHeadlineScoring
} from '../src/server/math/nlpEngine';
import {
  collectDailyUniverseSentiment,
  getStratifiedUniverseTargets,
  startDailyUniverseSentimentScheduler,
  stopDailyUniverseSentimentScheduler
} from '../src/server/services/universeSentimentCollector';
import { parseTickerMasterCsv } from '../src/shared/tickerMetadata';
import {
  buildDailySentimentCoverageReport,
  UNIVERSE_ABLATION_MIN_OVERLAPPING_DAYS
} from '../src/server/services/sentimentCoverageReport';
import {
  evaluateSentimentAblationOnSeries,
  mulberry32,
  ABLATION_UNIVERSE_MIN_MATCHED_DATES
} from '../src/server/math/evaluation';
import {
  resetFinbertState,
  setFinbertPipelineOverride,
  setMultilingualPipelineOverride,
  SUPPORTED_MULTILINGUAL_LANGUAGES
} from '../src/server/math/finbertSentiment';
import { ComputedBar } from '../src/server/math/indicators';
import { DailySentimentRecord, NewsItem } from '../src/types';

function makeSyntheticBars(count: number, seed: number, startYear = 2025): ComputedBar[] {
  const rng = mulberry32(seed);
  const bars: ComputedBar[] = [];
  let price = 100;
  const startMs = Date.UTC(startYear, 0, 2);
  let dayOffset = 0;

  for (let i = 0; i < count; i++) {
    let d = new Date(startMs + dayOffset * 86_400_000);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
      dayOffset++;
      d = new Date(startMs + dayOffset * 86_400_000);
    }
    const isoDate = d.toISOString().slice(0, 10);
    dayOffset++;

    const ret = (rng() - 0.49) * 0.025;
    if (i > 0) price = Math.max(10, price * (1 + ret));
    const open = price * (1 - 0.002 + rng() * 0.004);
    const high = Math.max(open, price) * (1 + rng() * 0.006);
    const low = Math.min(open, price) * (1 - rng() * 0.006);

    bars.push({
      date: isoDate,
      open,
      high,
      low,
      close: price,
      volume: 1_000_000 + Math.floor(rng() * 500_000),
      sma20: price * (0.99 + rng() * 0.02),
      sma50: price * (0.98 + rng() * 0.04),
      ema12: price * (0.995 + rng() * 0.01),
      ema26: price * (0.99 + rng() * 0.02),
      rsi14: 45 + rng() * 20,
      macd: (rng() - 0.5) * 1.2,
      macdSignal: (rng() - 0.5) * 1.0,
      macdHist: (rng() - 0.5) * 0.4,
      bbUpper: price * 1.03,
      bbLower: price * 0.97,
      atr14: price * 0.018
    });
  }
  return bars;
}

describe('Universe Multilingual Daily Sentiment Collection & Reporting', () => {
  afterEach(() => {
    resetFinbertState();
    stopDailyUniverseSentimentScheduler();
  });

  it('resolves Google News RSS editions across all 12 supported languages and preserves non-Latin deduplication keys', () => {
    const cases: Array<{ ticker: string; country?: string; expectedLang: string }> = [
      { ticker: 'AAPL', country: 'US', expectedLang: 'en' },
      { ticker: 'RELIANCE.NS', country: 'IN', expectedLang: 'hi' },
      { ticker: 'SAP.DE', country: 'DE', expectedLang: 'de' },
      { ticker: 'MC.PA', country: 'FR', expectedLang: 'fr' },
      { ticker: 'ITX.MC', country: 'ES', expectedLang: 'es' },
      { ticker: 'ENEL.MI', country: 'IT', expectedLang: 'it' },
      { ticker: 'PETR4.SA', country: 'BR', expectedLang: 'pt' },
      { ticker: '7203.T', country: 'JP', expectedLang: 'ja' },
      { ticker: '600519.SS', country: 'CN', expectedLang: 'zh' },
      { ticker: 'BBCA.JK', country: 'ID', expectedLang: 'id' },
      { ticker: '1155.KL', country: 'MY', expectedLang: 'ms' },
      { ticker: 'EMAAR.DU', country: 'AE', expectedLang: 'ar' }
    ];

    for (const c of cases) {
      const editions = resolveGoogleNewsEditionsForTicker(c.ticker, c.country);
      assert.ok(
        editions.some((e) => e.language === c.expectedLang),
        `Expected ${c.ticker} (${c.country}) to include language=${c.expectedLang}`
      );
    }

    // Distinct non-ASCII headlines must produce distinct non-empty dedup keys (not collapse to '')
    const jaKey1 = normalizeHeadlineDedupeKey('トヨタ自動車の決算が大幅増益となり市場予想を上回る');
    const jaKey2 = normalizeHeadlineDedupeKey('ソニーグループが新製品発表で株価急伸');
    assert.ok(jaKey1.length > 5 && jaKey2.length > 5);
    assert.notEqual(jaKey1, jaKey2);

    const hiKey1 = normalizeHeadlineDedupeKey('रिलायंस इंडस्ट्रीज का तिमाही मुनाफा बढ़ा');
    const hiKey2 = normalizeHeadlineDedupeKey('टीसीएस ने नए अनुबंध पर हस्ताक्षर किए');
    assert.ok(hiKey1.length > 5 && hiKey2.length > 5);
    assert.notEqual(hiKey1, hiKey2);
  });

  it('aligns multilingual articles to exchange-local trading date, records source/language/model, and enforces noBackfill cutoff', async () => {
    const scored = await scoreRawLiveArticles('SAP.DE', [
      {
        title: 'SAP steigert Gewinn und hebt Prognose deutlich an',
        summary: 'Starkes Wachstum im Cloud-Geschäft übertrifft Erwartungen.',
        source: 'Reuters',
        url: 'https://example.com/de-today',
        publishedAt: '2026-11-30T10:00:00.000Z',
        isLive: true
      },
      {
        title: 'SAP meldet ältere Quartalszahlen',
        summary: 'Historischer Rückblick auf vorheriges Quartal.',
        source: 'Reuters',
        url: 'https://example.com/de-past',
        publishedAt: '2026-11-26T10:00:00.000Z',
        isLive: true
      },
      {
        title: 'SAP 주가 상승세 지속 및 실적 호조 전망',
        summary: 'Unsupported Korean headline must be excluded cleanly',
        source: 'Korea Herald',
        url: 'https://example.com/ko-skip',
        publishedAt: '2026-11-30T11:00:00.000Z',
        isLive: true
      }
    ]);

    assert.equal(scored[0].language, 'de');
    assert.equal(scored[2].sentimentSource, 'unsupported_language');

    // minTradingDate='2026-11-30' strictly excludes historical 2026-11-26 article (never backfills)
    const records: DailySentimentRecord[] = buildDailySentimentRecordsFromLiveArticles('SAP.DE', scored, {
      exchange: 'XETR',
      minTradingDate: '2026-11-30'
    });

    assert.equal(records.length, 1);
    assert.equal(records[0].date, '2026-11-30');
    assert.equal(records[0].language, 'de');
    assert.ok(records[0].sentimentSource === 'multilingual-transformer' || records[0].sentimentSource === 'multilingual-lexicon');
    assert.ok(records[0].modelId && records[0].modelId.length > 0);
    assert.ok(records[0].modelVersion && records[0].modelVersion.length > 0);
    assert.equal(records[0].articleCount, 1);

    // Non-blocking check for NewsItem shape without unsupported language
    const noArticlesPastOnly = buildDailySentimentRecordsFromLiveArticles('SAP.DE', [scored[1] as NewsItem], {
      exchange: 'XETR',
      minTradingDate: '2026-11-30'
    });
    assert.equal(noArticlesPastOnly.length, 0);
  });

  it('collectDailyUniverseSentiment targets stratified universe equities (beyond 62 curated tickers) with noBackfill=true', async () => {
    const { targets, sampling } = await getStratifiedUniverseTargets();
    assert.ok(targets.length > 62, `Expected stratified universe (${targets.length}) > 62 curated tickers`);
    assert.ok(sampling.exchangesCovered >= 20);

    const calls: Array<{ ticker: string; noBackfill?: boolean; exchange?: string; country?: string }> = [];
    const summary = await collectDailyUniverseSentiment({
      limit: 6,
      concurrency: 2,
      delayMs: 0,
      collectTickerFn: async (ticker, _name, options) => {
        calls.push({
          ticker,
          noBackfill: options?.noBackfill,
          exchange: options?.exchange,
          country: options?.country
        });
        const lang = ticker.endsWith('.DE') ? 'de' : ticker.endsWith('.T') ? 'ja' : 'en';
        const rec: DailySentimentRecord = {
          ticker,
          date: '2026-12-01',
          credibilityWeightedNetScore: 0.25,
          articleCount: 2,
          sentimentSource: lang === 'en' ? 'finbert' : 'multilingual-transformer',
          language: lang,
          modelId: lang === 'en' ? 'Xenova/finbert' : 'Xenova/distilbert-base-multilingual-cased-sentiments-student',
          modelVersion: 'test-v1',
          updatedAt: '2026-12-01T12:00:00.000Z'
        };
        return {
          liveNewsItems: [],
          dailyRecords: [rec],
          upsertStats: { inserted: 1, updatedToday: 0, skippedExistingPast: 0, skippedInvalid: 0 }
        };
      }
    });

    assert.equal(calls.length, 6);
    assert.ok(calls.every((c) => c.noBackfill === true && Boolean(c.exchange) && Boolean(c.country)));
    assert.equal(summary.tickersProcessed, 6);
    assert.equal(summary.inserted, 6);
    assert.equal(summary.byDate['2026-12-01'], 6);

    // Scheduler remains safely gated off in NODE_ENV=test
    const sched = startDailyUniverseSentimentScheduler();
    assert.equal(sched.started, false);
  });

  it('reports per-day ticker counts, language counts, and 60-day test window overlap readiness', () => {
    const sampleRecords: DailySentimentRecord[] = [
      {
        ticker: 'AAPL',
        date: '2026-11-28',
        credibilityWeightedNetScore: 0.3,
        articleCount: 4,
        sentimentSource: 'finbert',
        language: 'en',
        modelId: 'Xenova/finbert',
        modelVersion: 'onnx-prosusai-finbert-v1',
        updatedAt: '2026-11-28T16:00:00Z'
      },
      {
        ticker: 'SAP.DE',
        date: '2026-11-28',
        credibilityWeightedNetScore: 0.2,
        articleCount: 3,
        sentimentSource: 'multilingual-transformer',
        language: 'de',
        modelId: 'Xenova/distilbert-base-multilingual-cased-sentiments-student',
        modelVersion: 'onnx-lxyuan-mbert-v1',
        updatedAt: '2026-11-28T16:00:00Z'
      },
      {
        ticker: '7203.T',
        date: '2026-11-28',
        credibilityWeightedNetScore: -0.1,
        articleCount: 2,
        sentimentSource: 'multilingual-lexicon',
        language: 'ja',
        modelId: 'multilingual-lexicon-v1',
        modelVersion: 'v1',
        updatedAt: '2026-11-28T06:00:00Z'
      },
      {
        ticker: 'AAPL',
        date: '2026-12-01',
        credibilityWeightedNetScore: 0.1,
        articleCount: 2,
        sentimentSource: 'finbert',
        language: 'en',
        modelId: 'Xenova/finbert',
        modelVersion: 'onnx-prosusai-finbert-v1',
        updatedAt: '2026-12-01T15:00:00Z'
      },
      {
        // Unsupported records excluded cleanly
        ticker: '005930.KS',
        date: '2026-12-01',
        credibilityWeightedNetScore: 0,
        articleCount: 1,
        sentimentSource: 'unsupported_language',
        language: 'ko',
        modelId: 'unsupported',
        modelVersion: 'n/a',
        updatedAt: '2026-12-01T05:00:00Z'
      }
    ];

    const report = buildDailySentimentCoverageReport(sampleRecords, {
      universeTickers: new Set(['AAPL', 'SAP.DE', '7203.T', 'MSFT']),
      testWindowRange: { start: '2026-06-01', end: '2026-12-01' },
      requiredOverlapDays: UNIVERSE_ABLATION_MIN_OVERLAPPING_DAYS
    });

    assert.equal(report.distinctDates, 2);
    assert.equal(report.distinctTickers, 3);
    assert.equal(report.distinctLanguages, 3);
    assert.deepEqual(report.languages, ['de', 'en', 'ja']);
    assert.equal(report.universeCoverage?.coveredTickersCount, 3);
    assert.equal(report.universeCoverage?.coveragePct, 75);
    assert.equal(report.testWindowOverlap?.overlappingDays, 2);
    assert.equal(report.testWindowOverlap?.meetsThreshold, false);

    assert.equal(report.days[0].date, '2026-11-28');
    assert.equal(report.days[0].tickerCount, 3);
    assert.equal(report.days[0].languageCount, 3);
    assert.deepEqual(report.days[0].languages, ['de', 'en', 'ja']);

    assert.equal(report.days[1].date, '2026-12-01');
    assert.equal(report.days[1].tickerCount, 1);
    assert.equal(report.days[1].languageCount, 1);
    assert.deepEqual(report.days[1].languages, ['en']);
  });

  it('gates paired universe ablation on 60+ overlapping trading days and breaks down metrics by language group', () => {
    const usBars = makeSyntheticBars(265, 401);
    const deBars = makeSyntheticBars(265, 402);
    const jpBars = makeSyntheticBars(265, 403);

    // Sub-threshold (25 days < 60): overall unavailable, but reports per-language-group progress
    const partialRecords = (bars: ComputedBar[], ticker: string, language: string): DailySentimentRecord[] =>
      bars.slice(215, 240).map((b, i) => ({
        ticker,
        date: b.date,
        credibilityWeightedNetScore: Number((Math.sin(i * 0.35) * 0.4).toFixed(4)),
        articleCount: 3,
        sentimentSource: language === 'en' ? 'finbert' : 'multilingual-transformer',
        language,
        modelId: language === 'en' ? 'Xenova/finbert' : 'Xenova/distilbert-base-multilingual-cased-sentiments-student',
        modelVersion: 'test-v1',
        updatedAt: `${b.date}T12:00:00Z`
      }));

    const gatedResult = evaluateSentimentAblationOnSeries(
      [
        { ticker: 'AAPL', bars: usBars, sentimentRecords: partialRecords(usBars, 'AAPL', 'en') },
        { ticker: 'SAP.DE', bars: deBars, sentimentRecords: partialRecords(deBars, 'SAP.DE', 'de') }
      ],
      {
        minMatchedSamples: 30,
        minMatchedDates: ABLATION_UNIVERSE_MIN_MATCHED_DATES,
        resamples: 100
      }
    );

    assert.equal(gatedResult.available, false);
    assert.equal(gatedResult.minRequiredDates, 60);
    assert.ok(gatedResult.matchedDates < 60);
    assert.ok(gatedResult.byLanguageGroup?.en);
    assert.equal(gatedResult.byLanguageGroup.en.available, false);
    assert.ok(gatedResult.byLanguageGroup?.de);
    assert.ok(gatedResult.byLanguageGroup?.non_en);

    // 65+ overlapping trading days: unlocks paired ablation AND emits language-group breakdowns for en, non_en, de, ja
    const fullRecords = (bars: ComputedBar[], ticker: string, language: string): DailySentimentRecord[] =>
      bars.slice(145, 260).map((b, i) => ({
        ticker,
        date: b.date,
        credibilityWeightedNetScore: Number((Math.cos(i * 0.25) * 0.45).toFixed(4)),
        articleCount: 4,
        sentimentSource: language === 'en' ? 'finbert' : 'multilingual-transformer',
        language,
        modelId: language === 'en' ? 'Xenova/finbert' : 'Xenova/distilbert-base-multilingual-cased-sentiments-student',
        modelVersion: 'test-v1',
        updatedAt: `${b.date}T12:00:00Z`
      }));

    const fullResult = evaluateSentimentAblationOnSeries(
      [
        { ticker: 'AAPL', bars: usBars, sentimentRecords: fullRecords(usBars, 'AAPL', 'en') },
        { ticker: 'SAP.DE', bars: deBars, sentimentRecords: deBars ? fullRecords(deBars, 'SAP.DE', 'de') : [] },
        { ticker: '7203.T', bars: jpBars, sentimentRecords: fullRecords(jpBars, '7203.T', 'ja') }
      ],
      {
        minMatchedSamples: 30,
        minMatchedDates: ABLATION_UNIVERSE_MIN_MATCHED_DATES,
        resamples: 150
      }
    );

    assert.equal(fullResult.available, true);
    assert.ok(fullResult.matchedDates >= 60);
    assert.ok(fullResult.byLanguageGroup);
    assert.ok(fullResult.byLanguageGroup.en?.available);
    assert.ok(fullResult.byLanguageGroup.non_en?.available);
    assert.ok(fullResult.byLanguageGroup.de?.available);
    assert.ok(fullResult.byLanguageGroup.ja?.available);
    assert.deepEqual(fullResult.byLanguageGroup.non_en.languagesIncluded, ['de', 'ja']);
    assert.ok(fullResult.byLanguageGroup.en.pairedDiff?.directionalAccuracyDiffCI95);
    assert.ok(fullResult.byLanguageGroup.de.pairedDiff?.maeDiff != null);
    assert.ok(fullResult.byLanguageGroup.ja.pairedDiff?.maeDiff != null);
  });

  it('maps all 38 ticker_master exchanges + 12 supported languages, falls back to English with country gl, removes Indian special-casing, and builds local-name/stripped queries', () => {
    assert.equal(Object.keys(EXCHANGE_TO_EDITIONS).length, 38);

    // Every exchange MIC present in scripts/seeds/global_tickers.csv must be explicitly mapped
    const csvPath = path.resolve(process.cwd(), 'scripts/seeds/global_tickers.csv');
    const csvItems = parseTickerMasterCsv(fs.readFileSync(csvPath, 'utf8'));
    const csvExchanges = Array.from(new Set(csvItems.map((i) => i.exchange))).sort();
    assert.equal(csvExchanges.length, 38);
    for (const mic of csvExchanges) {
      assert.ok(EXCHANGE_TO_EDITIONS[mic]?.length > 0, `Missing Google News edition mapping for exchange ${mic}`);
    }

    // All 11 multilingual languages + en appear in COUNTRY_TO_EDITIONS
    const configuredLanguages = new Set(
      Object.values(COUNTRY_TO_EDITIONS)
        .flat()
        .map((e) => e.language)
    );
    assert.ok(configuredLanguages.has('en'));
    for (const lang of SUPPORTED_MULTILINGUAL_LANGUAGES) {
      assert.ok(configuredLanguages.has(lang), `Missing locale mapping for supported language ${lang}`);
    }

    // Unsupported-native-language exchanges fall back to English with that country's `gl`
    const unsupportedFallbacks: Array<{ ticker: string; exchange: string; country: string; expectedGl: string }> = [
      { ticker: '005930.KS', exchange: 'XKRX', country: 'KR', expectedGl: 'KR' },
      { ticker: '247540.KQ', exchange: 'XKOS', country: 'KR', expectedGl: 'KR' },
      { ticker: 'VOLV-B.ST', exchange: 'XSTO', country: 'SE', expectedGl: 'SE' },
      { ticker: 'NOVO-B.CO', exchange: 'XCSE', country: 'DK', expectedGl: 'DK' },
      { ticker: 'NOKIA.HE', exchange: 'XHEL', country: 'FI', expectedGl: 'FI' },
      { ticker: 'EQNR.OL', exchange: 'XOSL', country: 'NO', expectedGl: 'NO' },
      { ticker: 'ASML.AS', exchange: 'XAMS', country: 'NL', expectedGl: 'NL' },
      { ticker: 'PKO.WA', exchange: 'XWAR', country: 'PL', expectedGl: 'PL' },
      { ticker: 'THYAO.IS', exchange: 'XIST', country: 'TR', expectedGl: 'TR' },
      { ticker: 'PTT-R.BK', exchange: 'XBKK', country: 'TH', expectedGl: 'TH' }
    ];
    for (const row of unsupportedFallbacks) {
      const eds = resolveGoogleNewsEditionsForTicker(row.ticker, {
        exchange: row.exchange,
        country: row.country
      });
      assert.equal(eds[0].language, 'en');
      assert.equal(eds[0].gl, row.expectedGl);
      assert.equal(eds[0].ceid, `${row.expectedGl}:en`);
    }

    // Unknown/arbitrary country ISO-2 falls back cleanly to English with country's gl
    const arbitraryEd = resolveGoogleNewsEditionsForTicker('VIC.VN', { country: 'VN' });
    assert.deepEqual(arbitraryEd.map((e) => [e.language, e.gl, e.ceid]), [['en', 'VN', 'VN:en']]);

    // Shared display exchangeCode ('EURONEXT') still honors ticker suffix (.AS -> NL, not forced to FR)
    const nlWithSharedCode = resolveGoogleNewsEditionsForTicker('AALB.AS', { exchange: 'EURONEXT', country: 'NL' });
    assert.equal(nlWithSharedCode[0].gl, 'NL');
    assert.equal(nlWithSharedCode[0].language, 'en');

    // India is strictly a table entry (XNSE/XBOM/IN/.NS/.BO), never triggered by keyword special-casing
    const indiaByMic = resolveGoogleNewsEditionsForTicker('FOOBAR', { exchange: 'XNSE' });
    assert.ok(indiaByMic.some((e) => e.gl === 'IN' && e.language === 'hi'));
    const nonIndiaNameMatch = resolveGoogleNewsEditionsForTicker('RELIANCE_US');
    assert.equal(nonIndiaNameMatch[0].gl, 'US');

    // Query construction: local/master name when available, stripped ticker otherwise
    assert.equal(buildNewsSearchQuery('7203.T', 'Toyota Motor Corporation'), 'Toyota Motor Corporation');
    assert.equal(buildNewsSearchQuery('RELIANCE.NS', 'Reliance Industries Limited'), 'Reliance Industries Limited');
    assert.equal(buildNewsSearchQuery('SAP.DE', 'SAP.DE'), 'SAP');
    assert.equal(buildNewsSearchQuery('005930.KS', ''), '005930');
    assert.equal(buildNewsSearchQuery('NOVO-B.CO'), 'NOVO-B');
  });

  it('routes headlines through language detection and tracks transformer-scored, lexicon-fallback, unsupported-skipped, and per-exchange coverage', async () => {
    // Allow FinBERT (en) to score via override while simulating multilingual transformer failure so multilingual-lexicon fallback runs, plus unsupported Korean
    setFinbertPipelineOverride(async () => async (texts) => {
      const list = Array.isArray(texts) ? texts : [texts];
      return list.map(() => [
        { label: 'positive', score: 0.85 },
        { label: 'neutral', score: 0.1 },
        { label: 'negative', score: 0.05 }
      ]);
    });
    setMultilingualPipelineOverride(async () => {
      throw new Error('simulated multilingual ONNX unavailability');
    });

    const scored = await scoreRawLiveArticles('MULTI.TEST', [
      {
        title: 'Apple shares surge to record high after strong quarterly earnings beat',
        summary: '',
        source: 'Reuters',
        url: 'https://example.com/en1',
        publishedAt: '2026-12-01T10:00:00.000Z',
        isLive: true
      },
      {
        title: 'SAP steigert Gewinn deutlich und meldet starkes Wachstum',
        summary: '',
        source: 'Handelsblatt',
        url: 'https://example.com/de1',
        publishedAt: '2026-12-01T09:00:00.000Z',
        isLive: true
      },
      {
        title: '삼성전자 주가 상승세 지속 및 실적 호조 전망',
        summary: '',
        source: 'Korea Herald',
        url: 'https://example.com/ko1',
        publishedAt: '2026-12-01T08:00:00.000Z',
        isLive: true
      }
    ]);

    const breakdown = summarizeHeadlineScoring(scored);
    assert.equal(breakdown.totalHeadlines, 3);
    assert.equal(breakdown.scoredCount, 1);
    assert.equal(breakdown.lexiconFallbackCount, 1);
    assert.equal(breakdown.unsupportedSkippedCount, 1);
    assert.equal(breakdown.byLanguage.en.scored, 1);
    assert.equal(breakdown.byLanguage.de.lexiconFallback, 1);
    assert.equal(breakdown.byLanguage.ko.unsupportedSkipped, 1);

    const summary = await collectDailyUniverseSentiment({
      limit: 4,
      concurrency: 2,
      delayMs: 0,
      collectTickerFn: async (ticker) => {
        const items = await scoreRawLiveArticles(ticker, [
          {
            title: 'Global equity posts strong quarterly revenue growth',
            summary: '',
            source: 'Reuters',
            url: `https://example.com/${ticker}`,
            publishedAt: '2026-12-01T10:00:00.000Z',
            isLive: true
          }
        ]);
        const hb = summarizeHeadlineScoring(items);
        return {
          liveNewsItems: items,
          dailyRecords: buildDailySentimentRecordsFromLiveArticles(ticker, items),
          upsertStats: { inserted: 1, updatedToday: 0, skippedExistingPast: 0, skippedInvalid: 0 },
          headlineBreakdown: hb
        };
      }
    });

    assert.equal(summary.tickersWithHeadline, 4);
    assert.equal(summary.totalHeadlinesRetrieved, 4);
    assert.equal(summary.totalHeadlinesScored, 4);
    assert.equal(summary.headlineBreakdownByLanguage.en?.scored, 4);
    assert.ok(Object.keys(summary.byExchange).length >= 1);
    for (const ex of Object.values(summary.byExchange)) {
      assert.equal(ex.headlineCoveragePct, 100);
      assert.equal(ex.headlinesPerTicker, 1);
      assert.equal(ex.languageMix.en, ex.tickersProcessed);
    }
  });
});
