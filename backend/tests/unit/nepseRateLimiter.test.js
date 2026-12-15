/**
 * Shared NEPSE rate limiter tests: pacing, host-wide concurrency cap,
 * and the shared 429 cooldown (Retry-After + exponential backoff).
 */
const LimiterPath = '../../src/services/scrapers/nepseRateLimiter';

const ENV_KEYS = [
    'NEPSE_MIN_REQUEST_INTERVAL_MS',
    'NEPSE_CONCURRENCY_LIMIT',
    'NEPSE_RATE_COOLDOWN_MS',
    'NEPSE_MAX_COOLDOWN_MS'
];

const loadLimiter = (env = {}) => {
    jest.resetModules();
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, env);
    return require(LimiterPath);
};

describe('nepseRateLimiter', () => {
    afterEach(() => {
        jest.resetModules();
    });

    describe('parseRetryAfterMs', () => {
        it('parses delta seconds and HTTP dates, returns null when absent', () => {
            const limiter = loadLimiter();
            expect(limiter.parseRetryAfterMs({ response: { headers: { 'retry-after': '5' } } })).toBe(5000);
            const future = new Date(Date.now() + 3000).toUTCString();
            const fromDate = limiter.parseRetryAfterMs({ response: { headers: { 'retry-after': future } } });
            expect(fromDate).toBeGreaterThan(0);
            expect(limiter.parseRetryAfterMs({ response: { headers: {} } })).toBeNull();
            expect(limiter.parseRetryAfterMs({})).toBeNull();
        });
    });

    describe('pacing', () => {
        it('spaces sequential request starts by the minimum interval', async () => {
            const limiter = loadLimiter(); // default 80ms minimum interval
            const started = Date.now();
            for (let i = 0; i < 3; i++) {
                const release = await limiter.schedule();
                release();
            }
            // Two paced waits of >= 80ms each (the first slot is immediate)
            expect(Date.now() - started).toBeGreaterThanOrEqual(160);
        });
    });

    describe('concurrency cap', () => {
        it('never exceeds the host-wide concurrency limit', async () => {
            const limiter = loadLimiter({
                NEPSE_MIN_REQUEST_INTERVAL_MS: '0',
                NEPSE_CONCURRENCY_LIMIT: '4'
            });
            const gates = [];
            let held = 0;
            const pending = Array.from({ length: 10 }, () =>
                limiter.runScheduled(async () => {
                    held++;
                    await new Promise(resolve => gates.push(resolve));
                    held--;
                })
            );

            await new Promise(resolve => setTimeout(resolve, 20));
            const stats = limiter.getStats();
            expect(stats.activeRequests).toBe(4);
            expect(stats.queuedRequests).toBe(6);
            expect(held).toBe(4);

            // Drain: resolve queued gates in batches until all 10 tasks complete
            while (gates.length > 0 || limiter.getStats().activeRequests > 0) {
                const batch = gates.splice(0, gates.length);
                batch.forEach(resolve => resolve());
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            await Promise.all(pending);
            expect(limiter.getStats().activeRequests).toBe(0);
        });
    });

    describe('429 cooldown', () => {
        it('blocks new requests while the Retry-After cooldown is active', async () => {
            const limiter = loadLimiter({ NEPSE_MIN_REQUEST_INTERVAL_MS: '0' });
            limiter.noteRateLimitError({ response: { headers: { 'retry-after': '0.2' } } });
            expect(limiter.isCoolingDown()).toBe(true);
            expect(limiter.cooldownRemainingMs()).toBeGreaterThan(0);

            const started = Date.now();
            const release = await limiter.schedule();
            release();
            expect(Date.now() - started).toBeGreaterThanOrEqual(100);
        });

        it('uses exponential backoff when Retry-After is absent', () => {
            const limiter = loadLimiter({ NEPSE_MIN_REQUEST_INTERVAL_MS: '0' });
            limiter.noteRateLimitError(new Error('HTTP 429 Too Many Requests'), 2);
            // default cooldown 2000ms * 2^2 = 8000ms
            expect(limiter.cooldownRemainingMs()).toBeGreaterThanOrEqual(7000);
            expect(limiter.getStats().rateLimitHits).toBe(1);
        });

        it('resetLimiter clears cooldown and counters', () => {
            const limiter = loadLimiter({ NEPSE_MIN_REQUEST_INTERVAL_MS: '0' });
            limiter.noteRateLimitError(new Error('HTTP 429'));
            limiter.resetLimiter();
            expect(limiter.isCoolingDown()).toBe(false);
            expect(limiter.getStats()).toMatchObject({
                activeRequests: 0,
                queuedRequests: 0,
                rateLimitHits: 0
            });
        });
    });
});