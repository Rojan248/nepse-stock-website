const https = require('https');
const logger = require('../utils/logger');
const { stockInfoMap: staticStockMap } = require('../../data/nepseStocks');
const {
    ALL_SECTORS,
    TIMEOUT,
    OHLC_ENRICH_INTERVAL,
    KEEP_ALIVE_MAX_SOCKETS,
    COMPANY_LIST_TTL_MS
} = require('./libraryConfig');
const { transformSecurity: transformSecurityLib } = require('./libraryTransformers');
const { fetchMissingSecurities, enrichWithOHLC } = require('./missingSecuritiesFetcher');
const { fetchMarketSummary } = require('./marketSummaryFetcher');
const nepseRateLimiter = require('./nepseRateLimiter');

/**
 * Library-based NEPSE Data Fetcher
 * Uses nepse-api-helper package for real-time NEPSE data
 * 
 * This package handles:
 * - NEPSE's complex token/authentication logic
 * - Automatic caching and retry
 * - WASM fallback for token generation
 */

let nepseClient = null;
let nepseAxios = null;
let createHeaders = null;
let BASE_URL = null;
let nepseExports = null;
let isInitialized = false;
let initializationPromise = null;
let cachedToken = null;
let cachedTokenExpiry = 0;
let tokenRefreshPromise = null;
let cachedCompanyList = null;
let cachedCompanyListAt = 0;
let companyListPromise = null;
let lastMissingEnrichmentAt = 0;
let cachedMissingSecurities = [];
const ohlcCacheBySymbol = new Map();
const NEPSE_MAX_REDIRECTS = 0;
const FALLBACK_TOKEN_TTL_MS = 4 * 60 * 1000;

// Custom HTTPS agent for NEPSE requests only
const nepseHttpsAgent = new https.Agent({
    keepAlive: true,
    timeout: TIMEOUT,
    maxSockets: KEEP_ALIVE_MAX_SOCKETS
});

/** Shift elements right from startIdx and place item at its sorted position */
function shiftAndInsert(arr, item, startIdx, compareFn) {
    let i = startIdx;
    while (i >= 0 && compareFn(item, arr[i]) < 0) {
        arr[i + 1] = arr[i];
        i--;
    }
    arr[i + 1] = item;
}

/**
 * Safely insert an item into a sorted array of top K elements
 * @param {Array} arr - The sorted array to insert into
 * @param {Object} item - The item to insert
 * @param {number} k - Maximum number of elements to keep
 * @param {Function} compareFn - Comparison function (should return < 0 if item is better than arr[i])
 */
function insertSorted(arr, item, k, compareFn) {
    if (arr.length < k) {
        arr.push(item);
        shiftAndInsert(arr, item, arr.length - 2, compareFn);
    } else if (compareFn(item, arr[k - 1]) < 0) {
        shiftAndInsert(arr, item, k - 2, compareFn);
    }
}

/**
 * Attempt to initialize the NEPSE library with a given mode
 * @param {boolean} useWasm - Whether to use WASM mode
 * @param {string} modeLabel - Human-readable mode label for logging
 * @returns {Promise<boolean>} True if initialization succeeded
 */
const tryInitialize = async (useWasm, modeLabel) => {
    try {
        const nepseModule = await import('nepse-api-helper');
        nepseClient = nepseModule.nepseClient;
        nepseAxios = nepseModule.nepseAxios;
        createHeaders = nepseModule.createHeaders;
        BASE_URL = nepseModule.BASE_URL;

        const customLogger = {
            info: (msg, ...args) => logger.debug(`[NEPSE-API] ${msg}`, ...args),
            warn: (msg, ...args) => logger.warn(`[NEPSE-API] ${msg}`, ...args),
            error: (msg, ...args) => logger.error(`[NEPSE-API] ${msg}`, ...args)
        };

        await nepseClient.initialize({ useWasm, logger: customLogger });
        if (useWasm && typeof nepseModule.loadWasmModule === 'function') {
            nepseExports = await nepseModule.loadWasmModule().catch(() => nepseModule.getHardCodedNepseExports?.() || null);
        } else if (typeof nepseModule.getHardCodedNepseExports === 'function') {
            nepseExports = nepseModule.getHardCodedNepseExports();
        }
        isInitialized = true;
        logger.info(`✓ NEPSE API Helper library initialized successfully (${modeLabel})`);
        return true;
    } catch (error) {
        logger.warn(`Failed to initialize nepse-api-helper (${modeLabel}): ${error.message}`);
        return false;
    }
};

/** Initialization modes to try in priority order */
const INIT_MODES = [
    { useWasm: true, label: 'WASM mode' },
    { useWasm: false, label: 'TypeScript mode' },
];

const isAuthError = (error) =>
    error?.response?.status === 401 || /status code 401|unauthorized/i.test(error?.message || '');

const isRateLimitError = (error) =>
    error?.response?.status === 429 || /status code 429|too many requests/i.test(error?.message || '');

const resetLibrarySession = () => {
    isInitialized = false;
    initializationPromise = null;
    cachedToken = null;
    cachedTokenExpiry = 0;
};

/**
 * Single-flight token acquisition with forceRefresh support.
 * Bypasses nepse-api-helper's internal cached token on 401 by calling auth.getAccessToken directly.
 */
async function getAuthToken(forceRefresh = false, tokenDeps = {}) {
    const now = Date.now();
    if (!forceRefresh && cachedToken && now < cachedTokenExpiry) {
        return cachedToken;
    }

    if (forceRefresh) {
        cachedToken = null;
        cachedTokenExpiry = 0;
    }

    if (!tokenRefreshPromise) {
        tokenRefreshPromise = (async () => {
            if (forceRefresh) {
                const auth = tokenDeps.auth || require('nepse-api-helper/dist/auth');
                const exportsObj = tokenDeps.nepseExports || nepseExports;
                if (exportsObj && typeof auth?.getAccessToken === 'function') {
                    const [newState, freshToken] = await auth.getAccessToken({
                        nepseExports: exportsObj,
                        token: { value: null, expiry: 0 },
                        logger
                    });
                    cachedToken = freshToken;
                    cachedTokenExpiry = newState?.token?.expiry || (Date.now() + FALLBACK_TOKEN_TTL_MS);
                    return freshToken;
                }
            }

            const client = tokenDeps.nepseClient || nepseClient;
            const token = await client.getToken();
            cachedToken = token;
            cachedTokenExpiry = Date.now() + FALLBACK_TOKEN_TTL_MS;
            return token;
        })().finally(() => {
            tokenRefreshPromise = null;
        });
    }

    return tokenRefreshPromise;
}

/**
 * Initialize the NEPSE library, trying WASM first then TypeScript fallback
 */
const initializeLibrary = async () => {
    for (const { useWasm, label } of INIT_MODES) {
        const success = await tryInitialize(useWasm, label);
        if (success) return true;
    }
    logger.error('Library initialization failed completely');
    return false;
};

/** Ensure the NEPSE library is initialized, returning true if ready.
 *  Coalesces concurrent calls into a single initializeLibrary invocation. */
async function ensureInitialized() {
    if (isInitialized) return true;
    if (!initializationPromise) {
        initializationPromise = initializeLibrary().finally(() => {
            initializationPromise = null;
        });
    }
    const initialized = await initializationPromise;
    if (!initialized) logger.debug('Library not available, returning null');
    return initialized;
}

/** Ranking definitions: [resultKey, compareFn, filterFn?] */
const RANKING_DEFS = [
    ['topTurnover', (a, b) => b.turnover - a.turnover],
    ['topTrades', (a, b) => b.totalTrades - a.totalTrades],
    ['topVolume', (a, b) => b.volume - a.volume],
    ['topGainers', (a, b) => b.changePercent - a.changePercent, (s) => s.volume > 0],
    ['topLosers', (a, b) => a.changePercent - b.changePercent, (s) => s.volume > 0],
];

/** Compute top-K rankings across multiple dimensions in a single O(N*K) pass */
function computeRankings(securities, k = 50) {
    const lists = Object.fromEntries(RANKING_DEFS.map(([name]) => [name, []]));
    for (const s of securities) {
        for (const [name, compareFn, filterFn] of RANKING_DEFS) {
            if (!filterFn || filterFn(s)) {
                insertSorted(lists[name], s, k, compareFn);
            }
        }
    }
    return lists;
}

function shouldEnrichOHLC(symbolOrForce = false, force = false) {
    if (typeof symbolOrForce === 'string') {
        if (force) return true;
        const entry = ohlcCacheBySymbol.get(normalizeSymbol(symbolOrForce));
        return !entry || (Date.now() - entry.enrichedAt) >= OHLC_ENRICH_INTERVAL;
    }

    if (symbolOrForce) return true;
    if (ohlcCacheBySymbol.size === 0) return true;
    return getNextOhlcRefreshDelaySeconds() === 0;
}

const getCompanyList = async (token, forceRefresh = false) => {
    const now = Date.now();
    if (!forceRefresh && cachedCompanyList && (now - cachedCompanyListAt) < COMPANY_LIST_TTL_MS) {
        return cachedCompanyList;
    }

    if (!companyListPromise) {
        companyListPromise = fetchCompanyList(token)
            .then((list) => {
                if (Array.isArray(list) && list.length > 0) {
                    cachedCompanyList = list;
                    cachedCompanyListAt = Date.now();
                }
                return Array.isArray(list) ? list : [];
            })
            .finally(() => {
                companyListPromise = null;
            });
    }

    return companyListPromise;
};

/**
 * Fetch all stock data using the library
 * @returns {Object|null} Standardized data object or null on failure
 */
const fetchDataOnce = async ({ forceTokenRefresh = false } = {}) => {
    try {
        if (!await ensureInitialized()) return null;

        logger.info('Fetching data using NEPSE API Helper library...');

        const token = await getAuthToken(forceTokenRefresh);
        const companyListOrPromise = getCompanyList(token, forceTokenRefresh);

        const [securities, marketSummary] = await Promise.all([
            fetchSecuritiesWithPrices(token, companyListOrPromise),
            fetchMarketSummary(token, { nepseAxios, BASE_URL, nepseHttpsAgent, createHeaders })
        ]);

        if (!securities || securities.length === 0) {
            logger.warn('Library fetcher: No securities data received');
            return null;
        }

        const result = {
            stocks: securities,
            ipos: [],
            marketSummary,
            ...computeRankings(securities),
            source: 'nepse-api-helper',
            timestamp: new Date().toISOString()
        };

        logger.info(`✓ Library fetcher: Retrieved ${result.stocks.length} stocks from NEPSE`);
        return result;

    } catch (error) {
        logger.error(`Library fetcher error: ${error.message}`);
        resetLibrarySession();
        if (isAuthError(error)) throw error;
        return null;
    }
};

const fetchData = async () => {
    try {
        return await fetchDataOnce();
    } catch (error) {
        if (!isAuthError(error)) return null;

        logger.warn('Library fetcher auth expired; refreshing NEPSE session and retrying once...');
        resetLibrarySession();
        return await fetchDataOnce({ forceTokenRefresh: true });
    }
};

/**
 * Safely determines if a security is a Public Equity (Ordinary Share).
 * Uses Cascade Strategy: checks official API fields first, falls back to symbol patterns.
 * Filters out Promoters, Mutual Funds, and Debentures.
 * @param {Object} security - Transformed security object
 * @returns {boolean} True if equity security
 */
const { getOrdinaryShareSymbols, isKnownSymbol, normalizeSymbol } = require('../dataEnricher');

/**
 * Merge parallel trade stat responses into a single unique array
 */
const mergeSecurityResponses = (responses) => {
    const allSecuritiesMap = new Map();
    responses.forEach(response => {
        if (response.data && Array.isArray(response.data)) {
            response.data.forEach(security => {
                if (security.symbol && !allSecuritiesMap.has(security.symbol)) {
                    allSecuritiesMap.set(security.symbol, security);
                }
            });
        }
    });
    return Array.from(allSecuritiesMap.values());
};

/** Resolve runtime dependencies with defaults */
const resolveDeps = (runtimeDeps) => ({
    createHeadersFn: runtimeDeps.createHeadersFn || createHeaders,
    nepseAxiosClient: runtimeDeps.nepseAxiosClient || nepseAxios,
    baseUrl: runtimeDeps.baseUrl || BASE_URL,
    httpsAgent: runtimeDeps.httpsAgent || nepseHttpsAgent,
    maxRedirects: runtimeDeps.maxRedirects ?? NEPSE_MAX_REDIRECTS,
    transformSecurityFn: runtimeDeps.transformSecurityFn || transformSecurity,
    isKnownSymbolFn: runtimeDeps.isKnownSymbolFn || isKnownSymbol,
    fetchMissingSecuritiesFn: runtimeDeps.fetchMissingSecuritiesFn || ((comps, tok) => fetchMissingSecurities(comps, tok, {
        nepseAxios, BASE_URL, nepseHttpsAgent, createHeaders, maxRedirects: NEPSE_MAX_REDIRECTS
    })),
});

/** Filter and transform raw securities to equity-only list */
const filterEquitySecurities = (allSecurities, transformFn, isKnownFn) => {
    return allSecurities
        .map(s => transformFn(s))
        .filter(s => s && isKnownFn(s.symbol))
        .map(s => ({ ...s, isOrdinaryShare: true }));
};

const buildOrdinarySymbolFilter = (companyList, fallbackFn) => {
    const ordinarySymbols = getOrdinaryShareSymbols(companyList);
    if (ordinarySymbols.size === 0) {
        return (symbol) => fallbackFn(symbol);
    }

    return (symbol) => ordinarySymbols.has(normalizeSymbol(symbol));
};

const fetchSectorTradeStats = async (sectorId, token, deps, headers) => {
    for (let attempt = 0; attempt < 2; attempt++) {
        const release = await nepseRateLimiter.schedule();
        try {
            return await deps.nepseAxiosClient.get(`${deps.baseUrl}/api/nots/securityDailyTradeStat/${sectorId}`, {
                headers,
                httpsAgent: deps.httpsAgent,
                timeout: 10000,
                maxRedirects: deps.maxRedirects
            });
        } catch (error) {
            if (isRateLimitError(error)) nepseRateLimiter.noteRateLimitError(error, attempt);
            if (isAuthError(error)) throw error;
            if (attempt === 0 && (isRateLimitError(error) || /socket hang up|ECONNRESET|ETIMEDOUT/i.test(`${error?.code || ''} ${error?.message || ''}`))) {
                continue;
            }
            logger.error(`Error fetching Sector ${sectorId}: ${error.message}`);
            return { data: [] };
        } finally {
            release();
        }
    }
    return { data: [] };
};

const fetchPrimarySecurityResponses = (token, deps, headers) => {
    return Promise.all(
        ALL_SECTORS.map(sectorId => fetchSectorTradeStats(sectorId, token, deps, headers))
    );
};

const buildOhlcDeps = (deps) => ({
    nepseAxios: deps.nepseAxiosClient,
    BASE_URL: deps.baseUrl,
    nepseHttpsAgent: deps.httpsAgent,
    createHeaders: deps.createHeadersFn,
    maxRedirects: deps.maxRedirects
});

/** True when a bulk trade-stat row already carries complete OHLC fields,
 *  so the per-security detail endpoint is not needed for it */
const hasCompleteBulkOhlc = (sec) => !!(sec && sec.openPrice && sec.highPrice && sec.lowPrice &&
    (sec.totalTradedQuantity || sec.volume));

const OHLC_CACHED_KEYS = [
    'openPrice',
    'highPrice',
    'lowPrice',
    'totalTradeQuantity',
    'totalTradedQuantity',
    'totalTrades',
    'totalTradedValue',
    'fiftyTwoWeekHigh',
    'fiftyTwoWeekLow'
];

const applyCachedOhlc = (sec, cachedSec) => {
    if (!cachedSec) return sec;
    const merged = { ...sec };
    for (const key of OHLC_CACHED_KEYS) {
        if (cachedSec[key]) merged[key] = cachedSec[key];
    }
    return merged;
};

const getNextOhlcRefreshDelaySeconds = () => {
    if (ohlcCacheBySymbol.size === 0) return 0;
    const now = Date.now();
    let minRemainingMs = Infinity;
    for (const entry of ohlcCacheBySymbol.values()) {
        const remaining = OHLC_ENRICH_INTERVAL - (now - entry.enrichedAt);
        if (remaining < minRemainingMs) minRemainingMs = remaining;
    }
    return Math.max(0, Math.ceil(minRemainingMs / 1000));
};

const maybeEnrichWithOHLC = async (securities, token, deps, forceOhlcEnrichment) => {
    if (!securities || securities.length === 0) return securities;

    const staleSecurities = [];
    for (const sec of securities) {
        if (!shouldEnrichOHLC(sec.symbol, forceOhlcEnrichment)) continue;
        // Bulk trade-stat rows that already carry complete OHLC skip security/{id}
        if (!forceOhlcEnrichment && hasCompleteBulkOhlc(sec)) continue;
        staleSecurities.push(sec);
    }

    if (staleSecurities.length === 0) {
        logger.info(`OHLC Enrichment: skipped; next detail refresh after ${getNextOhlcRefreshDelaySeconds()}s`);
        return securities.map(sec => applyCachedOhlc(sec, ohlcCacheBySymbol.get(normalizeSymbol(sec.symbol))?.sec));
    }

    const enrichedStale = await enrichWithOHLC(staleSecurities, token, buildOhlcDeps(deps));
    const stampedAt = Date.now();
    const enrichedBySymbol = new Map();

    for (let i = 0; i < staleSecurities.length; i++) {
        const original = staleSecurities[i];
        const enriched = enrichedStale[i];
        const sym = normalizeSymbol(original.symbol);
        if (enriched && enriched !== original) {
            ohlcCacheBySymbol.set(sym, { enrichedAt: stampedAt, sec: enriched });
            enrichedBySymbol.set(sym, enriched);
        }
    }

    return securities.map(sec => {
        const sym = normalizeSymbol(sec.symbol);
        if (enrichedBySymbol.has(sym)) return enrichedBySymbol.get(sym);
        return applyCachedOhlc(sec, ohlcCacheBySymbol.get(sym)?.sec);
    });
};

const findMissingOrdinaryCompanies = (companyList, securities, isOrdinaryShareSymbol) => {
    const tradedSymbols = new Set(securities.map(s => normalizeSymbol(s.symbol)));
    return companyList
        .filter(c => c.status === 'A' && !tradedSymbols.has(normalizeSymbol(c.symbol)))
        .filter(c => isOrdinaryShareSymbol(c.symbol));
};

const mergeAndFilterOrdinarySecurities = (primarySecurities, missingSecurities, deps, isOrdinaryShareSymbol) => {
    const allSecurities = [...primarySecurities, ...missingSecurities];
    logger.info(`Total securities after merging: ${allSecurities.length}`);

    return filterEquitySecurities(allSecurities, deps.transformSecurityFn, isOrdinaryShareSymbol);
};

const shouldFetchMissingSecurities = (missingCompanies, runtimeDeps) => {
    if (missingCompanies.length === 0) return false;
    if (runtimeDeps.forceOhlcEnrichment || runtimeDeps.bypassMissingGate) return true;
    return !lastMissingEnrichmentAt || (Date.now() - lastMissingEnrichmentAt) >= OHLC_ENRICH_INTERVAL;
};

/**
 * Fetch all securities with price data from NEPSE
 */
const fetchSecuritiesWithPrices = async (token, companyListOrPromise, runtimeDeps = {}) => {
    try {
        const deps = resolveDeps(runtimeDeps);
        const headers = deps.createHeadersFn(token);

        const [responses, resolvedCompanyList] = await Promise.all([
            fetchPrimarySecurityResponses(token, deps, headers),
            Promise.resolve(companyListOrPromise)
        ]);
        const companyList = Array.isArray(resolvedCompanyList) ? resolvedCompanyList : [];
        const isOrdinaryShareSymbol = buildOrdinarySymbolFilter(companyList, deps.isKnownSymbolFn);

        const mergedSecurities = mergeSecurityResponses(responses);
        logger.debug(`Fetched and merged ${mergedSecurities.length} unique securities from ${ALL_SECTORS.length} primary source(s)`);

        // ── OHLC Enrichment ─────────────────────────────────────────────
        // The securityDailyTradeStat bulk endpoint usually lacks
        // openPrice, highPrice, or lowPrice; those are fetched from the
        // per-security detail endpoint. Rows that already carry complete
        // OHLC (when the bulk endpoint provides them) are skipped.
        const enrichedSecurities = await maybeEnrichWithOHLC(
            mergedSecurities,
            token,
            deps,
            runtimeDeps.forceOhlcEnrichment
        );
        const missingCompanies = findMissingOrdinaryCompanies(companyList, enrichedSecurities, isOrdinaryShareSymbol);

        let missingSecurities;
        if (shouldFetchMissingSecurities(missingCompanies, runtimeDeps)) {
            logger.info(`Found ${missingCompanies.length} active EQUITY stocks missing from trade report. Fetching details...`);
            missingSecurities = await deps.fetchMissingSecuritiesFn(missingCompanies, token);
            cachedMissingSecurities = missingSecurities;
            lastMissingEnrichmentAt = Date.now();
        } else if (missingCompanies.length > 0) {
            const missingSet = new Set(missingCompanies.map(c => normalizeSymbol(c.symbol)));
            missingSecurities = cachedMissingSecurities.filter(s => missingSet.has(normalizeSymbol(s.symbol)));
            logger.debug(`Missing Securities: skipped ${missingCompanies.length} companies; reusing ${missingSecurities.length} cached entries`);
        } else {
            missingSecurities = [];
        }

        const transformed = mergeAndFilterOrdinarySecurities(
            enrichedSecurities,
            missingSecurities,
            deps,
            isOrdinaryShareSymbol
        );
        logger.info(`Filtered to ${transformed.length} ordinary share securities (excluded mutual funds, bonds, debentures, preferred/promoter instruments)`);

        return transformed;

    } catch (error) {
        if (isAuthError(error)) throw error;
        logger.error(`Error fetching securities with prices: ${error.message}`);
        return null;
    }
};



const { isMarketActive } = require('../utils/marketTime');

// Wrap the imported transformSecurity to pass required dependencies
const transformSecurity = (security, marketOpen = null) => {
    return transformSecurityLib(security, marketOpen, staticStockMap, isMarketActive);
};

// ==================== fetchTopMovers Helpers ====================

/** Endpoint lookup table for top-movers types */
const MOVER_ENDPOINTS = {
    turnover: '/api/nots/top-ten/turnover',
    trade: '/api/nots/top-ten/trade',
    volume: '/api/nots/top-ten/volume'
};

/** Transform a raw top-mover item to standard shape */
function transformMoverItem(item) {
    return {
        symbol: item.symbol,
        companyName: item.securityName || item.name,
        ltp: parseFloat(item.closingPrice) || parseFloat(item.lastTradedPrice) || 0,
        turnover: parseFloat(item.turnover) || 0,
        volume: parseInt(item.shareTraded) || parseInt(item.totalTradedQuantity) || 0,
        trades: parseInt(item.noOfTransactions) || 0
    };
}

/**
 * Fetch top gainers or losers
 */
const fetchTopMovers = async (token, type) => {
    const release = await nepseRateLimiter.schedule();
    try {
        const headers = createHeaders(token);
        const endpoint = MOVER_ENDPOINTS[type] || MOVER_ENDPOINTS.volume;

        const response = await nepseAxios.get(`${BASE_URL}${endpoint}`, {
            headers,
            httpsAgent: nepseHttpsAgent,
            timeout: 10000,
            maxRedirects: NEPSE_MAX_REDIRECTS
        });

        if (!response.data || !Array.isArray(response.data)) {
            return [];
        }

        return response.data.map(transformMoverItem);

    } catch (error) {
        if (isRateLimitError(error)) nepseRateLimiter.noteRateLimitError(error);
        logger.debug(`Error fetching top ${type}: ${error.message}`);
        return [];
    } finally {
        release();
    }
};

/**
 * Fetch list of all companies from NEPSE
 */
const fetchCompanyList = async (token) => {
    const release = await nepseRateLimiter.schedule();
    try {
        const headers = createHeaders(token);
        const res = await nepseAxios.get(`${BASE_URL}/api/nots/company/list`, {
            headers,
            httpsAgent: nepseHttpsAgent,
            timeout: 10000,
            maxRedirects: NEPSE_MAX_REDIRECTS
        });
        return res.data;
    } catch (error) {
        if (isRateLimitError(error)) nepseRateLimiter.noteRateLimitError(error);
        if (isAuthError(error)) throw error;
        logger.warn(`Error fetching company list: ${error.message}`);
        return [];
    } finally {
        release();
    }
};

const resetCaches = () => {
    ohlcCacheBySymbol.clear();
    cachedCompanyList = null;
    cachedCompanyListAt = 0;
    companyListPromise = null;
    lastMissingEnrichmentAt = 0;
    cachedMissingSecurities = [];
    cachedToken = null;
    cachedTokenExpiry = 0;
    tokenRefreshPromise = null;
};

module.exports = {
    fetchData,
    initializeLibrary,
    isKnownSymbol,
    getCompanyList,
    __test__: {
        fetchSecuritiesWithPrices,
        shouldEnrichOHLC,
        maybeEnrichWithOHLC,
        getAuthToken,
        getCompanyList,
        resetCaches,
        ohlcCacheBySymbol,
        nepseHttpsAgent,
        NEPSE_MAX_REDIRECTS
    }
};
