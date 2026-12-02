import 'dotenv/config';
import { collectDailyUniverseSentiment } from '../src/server/services/universeSentimentCollector';
import {
  DEFAULT_UNIVERSE_PER_EXCHANGE,
  DEFAULT_UNIVERSE_SAMPLE_SEED
} from '../src/server/math/universeSampling';
import { closePool } from '../src/db/index';

function parseCliArgs(argv: string[]) {
  let perExchange = DEFAULT_UNIVERSE_PER_EXCHANGE;
  let seed = DEFAULT_UNIVERSE_SAMPLE_SEED;
  let limit = 0;
  let concurrency = 4;
  let maxArticles = 12;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--per-exchange=')) {
      const n = Number(arg.slice('--per-exchange='.length));
      if (Number.isInteger(n) && n > 0) perExchange = n;
    } else if (arg === '--per-exchange' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n > 0) perExchange = n;
    } else if (arg.startsWith('--seed=')) {
      const s = Number(arg.slice('--seed='.length));
      if (Number.isInteger(s)) seed = s;
    } else if (arg === '--seed' && argv[i + 1]) {
      const s = Number(argv[++i]);
      if (Number.isInteger(s)) seed = s;
    } else if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length));
      if (Number.isInteger(n) && n > 0) limit = n;
    } else if (arg === '--limit' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n > 0) limit = n;
    } else if (arg.startsWith('--concurrency=')) {
      const n = Number(arg.slice('--concurrency='.length));
      if (Number.isInteger(n) && n > 0) concurrency = n;
    } else if (arg === '--concurrency' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n > 0) concurrency = n;
    } else if (arg.startsWith('--max-articles=')) {
      const n = Number(arg.slice('--max-articles='.length));
      if (Number.isInteger(n) && n > 0) maxArticles = n;
    } else if (arg === '--max-articles' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n > 0) maxArticles = n;
    }
  }

  return { perExchange, seed, limit, concurrency, maxArticles };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  console.log(
    `[Sentiment Collect CLI] Starting forward-only live news sentiment sweep (noBackfill=true, perExchange=${args.perExchange}, seed=${args.seed}, concurrency=${args.concurrency}${args.limit > 0 ? `, limit=${args.limit}` : ''})...`
  );

  const summary = await collectDailyUniverseSentiment({
    perExchange: args.perExchange,
    seed: args.seed,
    limit: args.limit > 0 ? args.limit : undefined,
    concurrency: args.concurrency,
    maxArticlesPerTicker: args.maxArticles,
    logProgress: true
  });

  console.log('\n=== Daily Universe Sentiment Collection Summary ===');
  console.log(`Started At        : ${summary.startedAt}`);
  console.log(`Finished At       : ${summary.finishedAt} (${(summary.durationMs / 1000).toFixed(1)}s)`);
  console.log(`Universe Size     : ${summary.universeSize} tickers across ${summary.exchangesCovered} exchanges`);
  console.log(`Tickers Processed : ${summary.tickersProcessed} (with headlines=${summary.tickersWithHeadline}, with supported sentiment=${summary.tickersWithSupportedSentiment}, errors=${summary.tickersErrored})`);
  console.log(`Headlines Summary : total=${summary.totalHeadlinesRetrieved} | transformerScored=${summary.totalHeadlinesScored} | lexiconFallback=${summary.totalHeadlinesLexiconFallback} | unsupportedSkipped=${summary.totalHeadlinesUnsupportedSkipped}`);
  console.log(`Records Produced  : ${summary.recordsProduced} (inserted=${summary.inserted}, updatedToday=${summary.updatedToday}, skippedExistingPast=${summary.skippedExistingPast}, skippedInvalid=${summary.skippedInvalid})`);
  console.log(`Records By Lang   : ${JSON.stringify(summary.byLanguage)}`);
  console.log(`Records By Source : ${JSON.stringify(summary.bySource)}`);
  console.log(`Records By Date   : ${JSON.stringify(summary.byDate)}`);

  const langEntries = Object.entries(summary.headlineBreakdownByLanguage).sort((a, b) => b[1].total - a[1].total);
  if (langEntries.length > 0) {
    console.log('\nPer-Language Headline Routing & Scoring:');
    for (const [lang, s] of langEntries) {
      console.log(
        `  - ${lang.padEnd(4)}: total=${String(s.total).padStart(4)} | scored=${String(s.scored).padStart(4)} | lexiconFallback=${String(s.lexiconFallback).padStart(4)} | unsupportedSkipped=${String(s.unsupportedSkipped).padStart(4)} | sources=${JSON.stringify(s.bySentimentSource)}`
      );
    }
  }

  const exchangeEntries = Object.values(summary.byExchange).sort((a, b) => a.exchange.localeCompare(b.exchange));
  if (exchangeEntries.length > 0) {
    console.log('\nPer-Exchange News Coverage (Stratified Audit Universe):');
    for (const ex of exchangeEntries) {
      const langMixStr = Object.entries(ex.languageMix)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}:${v}`)
        .join(', ');
      console.log(
        `  - ${ex.exchange.padEnd(4)} (${ex.exchangeCode}/${ex.country}): tickersWithHeadline=${ex.tickersWithHeadline}/${ex.tickersProcessed} (${ex.headlineCoveragePct}%) | headlines=${ex.totalHeadlines} (${ex.headlinesPerTicker}/ticker) | langMix=[${langMixStr || 'none'}]`
      );
    }
  }
}

const keepAlive = setInterval(() => {}, 1000);
main()
  .catch((err) => {
    console.error('[Sentiment Collect CLI] Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    clearInterval(keepAlive);
    await closePool().catch(() => {});
  });
