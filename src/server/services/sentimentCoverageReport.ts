import { DailySentimentRecord } from '../../types';

export interface DailySentimentCoverageDayRow {
  date: string;
  tickerCount: number;
  languageCount: number;
  languages: string[];
  recordCount: number;
  totalArticles: number;
  byLanguage: Record<string, number>;
  bySource: Record<string, number>;
  inTestWindow?: boolean;
}

export interface PerTickerTestWindowOverlap {
  ticker: string;
  exchange?: string;
  country?: string;
  testWindowStart: string;
  testWindowEnd: string;
  overlappingDays: number;
  overlappingRecords: number;
  totalArticlesInWindow: number;
  languages: string[];
}

export interface DailySentimentCoverageReport {
  generatedAt: string;
  totalRecords: number;
  distinctDates: number;
  distinctTickers: number;
  distinctLanguages: number;
  languages: string[];
  dateRange: { start: string; end: string } | null;
  universeCoverage?: {
    universeTickersCount: number;
    coveredTickersCount: number;
    coveragePct: number;
  };
  testWindowOverlap?: {
    testWindowStart: string;
    testWindowEnd: string;
    requiredOverlapDays: number;
    overlappingDays: number;
    overlappingRecords: number;
    meetsThreshold: boolean;
  };
  perTickerTestWindowOverlap?: {
    tickersWithTestWindowCount: number;
    tickersWithAnyOverlapCount: number;
    tickersWithAtLeast10DaysCount: number;
    tickersWithAtLeast30DaysCount: number;
    tickersWithAtLeast60DaysCount: number;
    minOverlappingDays: number;
    medianOverlappingDays: number;
    meanOverlappingDays: number;
    maxOverlappingDays: number;
    tickers: PerTickerTestWindowOverlap[];
  };
  days: DailySentimentCoverageDayRow[];
}

export const UNIVERSE_ABLATION_MIN_OVERLAPPING_DAYS = 60;

/**
 * Summarizes stored daily sentiment records per exchange-local trading day:
 * how many distinct tickers and languages have sentiment records on each date,
 * plus language/source breakdowns, overall test-window overlap, and per-ticker test-window overlap.
 */
export function buildDailySentimentCoverageReport(
  records: DailySentimentRecord[],
  options?: {
    universeTickers?: Set<string>;
    testWindowDates?: Set<string>;
    testWindowRange?: { start: string; end: string };
    tickerTestWindows?: Map<
      string,
      { start: string; end: string; exchange?: string; country?: string }
    >;
    requiredOverlapDays?: number;
  }
): DailySentimentCoverageReport {
  const validRecords = (records || []).filter(
    (r) => r && r.ticker && r.date && r.articleCount > 0 && r.sentimentSource !== 'unsupported_language'
  );

  const byDate = new Map<
    string,
    {
      tickers: Set<string>;
      languages: Set<string>;
      byLanguage: Record<string, number>;
      bySource: Record<string, number>;
      recordCount: number;
      totalArticles: number;
    }
  >();

  const allTickers = new Set<string>();
  const allLanguages = new Set<string>();
  const coveredUniverseTickers = new Set<string>();
  const recordsByTicker = new Map<string, DailySentimentRecord[]>();

  for (const rec of validRecords) {
    const date = rec.date.slice(0, 10);
    const ticker = rec.ticker.trim().toUpperCase();
    const lang = (rec.language || 'en').trim().toLowerCase() || 'en';

    allTickers.add(ticker);
    allLanguages.add(lang);
    if (options?.universeTickers?.has(ticker)) {
      coveredUniverseTickers.add(ticker);
    }

    const tList = recordsByTicker.get(ticker) || [];
    tList.push(rec);
    recordsByTicker.set(ticker, tList);

    let bucket = byDate.get(date);
    if (!bucket) {
      bucket = {
        tickers: new Set<string>(),
        languages: new Set<string>(),
        byLanguage: {},
        bySource: {},
        recordCount: 0,
        totalArticles: 0
      };
      byDate.set(date, bucket);
    }

    bucket.tickers.add(ticker);
    bucket.languages.add(lang);
    bucket.byLanguage[lang] = (bucket.byLanguage[lang] || 0) + 1;
    bucket.bySource[rec.sentimentSource] = (bucket.bySource[rec.sentimentSource] || 0) + 1;
    bucket.recordCount += 1;
    bucket.totalArticles += rec.articleCount;
  }

  const sortedDates = Array.from(byDate.keys()).sort();
  const days: DailySentimentCoverageDayRow[] = sortedDates.map((date) => {
    const b = byDate.get(date)!;
    const languages = Array.from(b.languages).sort();
    const inTestWindow =
      options?.testWindowDates
        ? options.testWindowDates.has(date)
        : options?.testWindowRange
          ? date >= options.testWindowRange.start && date <= options.testWindowRange.end
          : undefined;
    return {
      date,
      tickerCount: b.tickers.size,
      languageCount: languages.length,
      languages,
      recordCount: b.recordCount,
      totalArticles: b.totalArticles,
      byLanguage: b.byLanguage,
      bySource: b.bySource,
      ...(inTestWindow !== undefined ? { inTestWindow } : {})
    };
  });

  let testWindowOverlap: DailySentimentCoverageReport['testWindowOverlap'];
  const requiredOverlapDays = options?.requiredOverlapDays ?? UNIVERSE_ABLATION_MIN_OVERLAPPING_DAYS;
  if (options?.testWindowRange || options?.testWindowDates) {
    const overlappingDaysList = days.filter((d) => d.inTestWindow);
    const overlappingRecords = overlappingDaysList.reduce((acc, d) => acc + d.recordCount, 0);
    const windowDatesSorted = options.testWindowDates
      ? Array.from(options.testWindowDates).sort()
      : [];
    const start =
      options.testWindowRange?.start ?? (windowDatesSorted[0] || '');
    const end =
      options.testWindowRange?.end ?? (windowDatesSorted[windowDatesSorted.length - 1] || '');
    testWindowOverlap = {
      testWindowStart: start,
      testWindowEnd: end,
      requiredOverlapDays,
      overlappingDays: overlappingDaysList.length,
      overlappingRecords,
      meetsThreshold: overlappingDaysList.length >= requiredOverlapDays
    };
  }

  let perTickerTestWindowOverlap: DailySentimentCoverageReport['perTickerTestWindowOverlap'];
  if (options?.tickerTestWindows && options.tickerTestWindows.size > 0) {
    const tickerRows: PerTickerTestWindowOverlap[] = [];
    for (const [rawTicker, win] of options.tickerTestWindows.entries()) {
      const upper = rawTicker.trim().toUpperCase();
      const recs = recordsByTicker.get(upper) || [];
      const uniqueDates = new Set<string>();
      const langs = new Set<string>();
      let overlappingRecords = 0;
      let totalArticlesInWindow = 0;
      for (const r of recs) {
        const d = r.date.slice(0, 10);
        if (d >= win.start && d <= win.end) {
          uniqueDates.add(d);
          langs.add((r.language || 'en').trim().toLowerCase() || 'en');
          overlappingRecords += 1;
          totalArticlesInWindow += r.articleCount;
        }
      }
      tickerRows.push({
        ticker: upper,
        ...(win.exchange ? { exchange: win.exchange } : {}),
        ...(win.country ? { country: win.country } : {}),
        testWindowStart: win.start,
        testWindowEnd: win.end,
        overlappingDays: uniqueDates.size,
        overlappingRecords,
        totalArticlesInWindow,
        languages: Array.from(langs).sort()
      });
    }

    tickerRows.sort((a, b) => b.overlappingDays - a.overlappingDays || a.ticker.localeCompare(b.ticker));
    const countsAsc = tickerRows.map((t) => t.overlappingDays).sort((a, b) => a - b);
    const n = countsAsc.length;
    const mid = Math.floor(n / 2);
    const medianOverlappingDays =
      n === 0 ? 0 : n % 2 === 1 ? countsAsc[mid] : Number(((countsAsc[mid - 1] + countsAsc[mid]) / 2).toFixed(2));
    const sum = countsAsc.reduce((acc, c) => acc + c, 0);

    perTickerTestWindowOverlap = {
      tickersWithTestWindowCount: n,
      tickersWithAnyOverlapCount: tickerRows.filter((t) => t.overlappingDays > 0).length,
      tickersWithAtLeast10DaysCount: tickerRows.filter((t) => t.overlappingDays >= 10).length,
      tickersWithAtLeast30DaysCount: tickerRows.filter((t) => t.overlappingDays >= 30).length,
      tickersWithAtLeast60DaysCount: tickerRows.filter((t) => t.overlappingDays >= 60).length,
      minOverlappingDays: n > 0 ? countsAsc[0] : 0,
      medianOverlappingDays,
      meanOverlappingDays: n > 0 ? Number((sum / n).toFixed(2)) : 0,
      maxOverlappingDays: n > 0 ? countsAsc[n - 1] : 0,
      tickers: tickerRows
    };
  }

  const sortedAllLanguages = Array.from(allLanguages).sort();

  return {
    generatedAt: new Date().toISOString(),
    totalRecords: validRecords.length,
    distinctDates: days.length,
    distinctTickers: allTickers.size,
    distinctLanguages: sortedAllLanguages.length,
    languages: sortedAllLanguages,
    dateRange:
      sortedDates.length > 0
        ? { start: sortedDates[0], end: sortedDates[sortedDates.length - 1] }
        : null,
    ...(options?.universeTickers
      ? {
          universeCoverage: {
            universeTickersCount: options.universeTickers.size,
            coveredTickersCount: coveredUniverseTickers.size,
            coveragePct:
              options.universeTickers.size > 0
                ? Number(((coveredUniverseTickers.size / options.universeTickers.size) * 100).toFixed(2))
                : 0
          }
        }
      : {}),
    ...(testWindowOverlap ? { testWindowOverlap } : {}),
    ...(perTickerTestWindowOverlap ? { perTickerTestWindowOverlap } : {}),
    days
  };
}
