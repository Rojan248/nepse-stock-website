const fs = require('fs');
const path = require('path');
const request = require('supertest');

const mockLogger = () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn()
});

const mockScheduler = () => ({
    startScheduler: jest.fn(),
    stopScheduler: jest.fn(),
    getUpdateStatus: jest.fn().mockReturnValue({ isRunning: false })
});

const mockModel = () => new Proxy({}, { get: () => jest.fn() });
const mockPrisma = () => new Proxy({}, {
    get(target, prop) {
        if (!target[prop]) target[prop] = mockModel();
        return target[prop];
    }
});

describe('Production routing hardening', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalJwtSecret = process.env.JWT_SECRET;
    const originalAdminApiKey = process.env.ADMIN_API_KEY;
    const originalCorsOrigin = process.env.CORS_ORIGIN;
    const originalAllowedHosts = process.env.ALLOWED_HOSTS;

    beforeEach(() => {
        jest.resetModules();
        process.env.NODE_ENV = 'production';
        process.env.PORT = 0;
        process.env.JWT_SECRET = 'test-production-jwt-secret-32-characters';
        process.env.ADMIN_API_KEY = 'test-production-admin-key-32-characters';
        process.env.CORS_ORIGIN = 'https://app.example.com';
        delete process.env.ALLOWED_HOSTS;

        jest.doMock('../../src/services/utils/logger', mockLogger);
        jest.doMock('../../src/services/database/connection', () => ({
            connectDB: jest.fn().mockResolvedValue(true),
            disconnectDB: jest.fn().mockResolvedValue(true),
            prisma: mockPrisma()
        }));
        jest.doMock('../../src/services/scheduler/updateScheduler', mockScheduler);
        jest.doMock('../../src/services/scheduler/aiSummaryScheduler', mockScheduler);
        jest.doMock('../../src/services/analytics', () => ({
            initialize: jest.fn(),
            shutdown: jest.fn(),
            recordSearch: jest.fn(),
            recordView: jest.fn()
        }));
        jest.doMock('../../src/services/utils/securityConfig', () => ({
            getSecretIssue: jest.fn(() => null),
            validateRuntimeSecrets: jest.fn()
        }));
    });

    afterEach(() => {
        process.env.NODE_ENV = originalNodeEnv;
        if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = originalJwtSecret;
        if (originalAdminApiKey === undefined) delete process.env.ADMIN_API_KEY;
        else process.env.ADMIN_API_KEY = originalAdminApiKey;
        if (originalCorsOrigin === undefined) delete process.env.CORS_ORIGIN;
        else process.env.CORS_ORIGIN = originalCorsOrigin;
        if (originalAllowedHosts === undefined) delete process.env.ALLOWED_HOSTS;
        else process.env.ALLOWED_HOSTS = originalAllowedHosts;
        jest.restoreAllMocks();
        jest.resetModules();
        jest.clearAllMocks();
    });

    it('returns 404 for unknown production API routes instead of leaving the request open', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .get('/api/definitely-missing')
            .expect(404);

        expect(res.body.success).toBe(false);
        expect(res.body.error.message).toContain('Not Found');
    });

    it('rejects cross-site browser state-changing requests before auth routes run', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .post('/api/auth/logout')
            .set('Sec-Fetch-Site', 'cross-site')
            .expect(403);

        expect(res.body.success).toBe(false);
        expect(res.body.error.message).toContain('Cross-site');
    });

    it('rejects same-site state-changing browser requests without an allowed origin', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .post('/api/auth/logout')
            .set('Sec-Fetch-Site', 'same-site')
            .expect(403);

        expect(res.body.success).toBe(false);
        expect(res.body.error.message).toContain('Same-site');
        expect(res.headers.vary).toContain('Sec-Fetch-Site');
        expect(res.headers.vary).toContain('Origin');
    });

    it('prevents browser and proxy caching for authenticated profile responses', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .get('/api/auth/me')
            .expect(401);

        expect(res.headers['cache-control']).toContain('no-store');
        expect(res.headers['cache-control']).toContain('private');
        expect(res.headers.pragma).toBe('no-cache');
        expect(res.headers.expires).toBe('0');
        expect(res.headers['surrogate-control']).toBe('no-store');
        expect(res.headers.vary).toContain('Authorization');
        expect(res.headers.vary).toContain('Cookie');
    });

    it('prevents caching for admin API failures before admin details are checked', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .post('/api/stocks/admin/cleanup')
            .send({})
            .expect(401);

        expect(res.headers['cache-control']).toContain('no-store');
        expect(res.headers['surrogate-control']).toBe('no-store');
        expect(res.headers.vary).toContain('Authorization');
        expect(res.headers.vary).toContain('Cookie');
    });

    it('rejects duplicate API query parameters before route-specific parsing', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .get('/api/stocks?limit=10&limit=20')
            .expect(400);

        expect(res.body.error.message).toBe('Duplicate query parameter: limit');
    });

    it('rejects bracketed query keys before they become nested objects', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .get('/api/stocks?sortBy%5Bfield%5D=symbol')
            .expect(400);

        expect(res.body.error.message).toBe('Invalid query parameter: sortBy[field]');
    });

    it('rejects prototype pollution shaped JSON before auth routes run', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .post('/api/auth/login')
            .set('Content-Type', 'application/json')
            .send('{"__proto__":{"role":"admin"},"email":"person@example.com","password":"StrongPass123"}')
            .expect(400);

        expect(res.body.error.message).toBe('Invalid JSON body property: __proto__');
    });

    it('rejects top-level JSON arrays before API route handling', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .post('/api/auth/logout')
            .set('Content-Type', 'application/json')
            .send('["unexpected"]')
            .expect(400);

        expect(res.body.error.message).toBe('JSON body must be an object');
    });

    it('does not accept legacy unprefixed refresh cookies in production', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .post('/api/auth/refresh')
            .set('Cookie', ['refreshToken=legacy-token'])
            .expect(401);

        expect(res.body.error.message).toBe('No refresh token');
    });

    it('keeps anonymous public health responses cache-neutral', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .get('/api/health');

        expect(res.status).toBeGreaterThanOrEqual(200);
        expect(res.status).toBeLessThan(600);
        expect(res.headers['cache-control']).toBeUndefined();
        expect(res.headers['surrogate-control']).toBeUndefined();
    });

    it('rejects form-encoded API bodies before they reach JSON routes', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .post('/api/auth/login')
            .type('form')
            .send({ email: 'person@example.com', password: 'StrongPass123' })
            .expect(415);

        expect(res.body.success).toBe(false);
        expect(res.body.error.message).toContain('application/json');
    });

    it.each([
        ['HEAD', '/api/stocks/TEST'],
        ['TRACE', '/api/health']
    ])('rejects unsupported API method %s before route handling', async (method, path) => {
        const app = require('../../src/server');

        const res = await request(app)
            [method.toLowerCase()](path)
            .expect(405);

        expect(res.headers.allow).toBe('GET, POST, PUT, DELETE, OPTIONS');
        if (method !== 'HEAD') {
            expect(res.body.error.message).toBe('HTTP method not allowed for API routes');
        }
    });

    it('rejects Host override headers before API routes run', async () => {
        const app = require('../../src/server');

        const res = await request(app)
            .get('/api/health')
            .set('X-Forwarded-Host', 'attacker.example')
            .expect(400);

        expect(res.body.success).toBe(false);
        expect(res.body.error.message).toContain('Host override');
    });

    it('rejects unknown production hosts when ALLOWED_HOSTS is configured', async () => {
        process.env.ALLOWED_HOSTS = 'app.example.com';
        const app = require('../../src/server');

        const res = await request(app)
            .get('/api/health')
            .set('Host', 'attacker.example')
            .expect(400);

        expect(res.body.success).toBe(false);
        expect(res.body.error.message).toContain('Host is not allowed');
    });

    it.each([
        '/.env',
        '/package.json',
        '/assets/app.js.map',
        '/..%2fbackend/.env'
    ])('returns 404 for sensitive frontend static probe %s', async (probePath) => {
        const app = require('../../src/server');

        const res = await request(app)
            .get(probePath)
            .expect(404);

        expect(res.text).toBe('Not Found');
    });

    it('still serves the SPA shell for normal production frontend routes', async () => {
        const expressForSpy = require('express');
        const sendFileSpy = jest.spyOn(expressForSpy.response, 'sendFile')
            .mockImplementation(function sendMock(filePath) {
                return this.status(200).type('html').send(`<html>${filePath}</html>`);
            });

        const app = require('../../src/server');

        const res = await request(app)
            .get('/stock/NABIL')
            .expect(200);

        expect(sendFileSpy).toHaveBeenCalledWith(expect.stringContaining('index.html'));
        expect(res.headers['cache-control']).toBe('no-cache');
        expect(res.text).toContain('index.html');
    });

    it('serves hashed frontend assets with long immutable maxAge', async () => {
        const assetsDir = path.resolve(__dirname, '../../../frontend/dist/assets');
        const assetFiles = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
        const jsAsset = assetFiles.find((file) => file.endsWith('.js'));
        if (!jsAsset) {
            return;
        }

        const app = require('../../src/server');
        const res = await request(app)
            .get(`/assets/${jsAsset}`)
            .set('Accept-Encoding', 'gzip')
            .expect(200);

        expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(res.headers['content-encoding']).toBe('gzip');
    });

    it('keeps public read endpoints cacheable with Cookie present and revalidates 304 + gzip', async () => {
        const largeStockList = Array.from({ length: 12 }, (_, index) => ({
            ...global.testUtils.mockStock,
            symbol: `TEST${index}`,
            companyName: `Test Company Limited ${index}`
        }));

        jest.doMock('../../src/services/database/stockOperations', () => ({
            getAllStocks: jest.fn().mockResolvedValue(largeStockList),
            getStockCount: jest.fn().mockResolvedValue(largeStockList.length)
        }));
        jest.doMock('../../src/services/database/marketOperations', () => ({
            getLatestMarketSummary: jest.fn().mockResolvedValue(global.testUtils.mockMarketSummary),
            getCumulativeMarketChanges: jest.fn().mockResolvedValue({ '1W': 1.2 })
        }));
        jest.doMock('../../src/services/database/ipoOperations', () => ({
            getAllIPOs: jest.fn().mockResolvedValue([global.testUtils.mockIPO]),
            getIPOCounts: jest.fn().mockResolvedValue({ open: 1, total: 1 })
        }));

        const app = require('../../src/server');
        const authCookie = '__Host-refreshToken=test-refresh-cookie';

        const stocksRes = await request(app)
            .get('/api/stocks')
            .set('Cookie', authCookie)
            .set('Accept-Encoding', 'gzip')
            .expect(200);

        expect(stocksRes.headers['cache-control']).toBe('public, max-age=30');
        expect(stocksRes.headers['cache-control']).not.toContain('no-store');
        expect(stocksRes.headers['content-encoding']).toBe('gzip');
        expect(stocksRes.headers.etag).toBeDefined();

        const revalidatedRes = await request(app)
            .get('/api/stocks')
            .set('Cookie', authCookie)
            .set('If-None-Match', stocksRes.headers.etag)
            .expect(304);

        expect(revalidatedRes.headers['cache-control']).toBe('public, max-age=30');

        const summaryRes = await request(app)
            .get('/api/market-summary')
            .set('Cookie', authCookie)
            .expect(200);
        expect(summaryRes.headers['cache-control']).toBe('public, max-age=30');

        const iposRes = await request(app)
            .get('/api/ipos')
            .set('Cookie', authCookie)
            .expect(200);
        expect(iposRes.headers['cache-control']).toBe('public, max-age=30');

        const sensitiveAdminRes = await request(app)
            .get('/api/health/extended')
            .set('Cookie', authCookie)
            .expect(401);
        expect(sensitiveAdminRes.headers['cache-control']).toContain('no-store');
    });

    it('does not compress SSE stream responses on /api/stream', async () => {
        const app = require('../../src/server');
        let streamChunk = '';

        const res = await request(app)
            .get('/api/stream')
            .set('Accept-Encoding', 'gzip')
            .buffer(false)
            .parse((response, callback) => {
                response.once('data', (chunk) => {
                    streamChunk = chunk.toString('utf8');
                    response.destroy();
                    callback(null, streamChunk);
                });
            })
            .expect(200);

        expect(res.headers['content-type']).toContain('text/event-stream');
        expect(res.headers['content-encoding']).toBeUndefined();
        expect(res.headers['cache-control']).toBe('no-cache');
        expect(streamChunk).toContain('"type":"connected"');
    });
});
