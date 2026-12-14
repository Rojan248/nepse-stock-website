const API_PREFIX = '/api';
const SENSITIVE_API_PREFIXES = [
    '/api/auth',
    '/api/watchlists',
    '/api/portfolios',
    '/api/alerts',
    '/api/watchdog',
    '/api/ai-summaries/admin',
    '/api/stocks/admin',
    '/api/health/extended',
    '/api/scheduler-status',
    '/api/time-sync-status',
    '/api/force-update',
    '/api/sync-from-web',
    '/api/scrape-live'
];

const NO_STORE_VALUE = 'no-store, no-cache, must-revalidate, private, max-age=0, s-maxage=0';
const PUBLIC_CACHE_MAX_AGE_SECONDS = 30;

const getRequestPath = (req) => {
    const originalUrl = req.originalUrl || req.url || '';
    return originalUrl.split('?')[0];
};

const isApiRequest = (req) => {
    const path = getRequestPath(req);
    return path === API_PREFIX || path.startsWith(`${API_PREFIX}/`);
};

const isSensitiveApiRequest = (req) => {
    const path = getRequestPath(req);
    return SENSITIVE_API_PREFIXES.some((prefix) => (
        path === prefix || path.startsWith(`${prefix}/`)
    ));
};

const setNoStoreHeaders = (res) => {
    res.set('Cache-Control', NO_STORE_VALUE);
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.set('Surrogate-Control', 'no-store');
    res.vary('Authorization');
    res.vary('Cookie');
};

const sensitiveApiCacheGuard = (req, res, next) => {
    if (isApiRequest(req) && isSensitiveApiRequest(req)) {
        setNoStoreHeaders(res);
    }

    next();
};

/**
 * Apply short public Cache-Control headers on successful/304 public GET responses
 * without overwriting sensitive no-store headers or caching error responses.
 */
const publicReadCache = (maxAgeSeconds = PUBLIC_CACHE_MAX_AGE_SECONDS) => (req, res, next) => {
    if (req.method !== 'GET' || isSensitiveApiRequest(req)) {
        return next();
    }

    const originalWriteHead = res.writeHead;
    res.writeHead = function writeHeadWithPublicCache(statusCode, ...rest) {
        const code = typeof statusCode === 'number' ? statusCode : res.statusCode;
        const isCacheableStatus = (code >= 200 && code < 300) || code === 304;
        const explicitHeaders = rest.find(
            (arg) => arg && typeof arg === 'object' && !Array.isArray(arg)
        );
        const hasExplicitCacheControl = explicitHeaders
            && Object.keys(explicitHeaders).some((key) => key.toLowerCase() === 'cache-control');

        if (isCacheableStatus && !res.getHeader('Cache-Control') && !hasExplicitCacheControl) {
            res.setHeader('Cache-Control', `public, max-age=${maxAgeSeconds}`);
        }

        return originalWriteHead.apply(this, [statusCode, ...rest]);
    };

    return next();
};

module.exports = {
    NO_STORE_VALUE,
    PUBLIC_CACHE_MAX_AGE_SECONDS,
    isSensitiveApiRequest,
    publicReadCache,
    sensitiveApiCacheGuard,
    setNoStoreHeaders
};
