/**
 * Fetch Missing Securities Logic & OHLC Enrichment
 * Extracted from libraryFetcher.js to reduce file complexity.
 * Also provides OHLC enrichment for traded stocks whose bulk endpoint
 * lacks openPrice/highPrice/lowPrice fields.
 */
const logger = require('../utils/logger');
const { CONCURRENCY_LIMIT, TIMEOUT } = require('./libraryConfig');
const nepseRateLimiter = require('./nepseRateLimiter');

const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const isAuthError = (error) =>
    error?.response?.status === 401 || /status code 401|unauthorized/i.test(error?.message || '');

const isRateLimitError = (error) =>
    error?.response?.status === 429 || /status code 429|too many requests/i.test(error?.message || '');

const TRANSIENT_ERROR_CODES = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND', 'ERR_SOCKET_CLOSED'
]);

const isTransientError = (error) => {
    const status = error?.response?.status;
    if (status >= 500 && status < 600) return true;
    return TRANSIENT_ERROR_CODES.has(error?.code) || /socket hang up|timeout/i.test(error?.message || '');
};

const getRetryAfterMs = (error, fallbackMs) => {
    const retryAfter = error?.response?.headers?.['retry-after'];
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(seconds * 1000, 5000);
    }
    return fallbackMs;
};

/**
 * Adaptive bounded worker-pull pool with AIMD 429 backoff and 401 fail-fast.
 * @param {Array} items
 * @param {Function} workerFn
 * @param {Object} options
 */
async function runAdaptivePool(items, workerFn, options = {}) {
    if (!items || items.length === 0) {
        return { results: [], rateLimitedCount: 0, finalConcurrency: options.initialConcurrency || CONCURRENCY_LIMIT };
    }

    const maxConcurrency = Math.max(1, options.initialConcurrency || CONCURRENCY_LIMIT);
    const minConcurrency = Math.max(1, Math.min(options.minConcurrency || 2, maxConcurrency));
    const maxRetries = options.maxRetries ?? 2;
    const baseBackoffMs = options.baseBackoffMs ?? 300;
    const sleepFn = options.sleepFn || defaultSleep;
    const onError = options.onError;

    let currentConcurrency = maxConcurrency;
    let nextIndex = 0;
    let successStreak = 0;
    let cooldownUntil = 0;
    let rateLimitedCount = 0;
    let authError = null;
    const results = new Array(items.length).fill(null);

    const runWithRetry = async (item, itemIndex) => {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (authError) return;

            const waitMs = cooldownUntil - Date.now();
            if (waitMs > 0) await sleepFn(waitMs);
            if (authError) return;

            try {
                const value = await workerFn(item);
                results[itemIndex] = value;
                successStreak++;
                if (currentConcurrency < maxConcurrency && successStreak >= currentConcurrency * 2) {
                    currentConcurrency = Math.min(maxConcurrency, currentConcurrency + 1);
                    successStreak = 0;
                }
                return;
            } catch (error) {
                if (isAuthError(error)) {
                    authError = error;
                    return;
                }

                if (isRateLimitError(error)) {
                    rateLimitedCount++;
                    successStreak = 0;
                    currentConcurrency = Math.max(minConcurrency, Math.floor(currentConcurrency / 2));
                    const backoffMs = getRetryAfterMs(error, baseBackoffMs * (2 ** attempt));
                    cooldownUntil = Math.max(cooldownUntil, Date.now() + backoffMs);
                    if (attempt < maxRetries) continue;
                } else if (isTransientError(error) && attempt < maxRetries) {
                    successStreak = 0;
                    currentConcurrency = Math.max(minConcurrency, Math.floor(currentConcurrency / 2));
                    const backoffMs = Math.min(1000, 200 * (2 ** attempt));
                    cooldownUntil = Math.max(cooldownUntil, Date.now() + backoffMs);
                    await sleepFn(backoffMs);
                    continue;
                }

                if (onError) onError(item, error);
                return;
            }
        }
    };

    const worker = async () => {
        while (!authError && nextIndex < items.length) {
            const itemIndex = nextIndex++;
            await runWithRetry(items[itemIndex], itemIndex);
        }
    };

    // Start up to maxConcurrency workers, but each worker checks currentConcurrency
    // before pulling the next item when backed off.
    let activeWorkers = 0;
    await new Promise((resolve) => {
        let settled = false;
        const maybeResolve = () => {
            if (!settled && activeWorkers === 0) {
                settled = true;
                resolve();
            }
        };

        const pump = () => {
            while (!authError && nextIndex < items.length && activeWorkers < currentConcurrency) {
                const itemIndex = nextIndex++;
                activeWorkers++;
                runWithRetry(items[itemIndex], itemIndex).finally(() => {
                    activeWorkers--;
                    if (authError || nextIndex >= items.length) {
                        maybeResolve();
                    } else {
                        pump();
                    }
                });
            }
            if ((authError || nextIndex >= items.length) && activeWorkers === 0) {
                maybeResolve();
            }
        };

        // Unused reference guard: keep worker helper clean by using pump directly
        void worker;
        pump();
    });

    if (authError) throw authError;

    return { results, rateLimitedCount, finalConcurrency: currentConcurrency };
}

const fetchSecurityById = async (deps, id, headers, timeout) => {
    const requestOptions = {
        headers,
        httpsAgent: deps.nepseHttpsAgent,
        maxRedirects: deps.maxRedirects ?? 0
    };
    if (timeout) requestOptions.timeout = timeout;
    const release = await nepseRateLimiter.schedule();
    try {
        return await deps.nepseAxios.get(`${deps.BASE_URL}/api/nots/security/${id}`, requestOptions);
    } catch (error) {
        if (isRateLimitError(error)) nepseRateLimiter.noteRateLimitError(error);
        throw error;
    } finally {
        release();
    }
};

/** Resolve first truthy numeric field from an object, defaulting to fallback */
const mcsField = (mcs, fields, fallback = 0) => {
    for (const f of fields) { if (mcs[f]) return mcs[f]; }
    return fallback;
};

/** Map raw security detail API response to trade-stat compatible shape */
function mapSecurityDetail(data) {
    const mcs = data.securityMcsData;
    const info = data.securityData;
    return {
        symbol: info.symbol,
        securityName: info.securityName,
        lastTradedPrice: mcsField(mcs, ['lastTradedPrice', 'closePrice']),
        previousClose: mcs.previousClose || 0,
        openPrice: mcs.openPrice || 0,
        highPrice: mcs.highPrice || 0,
        lowPrice: mcs.lowPrice || 0,
        totalTradeQuantity: mcsField(mcs, ['totalTradeQuantity', 'totalTradedQuantity']),
        totalTradeValue: mcsField(mcs, ['totalTradedValue', 'totalTradeValue', 'turnover']),
        totalTrades: mcsField(mcs, ['totalTrades', 'noOfTransactions']),
        percentageChange: 0,
        fiftyTwoWeekHigh: mcsField(mcs, ['fiftyTwoWeekHigh', 'high52']),
        fiftyTwoWeekLow: mcs.fiftyTwoWeekLow || 0,
        lastUpdatedDateTime: mcs.lastUpdatedDateTime
    };
}

/**
 * Adaptive pooled fetcher - fetch security detail for a list of items by ID
 * @param {Array} items - Array of { securityId, symbol } objects
 * @param {Object} deps - { nepseAxios, BASE_URL, nepseHttpsAgent, createHeaders }
 * @param {Object} headers - Pre-built request headers
 * @returns {Promise<Map<string, Object>>} Map of symbol → securityMcsData
 */
const fetchSecurityDetails = async (items, deps, headers) => {
    const resultMap = new Map();
    const { results, rateLimitedCount } = await runAdaptivePool(
        items,
        (item) => fetchSecurityMcs(item, deps, headers),
        {
            ...deps.poolOptions,
            onError: (item, error) => {
                const id = item.securityId || item.id;
                logger.debug(`Failed to fetch detail for ${item.symbol} (${id}): ${error.message}`);
            }
        }
    );

    if (rateLimitedCount > 0) {
        logger.warn(`OHLC Enrichment: encountered ${rateLimitedCount} HTTP 429 response(s) and backed off`);
    }

    for (const detail of results) {
        if (detail) resultMap.set(detail.symbol, detail.mcs);
    }

    return resultMap;
};

const fetchSecurityMcs = async (item, deps, headers) => {
    const id = item.securityId || item.id;
    const symbol = item.symbol;
    const res = await fetchSecurityById(deps, id, headers, TIMEOUT);
    const mcs = res.data?.securityMcsData;
    return mcs ? { symbol, mcs } : null;
};

/**
 * Fetch detailed data for a list of companies using security/{id}
 * Uses adaptive bounded concurrency pool
 */
const fetchMissingSecurities = async (companies, token, deps) => {
    const headers = deps.createHeaders(token);
    const { results, rateLimitedCount } = await runAdaptivePool(
        companies,
        (company) => fetchMissingSecurity(company, deps, headers),
        {
            ...deps.poolOptions,
            onError: (company, error) => {
                logger.warn(`Failed to fetch details for ${company.symbol} (${company.id}): ${error.message}`);
            }
        }
    );

    if (rateLimitedCount > 0) {
        logger.warn(`Missing Securities: encountered ${rateLimitedCount} HTTP 429 response(s) and backed off`);
    }

    return results.filter(Boolean);
};

const fetchMissingSecurity = async (company, deps, headers) => {
    const res = await fetchSecurityById(deps, company.id, headers, TIMEOUT);
    const data = res.data;
    return data?.securityMcsData ? mapSecurityDetail(data) : null;
};

const OHLC_MERGE_FIELDS = [
    ['openPrice', 'openPrice', 'openPrice'],
    ['highPrice', 'highPrice', 'highPrice'],
    ['lowPrice', 'lowPrice', 'lowPrice'],
    ['totalTradeQuantity', 'totalTradeQuantity', 'totalTradeQuantity'],
    ['totalTradedQuantity', 'totalTradeQuantity', 'totalTradedQuantity'],
    ['totalTrades', 'totalTrades', 'totalTrades'],
    ['totalTradedValue', 'totalTradedValue', 'totalTradedValue'],
    ['fiftyTwoWeekHigh', 'fiftyTwoWeekHigh', null],
    ['fiftyTwoWeekLow', 'fiftyTwoWeekLow', null],
];

const resolveMergedValue = (sec, mcs, mcsField, secField) => {
    const secValue = secField ? sec[secField] : null;
    return mcs[mcsField] || secValue || 0;
};

function mergeOHLCData(sec, mcs) {
    const merged = { ...sec };
    for (const [targetField, mcsField, secField] of OHLC_MERGE_FIELDS) {
        merged[targetField] = resolveMergedValue(sec, mcs, mcsField, secField);
    }
    return merged;
}

/**
 * Enrich traded securities with OHLC data from per-security endpoint.
 * The bulk securityDailyTradeStat endpoint lacks openPrice/highPrice/lowPrice,
 * so we fetch them from /api/nots/security/{id} for each traded stock.
 *
 * @param {Array} securities - Array of raw security objects from trade stat (must have securityId)
 * @param {string} token - NEPSE API auth token
 * @param {Object} deps - { nepseAxios, BASE_URL, nepseHttpsAgent, createHeaders }
 * @returns {Array} Securities with OHLC fields populated
 */
const enrichWithOHLC = async (securities, token, deps) => {
    if (!securities || securities.length === 0) return securities;

    const headers = deps.createHeaders(token);
    const startTime = Date.now();

    logger.info(`OHLC Enrichment: Fetching detail for ${securities.length} traded stocks...`);

    const detailMap = await fetchSecurityDetails(securities, deps, headers);

    let enriched = 0;
    const result = securities.map(sec => {
        const mcs = detailMap.get(sec.symbol);
        if (!mcs) return sec;

        enriched++;
        return mergeOHLCData(sec, mcs);
    });

    const duration = Date.now() - startTime;
    logger.info(`OHLC Enrichment: Enriched ${enriched}/${securities.length} stocks in ${duration}ms`);

    return result;
};

module.exports = {
    fetchMissingSecurities,
    enrichWithOHLC,
    mergeOHLCData,
    runAdaptivePool
};
