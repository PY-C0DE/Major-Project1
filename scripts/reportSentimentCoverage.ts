import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../src/server/store/db';
import { getStratifiedUniverseTargets } from '../src/server/services/universeSentimentCollector';
import {
  buildDailySentimentCoverageReport,
  UNIVERSE_ABLATION_MIN_OVERLAPPING_DAYS
} from '../src/server/services/sentimentCoverageReport';
import { closePool } from '../src/db/index';

function parseArgs(argv: string[]) {
  return {
    asJson: argv.includes('--json'),
    detailed: argv.includes('--detailed')
  };
}

function loadLatestUniverseTestWindows(): {
  range?: { start: string; end: string };
  tickerWindows: Map<string, { start: string; end: string; exchange?: string; country?: string }>;
} {
  const tickerWindows = new Map<
    string,
    { start: string; end: string; exchange?: string; country?: string }
  >();
  let range: { start: string; end: string } | undefined;

  const candidates = [
    path.resolve(process.cwd(), 'audit-output/universe-audit.json'),
    path.resolve(process.cwd(), 'audit-output/audit.json')
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!range && raw?.testWindowStart && raw?.testWindowEnd) {
        range = {
          start: String(raw.testWindowStart).slice(0, 10),
          end: String(raw.testWindowEnd).slice(0, 10)
        };
      }
      if (Array.isArray(raw?.assets)) {
        for (const a of raw.assets) {
          if (a?.ticker && a?.testWindowStart && a?.testWindowEnd && !tickerWindows.has(String(a.ticker).toUpperCase())) {
            tickerWindows.set(String(a.ticker).toUpperCase(), {
              start: String(a.testWindowStart).slice(0, 10),
              end: String(a.testWindowEnd).slice(0, 10),
              ...(a.exchange ? { exchange: String(a.exchange) } : {}),
              ...(a.country ? { country: String(a.country) } : {})
            });
          }
        }
      }
      if (tickerWindows.size > 0) break;
    } catch {
      // Ignore malformed file
    }
  }
  return { range, tickerWindows };
}

async function main() {
  const { asJson, detailed } = parseArgs(process.argv.slice(2));
  const [records, universe] = await Promise.all([
    db.getAllDailySentiment(),
    getStratifiedUniverseTargets()
  ]);

  const universeTickers = new Set(universe.targets.map((t) => t.symbol.toUpperCase()));
  const { range: testWindowRange, tickerWindows } = loadLatestUniverseTestWindows();

  const report = buildDailySentimentCoverageReport(records, {
    universeTickers,
    testWindowRange,
    tickerTestWindows: tickerWindows.size > 0 ? tickerWindows : undefined,
    requiredOverlapDays: UNIVERSE_ABLATION_MIN_OVERLAPPING_DAYS
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('\n=== Daily News Sentiment Coverage Report ===');
  console.log(`Generated At      : ${report.generatedAt}`);
  console.log(`Total Records     : ${report.totalRecords}`);
  console.log(`Distinct Dates    : ${report.distinctDates}${report.dateRange ? ` (${report.dateRange.start} -> ${report.dateRange.end})` : ''}`);
  console.log(`Distinct Tickers  : ${report.distinctTickers}`);
  console.log(`Distinct Languages: ${report.distinctLanguages} [${report.languages.join(', ') || 'none'}]`);
  if (report.universeCoverage) {
    console.log(
      `Universe Coverage : ${report.universeCoverage.coveredTickersCount}/${report.universeCoverage.universeTickersCount} (${report.universeCoverage.coveragePct}%) active stratified tickers`
    );
  }
  if (report.testWindowOverlap) {
    console.log(
      `Test Window Overlap: ${report.testWindowOverlap.overlappingDays}/${report.testWindowOverlap.requiredOverlapDays} day(s) in [${report.testWindowOverlap.testWindowStart} -> ${report.testWindowOverlap.testWindowEnd}] (${report.testWindowOverlap.overlappingRecords} record(s), readyForAblation=${report.testWindowOverlap.meetsThreshold})`
    );
  }
  if (report.perTickerTestWindowOverlap) {
    const pt = report.perTickerTestWindowOverlap;
    console.log(
      `Per-Ticker Overlap : ${pt.tickersWithAnyOverlapCount}/${pt.tickersWithTestWindowCount} audited ticker(s) have >=1 day inside their own test window | >=10d=${pt.tickersWithAtLeast10DaysCount} | >=30d=${pt.tickersWithAtLeast30DaysCount} | >=60d=${pt.tickersWithAtLeast60DaysCount} | min=${pt.minOverlappingDays}, median=${pt.medianOverlappingDays}, mean=${pt.meanOverlappingDays}, max=${pt.maxOverlappingDays}`
    );
  }

  console.log('\nDate       | Tickers | Languages | Records | Articles | Language Codes');
  console.log('-----------+---------+-----------+---------+----------+-----------------------------');
  if (report.days.length === 0) {
    console.log('(no sentiment records stored)');
  } else {
    for (const day of report.days) {
      const langSummary = Object.entries(day.byLanguage)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([l, c]) => `${l}:${c}`)
        .join(', ');
      console.log(
        `${day.date} | ${String(day.tickerCount).padStart(7)} | ${String(day.languageCount).padStart(9)} | ${String(day.recordCount).padStart(7)} | ${String(day.totalArticles).padStart(8)} | ${langSummary}`
      );
    }
  }

  if (report.perTickerTestWindowOverlap) {
    const rowsToPrint = detailed
      ? report.perTickerTestWindowOverlap.tickers
      : report.perTickerTestWindowOverlap.tickers.filter((t) => t.overlappingDays > 0).slice(0, 20);
    if (rowsToPrint.length > 0) {
      console.log(
        `\nPer-Ticker Test Window Overlap (${detailed ? 'All' : `Top ${rowsToPrint.length} of ${report.perTickerTestWindowOverlap.tickersWithAnyOverlapCount} with overlap`}):`
      );
      console.log('Ticker         | Exch | OverlapDays | Test Window              | Languages');
      console.log('---------------+------+-------------+--------------------------+----------------');
      for (const row of rowsToPrint) {
        console.log(
          `${row.ticker.padEnd(14)} | ${(row.exchange || '-').padEnd(4)} | ${String(row.overlappingDays).padStart(11)} | ${row.testWindowStart} -> ${row.testWindowEnd} | ${row.languages.join(',') || 'none'}`
        );
      }
    }
  }
}

const keepAlive = setInterval(() => {}, 1000);
main()
  .catch((err) => {
    console.error('[Sentiment Report CLI] Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    clearInterval(keepAlive);
    await closePool().catch(() => {});
  });
