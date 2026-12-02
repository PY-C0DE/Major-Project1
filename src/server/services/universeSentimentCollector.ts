import fs from 'node:fs';
import path from 'node:path';
import { db } from '../store/db';
import { parseTickerMasterCsv } from '../../shared/tickerMetadata';
import {
  DEFAULT_UNIVERSE_PER_EXCHANGE,
  DEFAULT_UNIVERSE_SAMPLE_SEED,
  stratifiedSampleUniverse
} from '../math/universeSampling';
import {
  collectAndPersistLiveSentimentForTicker,
  HeadlineLanguageScoringStats,
  summarizeHeadlineScoring
} from '../math/nlpEngine';
import { TickerMasterItem, UniverseSamplingMetadata } from '../../types';

export const DEFAULT_COLLECTION_INTERVAL_MS = 12 * 60 * 60 * 1000; // Twice per 24h cycle so every exchange timezone captures its exchange-local trading day without ever backfilling past days
export const DEFAULT_INITIAL_COLLECTION_DELAY_MS = 5 * 60 * 1000;

export interface ExchangeNewsCoverageSummary {
  exchange: string;
  exchangeCode: string;
  country: string;
  tickersRequested: number;
  tickersProcessed: number;
  tickersWithHeadline: number;
  tickersWithSupportedSentiment: number;
  headlineCoveragePct: number;
  totalHeadlines: number;
  headlinesPerTicker: number;
  languageMix: Record<string, number>;
  scored: number;
  lexiconFallback: number;
  unsupportedSkipped: number;
}

export interface UniverseSentimentCollectionSummary {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  perExchange: number;
  seed: number;
  exchangesCovered: number;
  universeSize: number;
  tickersProcessed: number;
  tickersWithHeadline: number;
  tickersWithSupportedSentiment: number;
  tickersErrored: number;
  liveArticlesScored: number;
  totalHeadlinesRetrieved: number;
  totalHeadlinesScored: number;
  totalHeadlinesLexiconFallback: number;
  totalHeadlinesUnsupportedSkipped: number;
  recordsProduced: number;
  inserted: number;
  updatedToday: number;
  skippedExistingPast: number;
  skippedInvalid: number;
  byLanguage: Record<string, number>;
  headlineBreakdownByLanguage: Record<string, HeadlineLanguageScoringStats>;
  bySource: Record<string, number>;
  byDate: Record<string, number>;
  byExchange: Record<string, ExchangeNewsCoverageSummary>;
}

export async function getStratifiedUniverseTargets(options?: {
  perExchange?: number;
  seed?: number;
}): Promise<{
  targets: TickerMasterItem[];
  sampling: UniverseSamplingMetadata;
}> {
  const perExchange = options?.perExchange ?? DEFAULT_UNIVERSE_PER_EXCHANGE;
  const seed = options?.seed ?? DEFAULT_UNIVERSE_SAMPLE_SEED;

  let masterTickers = await db.getAllTickers(false);
  if (masterTickers.length <= 100) {
    const csvPath = path.resolve(process.cwd(), 'scripts/seeds/global_tickers.csv');
    if (fs.existsSync(csvPath)) {
      const csvItems = parseTickerMasterCsv(fs.readFileSync(csvPath, 'utf8'));
      if (csvItems.length > 0) {
        await db.upsertTickers(csvItems);
        masterTickers = await db.getAllTickers(false);
      }
    }
  }

  const sampled = stratifiedSampleUniverse(masterTickers, { perExchange, seed });
  return {
    targets: sampled.sampledActive,
    sampling: sampled.sampling
  };
}

let inFlightSweep: Promise<UniverseSentimentCollectionSummary> | null = null;
let lastSweepSummary: UniverseSentimentCollectionSummary | null = null;
let lastScheduledJobId: string | null = null;
let schedulerInitialTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerIntervalTimer: ReturnType<typeof setInterval> | null = null;
let schedulerStartedAt: string | null = null;

/**
 * Runs a single forward-only daily sentiment collection pass across every active ticker
 * in the stratified universe (`DEFAULT_UNIVERSE_PER_EXCHANGE`, `DEFAULT_UNIVERSE_SAMPLE_SEED`).
 * Uses existing language routing (`finbert` / `multilingual-transformer` / lexicon fallbacks),
 * aligns each article to the exchange-local trading date, and NEVER back-fills past days.
 */
export async function collectDailyUniverseSentiment(options?: {
  perExchange?: number;
  seed?: number;
  limit?: number;
  concurrency?: number;
  maxArticlesPerTicker?: number;
  delayMs?: number;
  logProgress?: boolean;
  onProgress?: (completed: number, total: number, message?: string) => void;
  collectTickerFn?: (
    ticker: string,
    companyName: string,
    opts?: Parameters<typeof collectAndPersistLiveSentimentForTicker>[2]
  ) => Promise<
    Omit<Awaited<ReturnType<typeof collectAndPersistLiveSentimentForTicker>>, 'headlineBreakdown'> & {
      headlineBreakdown?: ReturnType<typeof summarizeHeadlineScoring>;
    }
  >;
}): Promise<UniverseSentimentCollectionSummary> {
  if (inFlightSweep) {
    return inFlightSweep;
  }

  const run = async (): Promise<UniverseSentimentCollectionSummary> => {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const perExchange = options?.perExchange ?? DEFAULT_UNIVERSE_PER_EXCHANGE;
    const seed = options?.seed ?? DEFAULT_UNIVERSE_SAMPLE_SEED;
    const concurrency = Math.max(1, Math.min(10, options?.concurrency ?? 4));
    const maxArticlesPerTicker = options?.maxArticlesPerTicker ?? 12;
    const delayMs = Math.max(0, options?.delayMs ?? 120);
    const collectFn = options?.collectTickerFn ?? collectAndPersistLiveSentimentForTicker;

    const { targets, sampling } = await getStratifiedUniverseTargets({ perExchange, seed });
    const slice =
      options?.limit && options.limit > 0 ? targets.slice(0, options.limit) : targets;

    let tickersProcessed = 0;
    let tickersWithHeadline = 0;
    let tickersWithSupportedSentiment = 0;
    let tickersErrored = 0;
    let liveArticlesScored = 0;
    let totalHeadlinesRetrieved = 0;
    let totalHeadlinesScored = 0;
    let totalHeadlinesLexiconFallback = 0;
    let totalHeadlinesUnsupportedSkipped = 0;
    let recordsProduced = 0;
    let inserted = 0;
    let updatedToday = 0;
    let skippedExistingPast = 0;
    let skippedInvalid = 0;
    const byLanguage: Record<string, number> = {};
    const headlineBreakdownByLanguage: Record<string, HeadlineLanguageScoringStats> = {};
    const bySource: Record<string, number> = {};
    const byDate: Record<string, number> = {};
    const byExchange: Record<string, ExchangeNewsCoverageSummary> = {};

    for (const item of slice) {
      const mic = (item.exchange || 'UNKNOWN').trim().toUpperCase();
      if (!byExchange[mic]) {
        byExchange[mic] = {
          exchange: mic,
          exchangeCode: item.exchangeCode || mic,
          country: item.country || 'US',
          tickersRequested: 0,
          tickersProcessed: 0,
          tickersWithHeadline: 0,
          tickersWithSupportedSentiment: 0,
          headlineCoveragePct: 0,
          totalHeadlines: 0,
          headlinesPerTicker: 0,
          languageMix: {},
          scored: 0,
          lexiconFallback: 0,
          unsupportedSkipped: 0
        };
      }
      byExchange[mic].tickersRequested += 1;
    }

    for (let i = 0; i < slice.length; i += concurrency) {
      const batch = slice.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (item) => {
          const mic = (item.exchange || 'UNKNOWN').trim().toUpperCase();
          const exBucket = byExchange[mic];
          try {
            const res = await collectFn(item.symbol, item.name, {
              bypassCache: true,
              maxArticles: maxArticlesPerTicker,
              persistToDisk: true,
              exchange: item.exchange,
              country: item.country,
              noBackfill: true
            });
            const breakdown = res.headlineBreakdown || summarizeHeadlineScoring(res.liveNewsItems);

            tickersProcessed++;
            exBucket.tickersProcessed += 1;
            liveArticlesScored += res.liveNewsItems.length;
            totalHeadlinesRetrieved += breakdown.totalHeadlines;
            totalHeadlinesScored += breakdown.scoredCount;
            totalHeadlinesLexiconFallback += breakdown.lexiconFallbackCount;
            totalHeadlinesUnsupportedSkipped += breakdown.unsupportedSkippedCount;
            exBucket.totalHeadlines += breakdown.totalHeadlines;
            exBucket.scored += breakdown.scoredCount;
            exBucket.lexiconFallback += breakdown.lexiconFallbackCount;
            exBucket.unsupportedSkipped += breakdown.unsupportedSkippedCount;

            if (res.liveNewsItems.length > 0) {
              tickersWithHeadline++;
              exBucket.tickersWithHeadline += 1;
            }
            recordsProduced += res.dailyRecords.length;
            if (res.dailyRecords.length > 0) {
              tickersWithSupportedSentiment++;
              exBucket.tickersWithSupportedSentiment += 1;
            }
            inserted += res.upsertStats.inserted;
            updatedToday += res.upsertStats.updatedToday;
            skippedExistingPast += res.upsertStats.skippedExistingPast;
            skippedInvalid += res.upsertStats.skippedInvalid;

            for (const [lang, stats] of Object.entries(breakdown.byLanguage)) {
              exBucket.languageMix[lang] = (exBucket.languageMix[lang] || 0) + stats.total;
              if (!headlineBreakdownByLanguage[lang]) {
                headlineBreakdownByLanguage[lang] = {
                  total: 0,
                  scored: 0,
                  lexiconFallback: 0,
                  unsupportedSkipped: 0,
                  bySentimentSource: {}
                };
              }
              const targetStats = headlineBreakdownByLanguage[lang];
              targetStats.total += stats.total;
              targetStats.scored += stats.scored;
              targetStats.lexiconFallback += stats.lexiconFallback;
              targetStats.unsupportedSkipped += stats.unsupportedSkipped;
              for (const [src, cnt] of Object.entries(stats.bySentimentSource)) {
                targetStats.bySentimentSource[src] = (targetStats.bySentimentSource[src] || 0) + cnt;
              }
            }

            for (const rec of res.dailyRecords) {
              const langKey = (rec.language || 'en').trim().toLowerCase();
              byLanguage[langKey] = (byLanguage[langKey] || 0) + 1;
              bySource[rec.sentimentSource] = (bySource[rec.sentimentSource] || 0) + 1;
              byDate[rec.date] = (byDate[rec.date] || 0) + 1;
            }
          } catch {
            tickersProcessed++;
            exBucket.tickersProcessed += 1;
            tickersErrored++;
          }
        })
      );

      options?.onProgress?.(
        tickersProcessed,
        slice.length || 1,
        `Collected ${tickersProcessed}/${slice.length} universe tickers (records=${recordsProduced})`
      );

      if (options?.logProgress && (tickersProcessed % 60 === 0 || tickersProcessed === slice.length)) {
        console.log(
          `[Universe Sentiment] Progress ${tickersProcessed}/${slice.length} | headlines=${totalHeadlinesRetrieved} (scored=${totalHeadlinesScored}, lexicon=${totalHeadlinesLexiconFallback}, unsupported=${totalHeadlinesUnsupportedSkipped}) | records=${recordsProduced} | languages=${JSON.stringify(byLanguage)}`
        );
      }

      if (delayMs > 0 && i + concurrency < slice.length) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    for (const ex of Object.values(byExchange)) {
      const denom = ex.tickersProcessed || ex.tickersRequested || 1;
      ex.headlineCoveragePct = Number(((ex.tickersWithHeadline / denom) * 100).toFixed(1));
      ex.headlinesPerTicker = Number((ex.totalHeadlines / denom).toFixed(2));
    }

    const finishedAtMs = Date.now();
    const summary: UniverseSentimentCollectionSummary = {
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: finishedAtMs - startedAtMs,
      perExchange,
      seed,
      exchangesCovered: Object.keys(byExchange).length || sampling.exchangesCovered,
      universeSize: slice.length,
      tickersProcessed,
      tickersWithHeadline,
      tickersWithSupportedSentiment,
      tickersErrored,
      liveArticlesScored,
      totalHeadlinesRetrieved,
      totalHeadlinesScored,
      totalHeadlinesLexiconFallback,
      totalHeadlinesUnsupportedSkipped,
      recordsProduced,
      inserted,
      updatedToday,
      skippedExistingPast,
      skippedInvalid,
      byLanguage,
      headlineBreakdownByLanguage,
      bySource,
      byDate,
      byExchange
    };
    lastSweepSummary = summary;
    return summary;
  };

  inFlightSweep = run().finally(() => {
    inFlightSweep = null;
  });
  return inFlightSweep;
}

export function startDailyUniverseSentimentScheduler(options?: {
  intervalMs?: number;
  initialDelayMs?: number;
  perExchange?: number;
  seed?: number;
  forceEnable?: boolean;
  enqueueJobFn?: (payload: Record<string, unknown>) => Promise<{ id?: string; status?: string }>;
}): { started: boolean; intervalMs: number; viaQueue: boolean; reason?: string } {
  if (
    !options?.forceEnable &&
    (process.env.DAILY_SENTIMENT_COLLECTION_ENABLED === 'false' ||
      process.env.NODE_ENV === 'test')
  ) {
    return {
      started: false,
      intervalMs: 0,
      viaQueue: true,
      reason: 'Disabled via DAILY_SENTIMENT_COLLECTION_ENABLED=false or NODE_ENV=test'
    };
  }

  if (schedulerIntervalTimer) {
    return {
      started: true,
      viaQueue: true,
      intervalMs: Number(process.env.DAILY_SENTIMENT_INTERVAL_MS || options?.intervalMs || DEFAULT_COLLECTION_INTERVAL_MS)
    };
  }

  const parsedEnvInterval = Number(process.env.DAILY_SENTIMENT_INTERVAL_MS);
  const intervalMs =
    Number.isFinite(parsedEnvInterval) && parsedEnvInterval >= 60_000
      ? parsedEnvInterval
      : options?.intervalMs ?? DEFAULT_COLLECTION_INTERVAL_MS;
  const initialDelayMs = options?.initialDelayMs ?? DEFAULT_INITIAL_COLLECTION_DELAY_MS;
  schedulerStartedAt = new Date().toISOString();

  const dispatchViaQueue = async () => {
    const payload: Record<string, unknown> = {
      ...(options?.perExchange !== undefined ? { perExchange: options.perExchange } : {}),
      ...(options?.seed !== undefined ? { seed: options.seed } : {})
    };
    try {
      if (options?.enqueueJobFn) {
        const job = await options.enqueueJobFn(payload);
        lastScheduledJobId = job?.id ?? null;
      } else {
        const { getBackgroundJobQueue } = await import('../jobs/jobQueue');
        const queue = getBackgroundJobQueue();
        const job = await queue.enqueueAsync('universe_sentiment', payload, 'daily-universe-scheduler');
        lastScheduledJobId = job.id;
      }
      console.log(
        `[Universe Sentiment Scheduler] Enqueued scheduled daily universe sentiment job${lastScheduledJobId ? ` (${lastScheduledJobId})` : ''}`
      );
    } catch (err) {
      console.warn('[Universe Sentiment Scheduler] Failed to enqueue daily universe job:', err);
    }
  };

  schedulerInitialTimer = setTimeout(() => {
    void dispatchViaQueue();
  }, initialDelayMs);
  schedulerInitialTimer.unref();

  schedulerIntervalTimer = setInterval(() => {
    void dispatchViaQueue();
  }, intervalMs);
  schedulerIntervalTimer.unref();

  return { started: true, intervalMs, viaQueue: true };
}

export function stopDailyUniverseSentimentScheduler(): void {
  if (schedulerInitialTimer) {
    clearTimeout(schedulerInitialTimer);
    schedulerInitialTimer = null;
  }
  if (schedulerIntervalTimer) {
    clearInterval(schedulerIntervalTimer);
    schedulerIntervalTimer = null;
  }
  schedulerStartedAt = null;
  lastScheduledJobId = null;
}

export function getDailyUniverseSentimentSchedulerStatus() {
  return {
    active: Boolean(schedulerIntervalTimer),
    startedAt: schedulerStartedAt,
    inFlight: Boolean(inFlightSweep),
    lastScheduledJobId,
    lastSweep: lastSweepSummary
  };
}
