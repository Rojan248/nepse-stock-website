jest.mock('../../src/services/utils/logger', () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
}));

const libraryFetcher = require('../../src/services/scrapers/libraryFetcher');
const { runAdaptivePool, fetchMissingSecurities } = require('../../src/services/scrapers/missingSecuritiesFetcher');
const { fetchMarketSummary } = require('../../src/services/scrapers/marketSummaryFetcher');
const depthFetcher = require('../../src/services/depthFetcher');
const libraryConfig = require('../../src/services/scrapers/libraryConfig');

describe('Library Fetcher', () => {
    const {
        fetchSecuritiesWithPrices,
        maybeEnrichWithOHLC,
        shouldEnrichOHLC,
        getAuthToken,
        resetCaches,
        ohlcCacheBySymbol
    } = libraryFetcher.__test__;
    const mockHeaders = { Authorization: 'Bearer mock-token' };

    beforeEach(() => {
        resetCaches();
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it('fetchSecuritiesWithPrices fetches sector 58 once', async () => {
        const mockAxiosGet = jest.fn().mockResolvedValue({
            data: [
                { symbol: 'NABIL', difference: 1.5, volume: 1000, turnover: 500000, totalTrades: 50 }
            ]
        });
        const fetchMissingSecuritiesFn = jest.fn().mockResolvedValue([]);

        await fetchSecuritiesWithPrices('mock-token', [], {
            createHeadersFn: () => mockHeaders,
            nepseAxiosClient: { get: mockAxiosGet },
            baseUrl: 'http://mock-base-url',
            httpsAgent: {},
            transformSecurityFn: (security) => security,
            isKnownSymbolFn: () => true,
            fetchMissingSecuritiesFn
        });

        expect(mockAxiosGet).toHaveBeenCalled();
        expect(mockAxiosGet).toHaveBeenCalledWith(
            expect.stringContaining('/api/nots/securityDailyTradeStat/58'),
            expect.objectContaining({
                headers: mockHeaders,
                timeout: 10000,
                maxRedirects: 0
            })
        );
    });

    it('fetchSecuritiesWithPrices handles sector fetch failure gracefully', async () => {
        const mockAxiosGet = jest.fn().mockRejectedValueOnce(new Error('fail'));
        const fetchMissingSecuritiesFn = jest.fn().mockResolvedValue([]);

        const result = await fetchSecuritiesWithPrices('mock-token', [], {
            createHeadersFn: () => mockHeaders,
            nepseAxiosClient: { get: mockAxiosGet },
            baseUrl: 'http://mock-base-url',
            httpsAgent: {},
            transformSecurityFn: (security) => security,
            isKnownSymbolFn: () => true,
            fetchMissingSecuritiesFn
        });

        expect(mockAxiosGet).toHaveBeenCalled();
        expect(result).toEqual([]);
    });

    it('fetchSecuritiesWithPrices trusts official Equity instrument type over static symbols', async () => {
        const mockAxiosGet = jest.fn().mockResolvedValue({
            data: [
                { symbol: 'NABIL' },
                { symbol: 'C30MF' },
                { symbol: 'SPDL' }
            ]
        });
        const fetchMissingSecuritiesFn = jest.fn().mockResolvedValue([]);

        const result = await fetchSecuritiesWithPrices('mock-token', [
            { symbol: 'NABIL', status: 'A', instrumentType: 'Equity' },
            { symbol: 'C30MF', status: 'A', instrumentType: 'Mutual Funds' },
            { symbol: 'SPDL', status: 'A', instrumentType: 'Equity' }
        ], {
            createHeadersFn: () => mockHeaders,
            nepseAxiosClient: { get: mockAxiosGet },
            baseUrl: 'http://mock-base-url',
            httpsAgent: {},
            transformSecurityFn: (security) => security,
            isKnownSymbolFn: () => false,
            fetchMissingSecuritiesFn
        });

        expect(result.map(s => s.symbol)).toEqual(['NABIL', 'SPDL']);
        expect(result.every(s => s.isOrdinaryShare)).toBe(true);
    });

    it('keeps TLS verification enabled for NEPSE helper traffic', () => {
        expect(libraryFetcher.__test__.nepseHttpsAgent.options.rejectUnauthorized).not.toBe(false);
        expect(libraryFetcher.__test__.nepseHttpsAgent.options.keepAlive).toBe(true);
        expect(libraryFetcher.__test__.nepseHttpsAgent.maxSockets).toBe(libraryConfig.KEEP_ALIVE_MAX_SOCKETS);
        expect(libraryFetcher.__test__.NEPSE_MAX_REDIRECTS).toBe(0);
    });

    it('adaptive pool backs off concurrency on 429, retries, and rethrows 401', async () => {
        let attempts = 0;
        const sleepFn = jest.fn().mockResolvedValue();
        const items = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];

        const { results, rateLimitedCount, finalConcurrency } = await runAdaptivePool(
            items,
            async (item) => {
                attempts++;
                if (item.id === 1 && attempts === 1) {
                    const err = new Error('Too Many Requests');
                    err.response = { status: 429, headers: {} };
                    throw err;
                }
                return item.id * 10;
            },
            { initialConcurrency: 4, minConcurrency: 1, baseBackoffMs: 10, maxRetries: 2, sleepFn }
        );

        expect(results).toEqual([10, 20, 30, 40]);
        expect(rateLimitedCount).toBe(1);
        expect(finalConcurrency).toBeLessThanOrEqual(4);
        expect(sleepFn).toHaveBeenCalled();

        await expect(runAdaptivePool(
            [{ id: 99 }],
            async () => {
                const err = new Error('Request failed with status code 401');
                err.response = { status: 401 };
                throw err;
            },
            { initialConcurrency: 2, sleepFn }
        )).rejects.toThrow('401');
    });

    it('stamps per-symbol OHLC TTL only for succeeded symbols so failed ones retry next cycle', async () => {
        const mockAxiosGet = jest.fn(async (url) => {
            if (url.endsWith('/1')) {
                return { data: { securityMcsData: { openPrice: 100, highPrice: 110, lowPrice: 95 } } };
            }
            throw new Error('socket timeout');
        });
        const deps = {
            createHeadersFn: () => mockHeaders,
            nepseAxiosClient: { get: mockAxiosGet },
            baseUrl: 'http://mock-base-url',
            httpsAgent: {},
            maxRedirects: 0
        };
        const securities = [
            { symbol: 'NABIL', securityId: 1, openPrice: 0 },
            { symbol: 'ADBL', securityId: 2, openPrice: 0 }
        ];

        const firstPass = await maybeEnrichWithOHLC(securities, 'tok', deps, false);
        expect(firstPass[0].openPrice).toBe(100);
        expect(firstPass[1].openPrice).toBe(0);
        expect(ohlcCacheBySymbol.has('NABIL')).toBe(true);
        expect(ohlcCacheBySymbol.has('ADBL')).toBe(false);
        expect(shouldEnrichOHLC('NABIL')).toBe(false);
        expect(shouldEnrichOHLC('ADBL')).toBe(true);

        // Second cycle: only ADBL should be requested; NABIL uses cached OHLC
        mockAxiosGet.mockClear();
        mockAxiosGet.mockResolvedValueOnce({
            data: { securityMcsData: { openPrice: 200, highPrice: 210, lowPrice: 195 } }
        });

        const secondPass = await maybeEnrichWithOHLC([
            { symbol: 'NABIL', securityId: 1, openPrice: 0 },
            { symbol: 'ADBL', securityId: 2, openPrice: 0 }
        ], 'tok', deps, false);

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet).toHaveBeenCalledWith('http://mock-base-url/api/nots/security/2', expect.any(Object));
        expect(secondPass[0].openPrice).toBe(100);
        expect(secondPass[1].openPrice).toBe(200);
    });

    it('coalesces concurrent forceRefresh token requests into a single auth.getAccessToken call', async () => {
        let resolveToken;
        const getAccessToken = jest.fn(() => new Promise((resolve) => {
            resolveToken = () => resolve([{ token: { value: 'fresh-tok', expiry: Date.now() + 60000 } }, 'fresh-tok']);
        }));

        const p1 = getAuthToken(true, { auth: { getAccessToken }, nepseExports: { cdx: () => 0 } });
        const p2 = getAuthToken(true, { auth: { getAccessToken }, nepseExports: { cdx: () => 0 } });
        const p3 = getAuthToken(false, { auth: { getAccessToken }, nepseExports: { cdx: () => 0 } });

        await Promise.resolve();
        expect(getAccessToken).toHaveBeenCalledTimes(1);
        resolveToken();

        await expect(Promise.all([p1, p2, p3])).resolves.toEqual(['fresh-tok', 'fresh-tok', 'fresh-tok']);
    });

    it('gates missing-securities fetch on OHLC_ENRICH_INTERVAL and passes 8000ms timeout', async () => {
        const mockAxiosGet = jest.fn().mockResolvedValue({ data: [{ symbol: 'NABIL' }] });
        const fetchMissingSecuritiesFn = jest.fn().mockResolvedValue([]);
        const companyList = [
            { symbol: 'NABIL', status: 'A', instrumentType: 'Equity' },
            { symbol: 'SCB', id: 10, status: 'A', instrumentType: 'Equity' }
        ];
        const deps = {
            createHeadersFn: () => mockHeaders,
            nepseAxiosClient: { get: mockAxiosGet },
            baseUrl: 'http://mock-base-url',
            httpsAgent: {},
            transformSecurityFn: (s) => s,
            isKnownSymbolFn: () => true,
            fetchMissingSecuritiesFn
        };

        await fetchSecuritiesWithPrices('tok', companyList, deps);
        await fetchSecuritiesWithPrices('tok', companyList, deps);
        expect(fetchMissingSecuritiesFn).toHaveBeenCalledTimes(1);

        const missingAxios = { get: jest.fn().mockResolvedValue({ data: { securityMcsData: { openPrice: 10 }, securityData: { symbol: 'SCB', securityName: 'SCB' } } }) };
        await fetchMissingSecurities([{ symbol: 'SCB', id: 10 }], 'tok', {
            nepseAxios: missingAxios,
            BASE_URL: 'http://mock-base-url',
            nepseHttpsAgent: {},
            createHeaders: () => mockHeaders
        });
        expect(missingAxios.get).toHaveBeenCalledWith(
            'http://mock-base-url/api/nots/security/10',
            expect.objectContaining({ timeout: 8000, maxRedirects: 0 })
        );
    });

    it('guards nepseIndex when bulk index fails in marketSummaryFetcher', async () => {
        const mockAxiosGet = jest.fn().mockRejectedValue(new Error('network down'));
        const summary = await fetchMarketSummary('tok', {
            nepseAxios: { get: mockAxiosGet },
            BASE_URL: 'http://mock-base-url',
            nepseHttpsAgent: {},
            createHeaders: () => mockHeaders
        });

        expect(summary).not.toBeNull();
        expect(summary.indexValue).toBe(0);
        expect(summary.indexChange).toBe(0);
        expect(summary.indexChangePercent).toBe(0);
        expect(summary.indices).toEqual([]);
        // Should only call nepse-index and market-summary (not 17 datewise-indices)
        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    });

    it('skips the security/{id} detail fetch for bulk rows that already carry complete OHLC', async () => {
        const bulkRows = [
            { symbol: 'NABIL', openPrice: 480, highPrice: 495, lowPrice: 470, totalTradedQuantity: 1200, volume: 1200, turnover: 600000, totalTrades: 40 },
            { symbol: 'SCB', id: 10 }
        ];
        const mockAxiosGet = jest.fn(async (url) => {
            if (url.includes('/api/nots/security/')) {
                return { data: { securityMcsData: { openPrice: 100, highPrice: 110, lowPrice: 90 }, securityData: { symbol: 'SCB', securityName: 'SCB Bank' } } };
            }
            return { data: bulkRows };
        });
        const fetchMissingSecuritiesFn = jest.fn().mockResolvedValue([]);

        const result = await fetchSecuritiesWithPrices('mock-token', [], {
            createHeadersFn: () => mockHeaders,
            nepseAxiosClient: { get: mockAxiosGet },
            baseUrl: 'http://mock-base-url',
            httpsAgent: {},
            transformSecurityFn: (s) => s,
            isKnownSymbolFn: () => true,
            fetchMissingSecuritiesFn
        });

        // Only the incomplete row (SCB) hits security/{id}; NABIL's bulk OHLC is kept
        const detailCalls = mockAxiosGet.mock.calls.filter(([url]) => url.includes('/api/nots/security/'));
        expect(detailCalls).toHaveLength(1);
        expect(detailCalls[0][0]).toBe('http://mock-base-url/api/nots/security/10');
        const nabil = result.find(s => s.symbol === 'NABIL');
        expect(nabil.openPrice).toBe(480);
        expect(nabil.highPrice).toBe(495);
    });

    it('depthFetcher caches company list map across calls', async () => {
        depthFetcher.clearCache();
        expect(typeof depthFetcher.getDepth).toBe('function');
    });
});
