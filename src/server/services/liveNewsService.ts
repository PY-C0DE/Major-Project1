/**
 * Live Financial News Service
 * Ingests real-time financial breaking news from Google News RSS and Yahoo Finance
 * with market-aware locale routing (all 38 ticker_master exchanges + supported multilingual languages),
 * HTML entity sanitation, and multi-source deduplication.
 */

import { getMarketDataProvider, stripExchangeSuffix } from '../providers/marketDataProvider';
import { tryResolveExchangeMicInfo } from '../../shared/tickerMetadata';

export interface RawLiveArticle {
  title: string;
  summary: string;
  source: string;
  url: string;
  publishedAt: string;
  isLive: true;
  feedProvider?: 'google-news-rss' | 'yahoo-finance';
  searchLocale?: string;
}

interface CacheEntry {
  timestamp: number;
  articles: RawLiveArticle[];
}

const NEWS_CACHE = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes cache

/**
 * Sanitizes raw HTML and decodes HTML entities into clean human-readable text
 */
function cleanHtmlText(text: string): string {
  if (!text) return '';
  const unescaped = text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ');

  return unescaped
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses XML items from Google News RSS feed without external XML parser dependency.
 * Never injects synthetic English boilerplate summaries so non-English language detection stays uncorrupted.
 */
function parseGoogleNewsRss(xmlText: string, searchLocale?: string): RawLiveArticle[] {
  const articles: RawLiveArticle[] = [];
  const itemMatches = xmlText.match(/<item>([\s\S]*?)<\/item>/g);
  if (!itemMatches) return articles;

  for (const itemXml of itemMatches) {
    try {
      const titleMatch = itemXml.match(/<title>([\s\S]*?)<\/title>/);
      let rawTitle = titleMatch ? titleMatch[1] : '';
      rawTitle = cleanHtmlText(rawTitle);

      let source = 'Financial News';
      const lastDashIdx = rawTitle.lastIndexOf(' - ');
      if (lastDashIdx > 15) {
        source = rawTitle.substring(lastDashIdx + 3).trim();
        rawTitle = rawTitle.substring(0, lastDashIdx).trim();
      }

      const sourceMatch = itemXml.match(/<source[^>]*>([\s\S]*?)<\/source>/);
      if (sourceMatch && sourceMatch[1]) {
        source = cleanHtmlText(sourceMatch[1]);
      }

      const linkMatch = itemXml.match(/<link>([\s\S]*?)<\/link>/);
      const url = linkMatch ? linkMatch[1].trim() : '';

      const pubDateMatch = itemXml.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
      let publishedAt = new Date().toISOString();
      if (pubDateMatch && pubDateMatch[1]) {
        const parsed = new Date(pubDateMatch[1]);
        if (!isNaN(parsed.getTime())) {
          publishedAt = parsed.toISOString();
        }
      }

      const descMatch = itemXml.match(/<description>([\s\S]*?)<\/description>/);
      let summary = descMatch ? cleanHtmlText(descMatch[1]) : '';
      if (
        !summary ||
        summary === rawTitle ||
        summary.length < 20 ||
        (summary.startsWith(rawTitle) && summary.length <= rawTitle.length + source.length + 8)
      ) {
        summary = '';
      }

      if (rawTitle && rawTitle.length > 10) {
        articles.push({
          title: rawTitle,
          summary,
          source,
          url,
          publishedAt,
          isLive: true,
          feedProvider: 'google-news-rss',
          ...(searchLocale ? { searchLocale } : {})
        });
      }
    } catch {
      // Skip malformed item
    }
  }

  return articles;
}

/**
 * Fetches real-time articles via active MarketDataProvider
 */
async function fetchYahooFinanceNews(ticker: string, companyName: string, newsCount = 8): Promise<RawLiveArticle[]> {
  try {
    const res = await getMarketDataProvider().getNews(ticker, companyName, {
      bypassCache: true,
      maxArticles: newsCount
    });
    return res.articles.map((a) => ({
      ...a,
      feedProvider: a.feedProvider || 'yahoo-finance'
    }));
  } catch {
    return [];
  }
}

export interface GoogleNewsEdition {
  hl: string;
  gl: string;
  ceid: string;
  language: string;
  querySuffix: string;
}

export function buildEnglishCountryEdition(country: string, hlOverride?: string): GoogleNewsEdition {
  const gl = country.trim().toUpperCase();
  return {
    hl: hlOverride || 'en',
    gl,
    ceid: `${gl}:en`,
    language: 'en',
    querySuffix: 'stock'
  };
}

const US_EN_EDITION: GoogleNewsEdition = buildEnglishCountryEdition('US', 'en-US');

/**
 * Country ISO-2 -> Google News RSS editions.
 * Covers English plus all 11 non-English languages supported by `finbertSentiment.ts`
 * (`ar, de, es, fr, hi, id, it, ja, ms, pt, zh`).
 * Countries whose primary language is not in the multilingual scorer fall back to English
 * with that country's `gl` (e.g., KR, SE, DK, FI, NO, NL, PL, TR, TH).
 */
export const COUNTRY_TO_EDITIONS: Record<string, GoogleNewsEdition[]> = {
  US: [US_EN_EDITION],
  GB: [buildEnglishCountryEdition('GB', 'en-GB')],
  IE: [buildEnglishCountryEdition('IE', 'en-IE')],
  AU: [buildEnglishCountryEdition('AU', 'en-AU')],
  NZ: [buildEnglishCountryEdition('NZ', 'en-NZ')],
  ZA: [buildEnglishCountryEdition('ZA', 'en-ZA')],
  IN: [
    buildEnglishCountryEdition('IN', 'en-IN'),
    { hl: 'hi-IN', gl: 'IN', ceid: 'IN:hi', language: 'hi', querySuffix: 'शेयर' }
  ],
  CA: [
    buildEnglishCountryEdition('CA', 'en-CA'),
    { hl: 'fr-CA', gl: 'CA', ceid: 'CA:fr', language: 'fr', querySuffix: 'action' }
  ],
  DE: [
    { hl: 'de', gl: 'DE', ceid: 'DE:de', language: 'de', querySuffix: 'Aktie' },
    buildEnglishCountryEdition('DE')
  ],
  AT: [
    { hl: 'de-AT', gl: 'AT', ceid: 'AT:de', language: 'de', querySuffix: 'Aktie' },
    buildEnglishCountryEdition('AT')
  ],
  CH: [
    { hl: 'de-CH', gl: 'CH', ceid: 'CH:de', language: 'de', querySuffix: 'Aktie' },
    { hl: 'fr-CH', gl: 'CH', ceid: 'CH:fr', language: 'fr', querySuffix: 'action' },
    { hl: 'it-CH', gl: 'CH', ceid: 'CH:it', language: 'it', querySuffix: 'azioni' },
    buildEnglishCountryEdition('CH')
  ],
  FR: [
    { hl: 'fr', gl: 'FR', ceid: 'FR:fr', language: 'fr', querySuffix: 'action' },
    buildEnglishCountryEdition('FR')
  ],
  BE: [
    { hl: 'fr-BE', gl: 'BE', ceid: 'BE:fr', language: 'fr', querySuffix: 'action' },
    buildEnglishCountryEdition('BE')
  ],
  ES: [
    { hl: 'es', gl: 'ES', ceid: 'ES:es', language: 'es', querySuffix: 'acciones' },
    buildEnglishCountryEdition('ES')
  ],
  MX: [
    { hl: 'es-419', gl: 'MX', ceid: 'MX:es-419', language: 'es', querySuffix: 'acciones' },
    buildEnglishCountryEdition('MX')
  ],
  IT: [
    { hl: 'it', gl: 'IT', ceid: 'IT:it', language: 'it', querySuffix: 'azioni' },
    buildEnglishCountryEdition('IT')
  ],
  BR: [
    { hl: 'pt-BR', gl: 'BR', ceid: 'BR:pt-419', language: 'pt', querySuffix: 'ações' },
    buildEnglishCountryEdition('BR')
  ],
  PT: [
    { hl: 'pt-PT', gl: 'PT', ceid: 'PT:pt-150', language: 'pt', querySuffix: 'ações' },
    buildEnglishCountryEdition('PT')
  ],
  JP: [
    { hl: 'ja', gl: 'JP', ceid: 'JP:ja', language: 'ja', querySuffix: '株価' },
    buildEnglishCountryEdition('JP')
  ],
  CN: [
    { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans', language: 'zh', querySuffix: '股票' },
    buildEnglishCountryEdition('CN')
  ],
  HK: [
    { hl: 'zh-HK', gl: 'HK', ceid: 'HK:zh-Hant', language: 'zh', querySuffix: '股票' },
    buildEnglishCountryEdition('HK', 'en-HK')
  ],
  TW: [
    { hl: 'zh-TW', gl: 'TW', ceid: 'TW:zh-Hant', language: 'zh', querySuffix: '股票' },
    buildEnglishCountryEdition('TW')
  ],
  SG: [
    buildEnglishCountryEdition('SG', 'en-SG'),
    { hl: 'zh-SG', gl: 'SG', ceid: 'SG:zh-Hans', language: 'zh', querySuffix: '股票' }
  ],
  ID: [
    { hl: 'id', gl: 'ID', ceid: 'ID:id', language: 'id', querySuffix: 'saham' },
    buildEnglishCountryEdition('ID')
  ],
  MY: [
    { hl: 'ms', gl: 'MY', ceid: 'MY:ms', language: 'ms', querySuffix: 'saham' },
    buildEnglishCountryEdition('MY', 'en-MY')
  ],
  AE: [
    { hl: 'ar', gl: 'AE', ceid: 'AE:ar', language: 'ar', querySuffix: 'سهم' },
    buildEnglishCountryEdition('AE')
  ],
  SA: [
    { hl: 'ar', gl: 'SA', ceid: 'SA:ar', language: 'ar', querySuffix: 'سهم' },
    buildEnglishCountryEdition('SA')
  ],
  EG: [
    { hl: 'ar', gl: 'EG', ceid: 'EG:ar', language: 'ar', querySuffix: 'سهم' },
    buildEnglishCountryEdition('EG')
  ],
  QA: [
    { hl: 'ar', gl: 'QA', ceid: 'QA:ar', language: 'ar', querySuffix: 'سهم' },
    buildEnglishCountryEdition('QA')
  ],
  // Countries whose native languages are not in the multilingual scorer fall back to English with the country's `gl`
  NL: [buildEnglishCountryEdition('NL')],
  KR: [buildEnglishCountryEdition('KR')],
  SE: [buildEnglishCountryEdition('SE')],
  DK: [buildEnglishCountryEdition('DK')],
  FI: [buildEnglishCountryEdition('FI')],
  NO: [buildEnglishCountryEdition('NO')],
  PL: [buildEnglishCountryEdition('PL')],
  TR: [buildEnglishCountryEdition('TR')],
  TH: [buildEnglishCountryEdition('TH')]
};

/**
 * ISO 10383 Exchange MIC -> Google News RSS editions covering all 38 exchanges in ticker_master.
 * India (`XNSE`, `XBOM`) is handled uniformly as an entry in this table, not a special case.
 */
export const EXCHANGE_TO_EDITIONS: Record<string, GoogleNewsEdition[]> = {
  XNSE: COUNTRY_TO_EDITIONS.IN,
  XBOM: COUNTRY_TO_EDITIONS.IN,
  XNAS: COUNTRY_TO_EDITIONS.US,
  XNYS: COUNTRY_TO_EDITIONS.US,
  XLON: COUNTRY_TO_EDITIONS.GB,
  XDUB: COUNTRY_TO_EDITIONS.IE,
  XETR: COUNTRY_TO_EDITIONS.DE,
  XWBO: COUNTRY_TO_EDITIONS.AT,
  XSWX: COUNTRY_TO_EDITIONS.CH,
  XPAR: COUNTRY_TO_EDITIONS.FR,
  XBRU: COUNTRY_TO_EDITIONS.BE,
  XAMS: COUNTRY_TO_EDITIONS.NL,
  XMAD: COUNTRY_TO_EDITIONS.ES,
  XMEX: COUNTRY_TO_EDITIONS.MX,
  XMIL: COUNTRY_TO_EDITIONS.IT,
  BVMF: COUNTRY_TO_EDITIONS.BR,
  XLIS: COUNTRY_TO_EDITIONS.PT,
  XTKS: COUNTRY_TO_EDITIONS.JP,
  XSHG: COUNTRY_TO_EDITIONS.CN,
  XSHE: COUNTRY_TO_EDITIONS.CN,
  XHKG: COUNTRY_TO_EDITIONS.HK,
  XTAI: COUNTRY_TO_EDITIONS.TW,
  XSES: COUNTRY_TO_EDITIONS.SG,
  XIDX: COUNTRY_TO_EDITIONS.ID,
  XKLS: COUNTRY_TO_EDITIONS.MY,
  XTSE: COUNTRY_TO_EDITIONS.CA,
  XASX: COUNTRY_TO_EDITIONS.AU,
  XNZE: COUNTRY_TO_EDITIONS.NZ,
  XJSE: COUNTRY_TO_EDITIONS.ZA,
  XKRX: COUNTRY_TO_EDITIONS.KR,
  XKOS: COUNTRY_TO_EDITIONS.KR,
  XSTO: COUNTRY_TO_EDITIONS.SE,
  XCSE: COUNTRY_TO_EDITIONS.DK,
  XHEL: COUNTRY_TO_EDITIONS.FI,
  XOSL: COUNTRY_TO_EDITIONS.NO,
  XWAR: COUNTRY_TO_EDITIONS.PL,
  XIST: COUNTRY_TO_EDITIONS.TR,
  XBKK: COUNTRY_TO_EDITIONS.TH
};

/**
 * Resolves the search query term for a ticker:
 * uses the company's local/master name when available (and distinct from the raw/stripped symbol),
 * otherwise falls back to the ticker symbol with the exchange suffix removed.
 */
export function buildNewsSearchQuery(ticker: string, companyName?: string): string {
  const upperTicker = ticker.trim().toUpperCase();
  const cleanTicker = stripExchangeSuffix(upperTicker);
  const trimmedName = (companyName || '').trim();
  if (
    trimmedName.length > 0 &&
    trimmedName.toUpperCase() !== upperTicker &&
    trimmedName.toUpperCase() !== cleanTicker
  ) {
    return trimmedName;
  }
  return cleanTicker;
}

/**
 * Resolves the Google News RSS edition(s) for a ticker using its exchange MIC, suffix, and/or ISO-2 country code.
 * Covers all 38 ticker_master exchanges and all supported multilingual scorer languages
 * (`ar, de, es, fr, hi, id, it, ja, ms, pt, zh`) plus English fallback with the country's `gl`.
 */
export function resolveGoogleNewsEditionsForTicker(
  ticker: string,
  countryOrOptions?: string | { country?: string; exchange?: string },
  exchangeArg?: string
): GoogleNewsEdition[] {
  const upperTicker = ticker.trim().toUpperCase();
  const rawCountry =
    typeof countryOrOptions === 'string' ? countryOrOptions : countryOrOptions?.country;
  const rawExchange =
    exchangeArg ?? (typeof countryOrOptions === 'object' ? countryOrOptions?.exchange : undefined);

  const upperExchange = rawExchange?.trim().toUpperCase();
  if (upperExchange && EXCHANGE_TO_EDITIONS[upperExchange]) {
    return EXCHANGE_TO_EDITIONS[upperExchange];
  }

  // If ticker carries an explicit exchange suffix (e.g. `.AS`, `.CO`, `.NS`, `.T`), resolve MIC from suffix before shared display codes (`EURONEXT`)
  const hasDotSuffix = upperTicker.lastIndexOf('.') > 0;
  const suffixMicInfo = hasDotSuffix ? tryResolveExchangeMicInfo(upperTicker) : null;
  if (suffixMicInfo && EXCHANGE_TO_EDITIONS[suffixMicInfo.mic]) {
    return EXCHANGE_TO_EDITIONS[suffixMicInfo.mic];
  }

  if (upperExchange) {
    const hintMicInfo = tryResolveExchangeMicInfo(upperTicker, upperExchange);
    if (hintMicInfo && EXCHANGE_TO_EDITIONS[hintMicInfo.mic]) {
      return EXCHANGE_TO_EDITIONS[hintMicInfo.mic];
    }
  }

  const upperCountry = rawCountry?.trim().toUpperCase();
  if (upperCountry) {
    if (COUNTRY_TO_EDITIONS[upperCountry]) {
      return COUNTRY_TO_EDITIONS[upperCountry];
    }
    if (/^[A-Z]{2}$/.test(upperCountry)) {
      return [buildEnglishCountryEdition(upperCountry)];
    }
  }

  return [US_EN_EDITION];
}

/**
 * Fetches real-time articles from Google News RSS across resolved market-aware language editions.
 */
async function fetchGoogleNewsRss(
  ticker: string,
  companyName: string,
  options?: { country?: string; exchange?: string }
): Promise<RawLiveArticle[]> {
  const baseQuery = buildNewsSearchQuery(ticker, companyName);
  const editions = resolveGoogleNewsEditionsForTicker(ticker, {
    country: options?.country,
    exchange: options?.exchange
  });

  const editionResults = await Promise.allSettled(
    editions.map(async (ed) => {
      const searchTerms = ed.querySuffix ? `${baseQuery} ${ed.querySuffix}` : baseQuery;
      const endpoint = `https://news.google.com/rss/search?q=${encodeURIComponent(searchTerms)}&hl=${encodeURIComponent(ed.hl)}&gl=${encodeURIComponent(ed.gl)}&ceid=${encodeURIComponent(ed.ceid)}`;
      const res = await fetch(endpoint, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        signal: AbortSignal.timeout(6000)
      });
      if (!res.ok) return [];
      const xml = await res.text();
      return parseGoogleNewsRss(xml, `${ed.hl}|${ed.gl}`);
    })
  );

  // Interleave articles round-robin across editions so local-language and English editions both surface
  const perEditionBuckets: RawLiveArticle[][] = [];
  for (const r of editionResults) {
    if (r.status === 'fulfilled' && Array.isArray(r.value) && r.value.length > 0) {
      perEditionBuckets.push(r.value);
    }
  }

  const collected: RawLiveArticle[] = [];
  const maxLen = perEditionBuckets.reduce((m, b) => Math.max(m, b.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const bucket of perEditionBuckets) {
      if (i < bucket.length) {
        collected.push(bucket[i]);
      }
    }
  }
  return collected;
}

export function normalizeHeadlineDedupeKey(title: string): string {
  const stripped = (title || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return stripped.slice(0, 40) || (title || '').toLowerCase().trim().slice(0, 40);
}

/**
 * Main export: fetches real-time live news for a given ticker & company name
 */
export async function fetchLiveNewsForTicker(
  ticker: string,
  companyName = '',
  options?: { bypassCache?: boolean; maxArticles?: number; country?: string; exchange?: string }
): Promise<RawLiveArticle[]> {
  const cacheKey = `${ticker.toUpperCase()}:${(options?.exchange || '').toUpperCase()}:${(options?.country || '').toUpperCase()}`;
  const cached = NEWS_CACHE.get(cacheKey);
  const now = Date.now();
  const maxArticles = options?.maxArticles ?? 8;

  if (!options?.bypassCache && cached && now - cached.timestamp < CACHE_TTL_MS && cached.articles.length > 0) {
    return cached.articles.slice(0, maxArticles);
  }

  try {
    const queryTerm = buildNewsSearchQuery(ticker, companyName);
    const [rssArticles, yahooArticles] = await Promise.allSettled([
      fetchGoogleNewsRss(ticker, companyName, {
        country: options?.country,
        exchange: options?.exchange
      }),
      fetchYahooFinanceNews(ticker, queryTerm, Math.max(8, maxArticles))
    ]);

    const combined: RawLiveArticle[] = [];

    if (rssArticles.status === 'fulfilled' && Array.isArray(rssArticles.value)) {
      combined.push(...rssArticles.value);
    }
    if (yahooArticles.status === 'fulfilled' && Array.isArray(yahooArticles.value)) {
      combined.push(...yahooArticles.value);
    }

    const seenTitles = new Set<string>();
    const deduplicated: RawLiveArticle[] = [];

    for (const art of combined) {
      const normalized = normalizeHeadlineDedupeKey(art.title);
      if (normalized && !seenTitles.has(normalized)) {
        seenTitles.add(normalized);
        deduplicated.push(art);
      }
    }

    // Sort newest-first within each searchLocale/feedProvider bucket, then interleave round-robin
    // so both local-language and English editions surface within maxArticles, then sort final selection newest-first.
    const byBucket = new Map<string, RawLiveArticle[]>();
    for (const art of deduplicated) {
      const key = art.searchLocale || art.feedProvider || 'default';
      const arr = byBucket.get(key) || [];
      arr.push(art);
      byBucket.set(key, arr);
    }
    for (const arr of byBucket.values()) {
      arr.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
    }

    const balanced: RawLiveArticle[] = [];
    const buckets = Array.from(byBucket.values());
    for (let idx = 0; balanced.length < maxArticles; idx++) {
      let pushed = false;
      for (const bucket of buckets) {
        if (idx < bucket.length && balanced.length < maxArticles) {
          balanced.push(bucket[idx]);
          pushed = true;
        }
      }
      if (!pushed) break;
    }

    balanced.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
    const topLive = balanced;

    if (topLive.length > 0 && maxArticles <= 8) {
      NEWS_CACHE.set(cacheKey, {
        timestamp: now,
        articles: topLive
      });
    }

    return topLive;
  } catch (error) {
    console.error(`Live news fetch failed for ${ticker}:`, error);
    return [];
  }
}
