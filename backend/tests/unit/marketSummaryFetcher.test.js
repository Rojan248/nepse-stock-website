/**
 * marketSummaryFetcher datewise-indices fallback: bounded concurrency test.
 * The datewise fallback must never burst all 17 indices at once.
 */
jest.mock('../../src/services/utils/logger', () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
}));

// No pacing for this file so true in-flight concurrency is observable
const ORIGINAL_MIN_INTERVAL = process.env.NEPSE_MIN_REQUEST_INTERVAL_MS;
process.env.NEPSE_MIN_REQUEST_INTERVAL_MS = '0';

const { fetchMarketSummary } = require('../../src/services/scrapers/marketSummaryFetcher');
const limiter = require('../../src/services/scrapers/nepseRateLimiter');

afterAll(() => {
    if (ORIGINAL_MIN_INTERVAL === undefined) delete process.env.NEPSE_MIN_REQUEST_INTERVAL_MS;
    else process.env.NEPSE_MIN_REQUEST_INTERVAL_MS = ORIGINAL_MIN_INTERVAL;
});

describe('marketSummaryFetcher datewise fallback', () => {
    beforeEach(() => {
        limiter.resetLimiter();
    });

    it('caps datewise-indices fallback concurrency at 3 and fills all 17 indices', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const datewiseUrls = [];
        const mockAxiosGet = jest.fn(async (url) => {
            if (url.includes('/api/nots/datewise-indices')) {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                datewiseUrls.push(url);
                await new Promise(resolve => setTimeout(resolve, 20));
                inFlight--;
                const indexId = parseInt(url.match(/indexId=(\d+)/)[1], 10);
                return {
                    data: [{
                        indexId,
                        index: `Index ${indexId}`,
                        indexValue: 200,
                        change: 2,
                        perChange: 1,
                        high: 210,
                        low: 190,
                        previousClose: 198
                    }]
                };
            }
            if (url.includes('/api/nots/nepse-index')) {
                return {
                    data: [{
                        id: 58,
                        index: 'NEPSE Index',
                        currentValue: 500,
                        change: 5,
                        perChange: 1,
                        high: 510,
                        low: 490,
                        previousClose: 495,
                        advance: 100,
                        decline: 80,
                        unchanged: 20
                    }]
                };
            }
            return { data: null };
        });

        const summary = await fetchMarketSummary('token', {
            createHeaders: () => ({ Authorization: 'Bearer token' }),
            BASE_URL: 'http://mock-base-url',
            nepseAxios: { get: mockAxiosGet }
        });

        // 16 missing indices fetched in chunks of at most 3 (never 17 at once)
        expect(datewiseUrls).toHaveLength(16);
        expect(maxInFlight).toBe(3);
        expect(summary.indices).toHaveLength(17);
        expect(summary.indexValue).toBe(500);
    });
});