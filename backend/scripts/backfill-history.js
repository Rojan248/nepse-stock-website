/**
 * Historical Data Backfill Script
 *
 * Fetches 1 year of daily OHLCV data for all NEPSE stocks and stores in MarketHistory.
 * Uses MeroLagani as primary source, ShareSansar chart API as fallback.
 *
 * Data thresholds:
 *   - 5 days: liquidity signals
 *   - 14 days: RSI14
 *   - 20 days: MA20, monthly change
 *   - 50 days: MA50
 *   - 235 days: 52-week high/low
 *
 * Usage:
 *   node scripts/backfill-history.js              # skip symbols with current history
 *   node scripts/backfill-history.js --force      # re-fetch all symbols
 *   node scripts/backfill-history.js --symbol NABIL  # single symbol
 *   node scripts/backfill-history.js --min-days 235  # target depth
 *   node scripts/backfill-history.js --stale-days 5  # refresh symbols older than N days
 */

const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const { sleep, log, warn, error, parseRetryAfterMs } = require('./scriptUtils');
const {
    fetchOfficialCompanyList,
    buildOrdinaryShareMap
} = require('../src/services/nepseCompanyDirectory');
const { normalizeSymbol } = require('../src/services/dataEnricher');

const prisma = new PrismaClient();

const ARGS = process.argv.slice(2);
const FORCE = ARGS.includes('--force');
const SINGLE_SYMBOL = ARGS.includes('--symbol') ? ARGS[ARGS.indexOf('--symbol') + 1] : null;
const MIN_DAYS_IDX = ARGS.indexOf('--min-days');
const TARGET_DAYS = MIN_DAYS_IDX !== -1 ? parseInt(ARGS[MIN_DAYS_IDX + 1]) : 235;
const STALE_DAYS_IDX = ARGS.indexOf('--stale-days');
const STALE_DAYS = STALE_DAYS_IDX !== -1 ? parseInt(ARGS[STALE_DAYS_IDX + 1]) : 5;

// Rate limiting
const STOCK_CONCURRENCY = 5;       // symbols fetched in parallel
const CHUNK_DELAY_MS = 300;        // pause between concurrency chunks
const DELAY_ON_ERROR = 5000;       // ms on rate-limit or error
const MAX_RATE_LIMIT_WAIT_MS = 15000; // cap for Retry-After waits
const MAX_RETRIES = 2;
const SHARE_SANSAR_PAGE_SIZE = 50;

function parseNumber(value) {
    if (value == null || value === '') return null;
    const parsed = Number(String(value).replace(/,/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
}

// The server writes MarketHistory dates as local (Nepal) midnight instants;
// normalizing source dates the same way keeps one row per business day.
function localDayStart(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function parseBusinessDate(value) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return localDayStart(value);
    }

    if (/^\d{4}-\d{2}-\d{2}$/.test(value || '')) {
        return new Date(`${value}T00:00:00`);
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return localDayStart(date);
}

function dayKey(date) {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

function validateOhlcv(row) {
    const parsed = parseOhlcvRow(row);
    const invalidReason = getOhlcvInvalidReason(parsed);

    if (invalidReason) {
        return { ok: false, reason: invalidReason };
    }

    return { ok: true, row: parsed };
}

function parseOhlcvRow(row) {
    return {
        date: parseBusinessDate(row.date),
        open: parseNumber(row.open),
        high: parseNumber(row.high),
        low: parseNumber(row.low),
        close: parseNumber(row.close),
        volume: parseNumber(row.volume),
        turnover: parseNumber(row.turnover)
    };
}

function getOhlcvInvalidReason(row) {
    if (!row.date) return 'invalid date';
    if (!row.close || row.close <= 0) return 'invalid close';
    if (row.volume != null && row.volume < 0) return 'negative volume';
    if (row.turnover != null && row.turnover < 0) return 'negative turnover';
    return getPriceRangeInvalidReason(row);
}

function getPriceRangeInvalidReason({ open, high, low, close }) {
    const ceiling = Math.max(...[open, close, low].filter(v => v != null));
    const floor = Math.min(...[open, close, high].filter(v => v != null));
    if (high != null && high < ceiling) return 'high below traded price';
    if (low != null && low > floor) return 'low above traded price';
    return null;
}

const hasMeroLaganiSeriesFormat = (data) => (
    data?.priceData && Array.isArray(data.priceData)
);

const hasMeroLaganiFlatFormat = (data) => (
    Array.isArray(data) && data.length > 0 && Array.isArray(data[0])
);

function toVolumeMap(volumeData = []) {
    return Object.fromEntries(volumeData.map(([ts, volume]) => [ts, volume]));
}

function toMeroLaganiSeriesRow(volumeMap) {
    return ([ts, open, high, low, close]) => ({
        date: new Date(ts),
        open: parseFloat(open) || null,
        high: parseFloat(high) || null,
        low: parseFloat(low) || null,
        close: parseFloat(close) || null,
        volume: parseFloat(volumeMap[ts]) || null
    });
}

const toMeroLaganiFlatRow = (entry) => ({
    date: new Date(entry[0]),
    open: parseFloat(entry[1]) || null,
    high: parseFloat(entry[2]) || null,
    low: parseFloat(entry[3]) || null,
    close: parseFloat(entry[4]) || null,
    volume: entry[5] !== undefined ? parseFloat(entry[5]) : null
});

const isValidSourceRow = (row) => (
    row.close && row.close > 0 && row.date instanceof Date && !Number.isNaN(row.date.getTime())
);

function mapMeroLaganiRows(data, symbol) {
    if (hasMeroLaganiSeriesFormat(data)) {
        return data.priceData.map(toMeroLaganiSeriesRow(toVolumeMap(data.volumeData)));
    }

    if (hasMeroLaganiFlatFormat(data)) {
        return data.map(toMeroLaganiFlatRow);
    }

    if (data && typeof data === 'object') {
        const keys = Object.keys(data);
        log(`MeroLagani ${symbol}: unknown format, keys: ${keys.slice(0, 5).join(', ')}`);
    }

    return [];
}

/**
 * Fetch historical OHLCV data from MeroLagani.
 */
async function fetchFromMeroLagani(symbol) {
    const url = `https://merolagani.com/handlers/TechnicalChartHandler.ashx?type=stock_history&symbol=${symbol}`;

    const res = await axios.get(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': 'https://merolagani.com/',
            'Accept': '*/*'
        },
        timeout: 20000
    });

    const rows = mapMeroLaganiRows(res.data, symbol).filter(isValidSourceRow);
    return rows.length > 0 ? rows : null;
}

const getShareSansarCookie = (headers) => (
    (headers['set-cookie'] || []).map(value => value.split(';')[0]).join('; ')
);

function getDirectShareSansarContext(html) {
    const token = html.match(/<meta name="_token" content="([^"]+)"/)?.[1];
    const directCompany = html.match(/<div id="companyid"[^>]*>([^<]+)<\/div>/)?.[1]?.trim();

    return token && directCompany ? { token, company: directCompany } : null;
}

function findShareSansarCompanyId(html, symbol) {
    const companyPattern = /"id":(\d+),"symbol":"([^"]+)","companyname":/g;
    let match;
    while ((match = companyPattern.exec(html)) !== null) {
        if (match[2].replace(/\\\//g, '/') === symbol) {
            return match[1];
        }
    }
    return null;
}

function getEmbeddedShareSansarContext(html, symbol) {
    const token = html.match(/<meta name="_token" content="([^"]+)"/)?.[1];
    const company = findShareSansarCompanyId(html, symbol);

    if (!token || !company) return null;
    return { token, company };
}

function extractShareSansarContext(html, headers, pageUrl, symbol) {
    const context = getDirectShareSansarContext(html) || getEmbeddedShareSansarContext(html, symbol);
    if (!context) return null;

    return {
        ...context,
        cookie: getShareSansarCookie(headers),
        pageUrl
    };
}

// The _token/company context is stable for a run; cache per symbol so a
// ShareSansar API fallback does not re-fetch the company page repeatedly.
const shareSansarContextCache = new Map();

async function fetchShareSansarCompanyContext(symbol) {
    if (shareSansarContextCache.has(symbol)) {
        return shareSansarContextCache.get(symbol);
    }

    const primaryPageUrl = `https://www.sharesansar.com/company/${encodeURIComponent(symbol.toLowerCase())}`;
    const fallbackPageUrl = 'https://www.sharesansar.com/company/nabil';

    try {
        const res = await axios.get(primaryPageUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'text/html'
            },
            timeout: 20000
        });
        const context = extractShareSansarContext(res.data, res.headers, primaryPageUrl, symbol);
        if (context) {
            shareSansarContextCache.set(symbol, context);
            return context;
        }
    } catch (err) {
        if (!err.response || ![404, 403].includes(err.response.status)) throw err;
    }

    const res = await axios.get(fallbackPageUrl, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept': 'text/html'
        },
        timeout: 20000
    });

    const fallbackContext = extractShareSansarContext(res.data, res.headers, fallbackPageUrl, symbol);
    if (!fallbackContext) {
        throw new Error(`company context not found for ${symbol}`);
    }

    shareSansarContextCache.set(symbol, fallbackContext);
    return fallbackContext;
}

function buildShareSansarHistoryForm(company, start) {
    const form = new URLSearchParams();
    form.set('draw', '1');
    form.set('start', String(start));
    form.set('length', String(SHARE_SANSAR_PAGE_SIZE));
    form.set('company', company);

    [
        'published_date',
        'open',
        'high',
        'low',
        'close',
        'per_change',
        'traded_quantity',
        'traded_amount'
    ].forEach((name, index) => {
        form.set(`columns[${index}][data]`, name);
    });

    form.set('order[0][column]', '0');
    form.set('order[0][dir]', 'desc');
    return form;
}

/** POST one ShareSansar history page; retries 429 with Retry-After backoff */
async function postShareSansarHistoryPage(form, options) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            return await axios.post('https://www.sharesansar.com/company-price-history', form, options);
        } catch (e) {
            lastError = e;
            if (e.response?.status !== 429) throw e;
            const retryAfterMs = parseRetryAfterMs(e);
            const waitMs = Math.min(retryAfterMs !== null ? retryAfterMs : DELAY_ON_ERROR, MAX_RATE_LIMIT_WAIT_MS);
            warn(`ShareSansar 429 on history page; waiting ${waitMs}ms...`);
            await sleep(waitMs);
        }
    }
    throw lastError;
}

async function fetchFromShareSansarApi(symbol) {
    const { token, company, cookie, pageUrl } = await fetchShareSansarCompanyContext(symbol);
    const targetRows = Math.max(TARGET_DAYS + 75, 365);
    const allRows = [];

    for (let start = 0; start < targetRows; start += SHARE_SANSAR_PAGE_SIZE) {
        const response = await postShareSansarHistoryPage(
            buildShareSansarHistoryForm(company, start).toString(),
            {
                timeout: 20000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                    'Accept': 'application/json, text/javascript, */*; q=0.01',
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    'X-CSRF-Token': token,
                    'X-Requested-With': 'XMLHttpRequest',
                    'Referer': pageUrl,
                    ...(cookie ? { Cookie: cookie } : {})
                }
            }
        );

        const rows = response.data?.data;
        if (!Array.isArray(rows) || rows.length === 0) break;
        allRows.push(...rows);
        if (rows.length < SHARE_SANSAR_PAGE_SIZE) break;
    }

    const mapped = allRows.map(row => ({
        date: row.published_date,
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        volume: row.traded_quantity,
        turnover: row.traded_amount
    }));

    return mapped.length > 0 ? mapped : null;
}

/**
 * Fetch from ShareSansar stock page - scrapes the price history table
 */
async function fetchFromShareSansarPage(symbol) {
    // ShareSansar company page - has historical data in a tab
    const url = `https://www.sharesansar.com/company/${symbol.toLowerCase()}`;

    const res = await axios.get(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept': 'text/html'
        },
        timeout: 20000
    });

    const html = res.data;

    // ShareSansar has a price history section. Parse table rows.
    // Look for patterns like: <td>2024-01-15</td><td>500.00</td>...
    const rows = [];

    // Match date and price data from typical ShareSansar table structure
    // Format varies but typically: date, open, high, low, close, volume
    const rowRegex = /<tr[^>]*>\s*<td[^>]*>([\d]{4}-[\d]{2}-[\d]{2})<\/td>\s*<td[^>]*>([\d,.]+)<\/td>\s*<td[^>]*>([\d,.]+)<\/td>\s*<td[^>]*>([\d,.]+)<\/td>\s*<td[^>]*>([\d,.]+)<\/td>\s*<td[^>]*>([\d,.]+)<\/td>/g;

    let match;
    while ((match = rowRegex.exec(html)) !== null) {
        const [, date, open, high, low, close, volume] = match;
        const parseNum = (s) => parseFloat(s.replace(/,/g, '')) || null;
        rows.push({
            date: new Date(date),
            open: parseNum(open),
            high: parseNum(high),
            low: parseNum(low),
            close: parseNum(close),
            volume: parseNum(volume)
        });
    }

    return rows.length > 0 ? rows : null;
}

function readFirstDefined(item, keys) {
    for (const key of keys) {
        if (item[key] !== undefined && item[key] !== null) return item[key];
    }
    return undefined;
}

const readAlphaNumber = (item, keys) => (
    parseFloat(readFirstDefined(item, keys)) || null
);

function toNepseAlphaRow(item) {
    return {
        date: new Date(readFirstDefined(item, ['businessDate', 'date', 'd'])),
        open: readAlphaNumber(item, ['openPrice', 'open', 'o']),
        high: readAlphaNumber(item, ['highPrice', 'high', 'h']),
        low: readAlphaNumber(item, ['lowPrice', 'low', 'l']),
        close: readAlphaNumber(item, ['closePrice', 'close', 'c', 'ltp']),
        volume: readAlphaNumber(item, ['totalTradeQuantity', 'volume', 'v'])
    };
}

/**
 * Fetch from NEPSE Alpha (sometimes public without auth)
 */
async function fetchFromNepseAlpha(symbol) {
    // NepseAlpha might expose chart data
    const endDate = new Date();
    const startDate = new Date(endDate);
    startDate.setFullYear(startDate.getFullYear() - 1);

    const fmt = (d) => d.toISOString().split('T')[0];

    const url = `https://nepsealpha.com/nepse-data/${symbol}/history?from=${fmt(startDate)}&to=${fmt(endDate)}`;

    const res = await axios.get(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0',
            'Accept': 'application/json'
        },
        timeout: 15000
    });

    const data = res.data;
    if (!data || !Array.isArray(data)) return null;

    const rows = data.map(toNepseAlphaRow).filter(isValidSourceRow);

    return rows.length > 0 ? rows : null;
}

/**
 * Fetch historical data for a symbol, trying multiple sources
 */
async function fetchHistoricalData(symbol) {
    const sources = [
        { name: 'ShareSansar API', fn: () => fetchFromShareSansarApi(symbol) },
        { name: 'MeroLagani', fn: () => fetchFromMeroLagani(symbol) },
        { name: 'NepseAlpha', fn: () => fetchFromNepseAlpha(symbol) },
        { name: 'ShareSansar', fn: () => fetchFromShareSansarPage(symbol) }
    ];

    for (const src of sources) {
        try {
            const result = await fetchFromHistoricalSource(symbol, src);
            if (result) return result;
        } catch (e) {
            await handleHistoricalSourceError(symbol, src.name, e);
        }
    }

    return null;
}

async function fetchFromHistoricalSource(symbol, source) {
    const data = await source.fn();
    if (!data || data.length === 0) return null;

    log(`  ${symbol}: Got ${data.length} rows from ${source.name}`);
    return { data, source: source.name };
}

async function handleHistoricalSourceError(symbol, sourceName, errorValue) {
    if (errorValue.response?.status === 429) {
        const retryAfterMs = parseRetryAfterMs(errorValue);
        const waitMs = Math.min(retryAfterMs !== null ? retryAfterMs : DELAY_ON_ERROR, MAX_RATE_LIMIT_WAIT_MS);
        warn(`  ${symbol}: Rate limited on ${sourceName}, waiting ${waitMs}ms...`);
        await sleep(waitMs);
        return;
    }

    if ([404, 403].includes(errorValue.response?.status)) {
        return;
    }

    warn(`  ${symbol}: ${sourceName} failed: ${errorValue.message}`);
}

async function updateStockFromLatestHistory(symbol, enrichedRows) {
    if (enrichedRows.length === 0) return false;

    const latest = enrichedRows[enrichedRows.length - 1];
    const previous = enrichedRows[enrichedRows.length - 2];

    await prisma.stock.update({
        where: { symbol },
        data: {
            lastTradedPrice: latest.closePrice,
            previousClose: previous?.closePrice ?? latest.closePrice,
            openPrice: latest.openPrice,
            highPrice: latest.highPrice,
            lowPrice: latest.lowPrice,
            volume: latest.volume,
            turnover: latest.turnover,
            change: latest.change,
            percentageChange: latest.percentageChange
        }
    });

    return true;
}

function normalizeValidRows(rows) {
    const normalizedByDay = new Map();
    let invalid = 0;

    for (const row of rows) {
        const result = validateOhlcv(row);
        if (!result.ok) {
            invalid++;
            continue;
        }

        normalizedByDay.set(dayKey(result.row.date), result.row);
    }

    return {
        invalid,
        sorted: Array.from(normalizedByDay.values()).sort((a, b) => a.date - b.date)
    };
}

function getHistoryChange(row, previous) {
    if (!previous?.close || !row.close) {
        return { change: null, percentageChange: null };
    }

    const change = row.close - previous.close;
    return {
        change,
        percentageChange: (change / previous.close) * 100
    };
}

function toMarketHistoryRow(symbol, row, previous) {
    return {
        symbol,
        date: row.date,
        openPrice: row.open,
        closePrice: row.close,
        highPrice: row.high || null,
        lowPrice: row.low || null,
        volume: row.volume || null,
        turnover: row.turnover || null,
        ...getHistoryChange(row, previous)
    };
}

function enrichHistoryRows(symbol, sortedRows) {
    return sortedRows.map((row, index) => (
        toMarketHistoryRow(symbol, row, sortedRows[index - 1])
    ));
}

async function storeHistoryBatch(symbol, rows, existingLatest) {
    const { invalid, sorted } = normalizeValidRows(rows);
    const enriched = enrichHistoryRows(symbol, sorted);
    if (enriched.length === 0) {
        return { stored: 0, invalid, currentUpdated: false };
    }

    // Replace the fetched day range in two statements instead of one
    // findFirst+write per row; rows outside the range (e.g. today's server
    // snapshot) are preserved.
    await prisma.$transaction([
        prisma.marketHistory.deleteMany({
            where: { symbol, date: { gte: enriched[0].date, lte: enriched[enriched.length - 1].date } }
        }),
        prisma.marketHistory.createMany({ data: enriched })
    ]);

    // Only overwrite the stock snapshot when the backfilled history is at
    // least as fresh as what the stock table already knows about.
    const currentUpdated = (!existingLatest || enriched[enriched.length - 1].date >= existingLatest)
        ? await updateStockFromLatestHistory(symbol, enriched)
        : false;

    return { stored: enriched.length, invalid, currentUpdated };
}

function logBackfillConfig() {
    log(`=== Historical Data Backfill ===`);
    log(`Target: ${TARGET_DAYS} trading days (approx 1 year = 235)`);
    log(`Concurrency: ${STOCK_CONCURRENCY} symbols in parallel`);
    log(`Force: ${FORCE}`);
    if (SINGLE_SYMBOL) log(`Focusing on: ${SINGLE_SYMBOL}`);
}

async function loadOrdinaryShareMap() {
    log('Fetching official ordinary-share directory...');
    const ordinaryShareMap = buildOrdinaryShareMap(await fetchOfficialCompanyList());
    if (ordinaryShareMap.size === 0) {
        throw new Error('Could not load ordinary-share list from NEPSE company directory');
    }
    return ordinaryShareMap;
}

async function loadDbStocks() {
    return prisma.stock.findMany({
        select: { symbol: true },
        ...(SINGLE_SYMBOL ? { where: { symbol: normalizeSymbol(SINGLE_SYMBOL) } } : {})
    });
}

function exitBackfill(message) {
    error(message);
    process.exit(1);
}

function validateSelectedStocks(dbStocks, stocks) {
    if (dbStocks.length === 0) {
        exitBackfill('No stocks found in database. Run the server first to populate stocks.');
    }
    if (stocks.length === 0 && SINGLE_SYMBOL) {
        exitBackfill(`${SINGLE_SYMBOL} is not an active ordinary share in NEPSE's company directory.`);
    }
}

function logExcludedSecurities(dbStocks, stocks) {
    const excluded = dbStocks.length - stocks.length;
    if (excluded > 0) {
        log(`Excluded ${excluded} non-ordinary securities from this backfill.`);
    }
}

async function loadTargetStocks() {
    const ordinaryShareMap = await loadOrdinaryShareMap();
    const dbStocks = await loadDbStocks();
    const stocks = dbStocks.filter(stock => ordinaryShareMap.has(normalizeSymbol(stock.symbol)));

    validateSelectedStocks(dbStocks, stocks);
    logExcludedSecurities(dbStocks, stocks);
    log(`Found ${stocks.length} stocks to process`);
    return stocks;
}

const createBackfillStats = () => ({
    processed: 0,
    fetched: 0,
    skipped: 0,
    failed: 0,
    totalStored: 0
});

async function loadHistoryStates(symbols) {
    const states = await prisma.marketHistory.groupBy({
        by: ['symbol'],
        where: { symbol: { in: symbols } },
        _count: { _all: true },
        _max: { date: true }
    });

    const historyStates = new Map();
    for (const state of states) {
        historyStates.set(state.symbol, { count: state._count._all, latest: state._max.date });
    }
    return historyStates;
}

function getStaleCutoff() {
    const staleCutoff = new Date();
    staleCutoff.setUTCDate(staleCutoff.getUTCDate() - STALE_DAYS);
    return staleCutoff;
}

const hasTargetHistoryDepth = (count) => count >= TARGET_DAYS;

const hasFreshLatestHistory = (latest) => Boolean(
    latest?.date && latest.date >= getStaleCutoff()
);

const getLatestHistoryDay = (latest) => (
    latest ? dayKey(latest) : 'unknown'
);

const createHistoryPlan = (skip, message) => ({ skip, message });

function getHistoryPlan({ count, latest }) {
    const latestDay = getLatestHistoryDay(latest);

    if (hasTargetHistoryDepth(count) && hasFreshLatestHistory(latest)) {
        return createHistoryPlan(true, `already has ${count} rows through ${latestDay}, skipping`);
    }

    if (hasTargetHistoryDepth(count)) {
        return createHistoryPlan(false, `has ${count} rows but latest is ${latestDay}, refreshing...`);
    }

    if (count > 0) {
        return createHistoryPlan(false, `has ${count}/${TARGET_DAYS} rows, fetching more...`);
    }

    return createHistoryPlan(false, 'no history, fetching...');
}

function logStockPlan(index, total, symbol, message) {
    log(`[${index + 1}/${total}] ${symbol}: ${message}`);
}

function shouldSkipHistoryFetch(symbol, index, context) {
    if (FORCE) {
        logStockPlan(index, context.total, symbol, 'force mode, fetching...');
        return false;
    }

    const state = context.historyStates.get(symbol) || { count: 0, latest: null };
    const plan = getHistoryPlan(state);
    logStockPlan(index, context.total, symbol, plan.message);
    return plan.skip;
}

async function fetchWithRetries(symbol) {
    let result = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        if (attempt > 0) {
            warn(`  ${symbol}: retry ${attempt}/${MAX_RETRIES}`);
            await sleep(DELAY_ON_ERROR);
        }

        result = await fetchHistoricalData(symbol);
        if (result) return result;
    }

    return result;
}

async function recordFetchedHistory(symbol, result, context) {
    const stored = await storeHistoryBatch(symbol, result.data, context.historyStates.get(symbol)?.latest);
    context.stats.fetched++;
    context.stats.totalStored += stored.stored;
    log(`  ${symbol}: stored ${stored.stored} rows for fetched range, invalid ${stored.invalid}, current=${stored.currentUpdated ? 'updated' : 'unchanged'}`);
}

function recordFailedHistory(symbol, stats, failed) {
    error(`  ${symbol}: all sources failed`);
    stats.failed++;
    failed.push(symbol);
}

async function processBackfillStock(stock, index, context) {
    const { symbol } = stock;
    context.stats.processed++;

    if (shouldSkipHistoryFetch(symbol, index, context)) {
        context.stats.skipped++;
        return;
    }

    const result = await fetchWithRetries(symbol);
    if (result) {
        await recordFetchedHistory(symbol, result, context);
        return;
    }

    recordFailedHistory(symbol, context.stats, context.failed);
}

function logBackfillSummary(stats, failed) {
    log('\n=== Backfill Complete ===');
    log(`Processed: ${stats.processed}`);
    log(`Fetched:   ${stats.fetched}`);
    log(`Skipped:   ${stats.skipped} (already had sufficient data)`);
    log(`Failed:    ${stats.failed}`);
    log(`Rows stored: ${stats.totalStored}`);
    if (failed.length > 0) {
        log(`\nFailed symbols: ${failed.join(', ')}`);
    }
}

async function main() {
    logBackfillConfig();
    const stocks = await loadTargetStocks();
    const context = {
        stats: createBackfillStats(),
        failed: [],
        total: stocks.length,
        historyStates: await loadHistoryStates(stocks.map(stock => stock.symbol))
    };

    for (let i = 0; i < stocks.length; i += STOCK_CONCURRENCY) {
        const chunk = stocks.slice(i, i + STOCK_CONCURRENCY);
        await Promise.all(chunk.map((stock, offset) => processBackfillStock(stock, i + offset, context)));
        if (i + STOCK_CONCURRENCY < stocks.length) await sleep(CHUNK_DELAY_MS);
    }

    logBackfillSummary(context.stats, context.failed);

    await prisma.$disconnect();
}

main().catch(async (e) => {
    error(e.message);
    await prisma.$disconnect();
    process.exit(1);
});
