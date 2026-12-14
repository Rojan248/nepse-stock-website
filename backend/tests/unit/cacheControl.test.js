const {
    NO_STORE_VALUE,
    PUBLIC_CACHE_MAX_AGE_SECONDS,
    isSensitiveApiRequest,
    publicReadCache,
    sensitiveApiCacheGuard,
    setNoStoreHeaders
} = require('../../src/middleware/cacheControl');

const makeReq = ({ url = '/api/auth/me', method = 'GET', headers = {} } = {}) => ({
    method,
    originalUrl: url,
    url,
    headers: Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
    )
});

const makeRes = () => {
    const headers = new Map();
    const res = {
        statusCode: 200,
        set: jest.fn((key, value) => {
            headers.set(key.toLowerCase(), value);
        }),
        setHeader: jest.fn((key, value) => {
            headers.set(key.toLowerCase(), value);
        }),
        getHeader: jest.fn((key) => headers.get(key.toLowerCase())),
        vary: jest.fn(),
        writeHead: jest.fn()
    };
    return res;
};

describe('cache control middleware', () => {
    it.each([
        '/api/auth/me',
        '/api/watchlists/shared/public-slug',
        '/api/portfolios/1/summary',
        '/api/alerts',
        '/api/watchdog/reports',
        '/api/ai-summaries/admin/run',
        '/api/stocks/admin/cleanup',
        '/api/health/extended',
        '/api/scheduler-status',
        '/api/time-sync-status',
        '/api/force-update',
        '/api/sync-from-web',
        '/api/scrape-live'
    ])('marks %s as sensitive', (url) => {
        expect(isSensitiveApiRequest(makeReq({ url }))).toBe(true);
    });

    it('does not mark anonymous public market data as sensitive', () => {
        expect(isSensitiveApiRequest(makeReq({ url: '/api/stocks?limit=10' }))).toBe(false);
        expect(isSensitiveApiRequest(makeReq({ url: '/api/health' }))).toBe(false);
    });

    it('sets no-store headers with credential variance', () => {
        const res = makeRes();

        setNoStoreHeaders(res);

        expect(res.set).toHaveBeenCalledWith('Cache-Control', NO_STORE_VALUE);
        expect(res.set).toHaveBeenCalledWith('Pragma', 'no-cache');
        expect(res.set).toHaveBeenCalledWith('Expires', '0');
        expect(res.set).toHaveBeenCalledWith('Surrogate-Control', 'no-store');
        expect(res.vary).toHaveBeenCalledWith('Authorization');
        expect(res.vary).toHaveBeenCalledWith('Cookie');
    });

    it('protects sensitive API requests before route handling', () => {
        const req = makeReq({ url: '/api/auth/me' });
        const res = makeRes();
        const next = jest.fn();

        sensitiveApiCacheGuard(req, res, next);

        expect(res.set).toHaveBeenCalledWith('Cache-Control', NO_STORE_VALUE);
        expect(next).toHaveBeenCalledTimes(1);
    });

    it('does not force no-store on credential-bearing public API requests', () => {
        const req = makeReq({
            url: '/api/stocks?limit=10',
            headers: {
                Authorization: 'Bearer token',
                Cookie: '__Host-refreshToken=refresh-token'
            }
        });
        const res = makeRes();
        const next = jest.fn();

        sensitiveApiCacheGuard(req, res, next);

        expect(res.set).not.toHaveBeenCalled();
        expect(res.vary).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledTimes(1);
    });

    it('leaves anonymous public API requests cache-neutral', () => {
        const req = makeReq({ url: '/api/stocks?limit=10' });
        const res = makeRes();
        const next = jest.fn();

        sensitiveApiCacheGuard(req, res, next);

        expect(res.set).not.toHaveBeenCalled();
        expect(res.vary).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledTimes(1);
    });

    it('sets public max-age on 200 and 304 public GET responses', () => {
        const middleware = publicReadCache();

        for (const statusCode of [200, 304]) {
            const req = makeReq({ url: '/api/stocks?limit=10' });
            const res = makeRes();
            const next = jest.fn();

            middleware(req, res, next);
            res.writeHead(statusCode);

            expect(next).toHaveBeenCalledTimes(1);
            expect(res.getHeader('Cache-Control')).toBe(`public, max-age=${PUBLIC_CACHE_MAX_AGE_SECONDS}`);
        }
    });

    it('skips public Cache-Control on error responses, non-GET requests, and sensitive routes', () => {
        const middleware = publicReadCache(30);

        const errorRes = makeRes();
        middleware(makeReq({ url: '/api/market-summary' }), errorRes, jest.fn());
        errorRes.writeHead(404);
        expect(errorRes.getHeader('Cache-Control')).toBeUndefined();

        const postRes = makeRes();
        middleware(makeReq({ url: '/api/stocks/admin/cleanup', method: 'POST' }), postRes, jest.fn());
        postRes.writeHead(200);
        expect(postRes.getHeader('Cache-Control')).toBeUndefined();

        const sensitiveGetRes = makeRes();
        setNoStoreHeaders(sensitiveGetRes);
        middleware(makeReq({ url: '/api/health/extended', method: 'GET' }), sensitiveGetRes, jest.fn());
        sensitiveGetRes.writeHead(200);
        expect(sensitiveGetRes.getHeader('Cache-Control')).toBe(NO_STORE_VALUE);
    });
});
