/**
 * Shared NEPSE Host Rate Limiter
 * Host-wide pacing, concurrency cap, and a shared 429 cooldown for every
 * NEPSE request path (library fetcher, missing securities, market summary,
 * depth, historical data). Legitimate pacing only: no IP masking, no proxy
 * rotation, no limit bypasses.
 */

/** Parse an integer env override, falling back when unset or invalid */
const envInt = (name, fallback) => {
    const value = parseInt(process.env[name], 10);
    return Number.isFinite(value) ? value : fallback;
};

// Minimum spacing between request starts (ms); jitter spreads bursts.
const MIN_REQUEST_INTERVAL_MS = Math.max(0, envInt('NEPSE_MIN_REQUEST_INTERVAL_MS', 80));
const JITTER_RATIO = 0.25;
// Host-wide in-flight request cap shared by all NEPSE request paths.
const CONCURRENCY_LIMIT = Math.max(1, envInt('NEPSE_CONCURRENCY_LIMIT', 6));
// Shared 429 cooldown: Retry-After wins, exponential backoff otherwise.
const DEFAULT_COOLDOWN_MS = Math.max(0, envInt('NEPSE_RATE_COOLDOWN_MS', 2000));
const MAX_COOLDOWN_MS = Math.max(DEFAULT_COOLDOWN_MS, envInt('NEPSE_MAX_COOLDOWN_MS', 30000));

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

let nextAllowedAt = 0;
let cooldownUntil = 0;
let activeRequests = 0;
let rateLimitHits = 0;
const slotWaiters = [];

/** Parse a Retry-After header (delta seconds or HTTP date) into ms */
const parseRetryAfterMs = (error) => {
    let header = error?.response?.headers?.['retry-after'];
    if (Array.isArray(header)) header = header[0];
    if (header === undefined || header === null || header === '') return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(seconds * 1000, MAX_COOLDOWN_MS);
    }
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs)) {
        return Math.min(Math.max(0, dateMs - Date.now()), MAX_COOLDOWN_MS);
    }
    return null;
};

/** Pacing slot interval with jitter so parallel starts never align */
const computeSlotInterval = () => {
    if (MIN_REQUEST_INTERVAL_MS <= 0) return 0;
    const jitter = Math.round(MIN_REQUEST_INTERVAL_MS * JITTER_RATIO * Math.random());
    return MIN_REQUEST_INTERVAL_MS + jitter;
};

/** FIFO semaphore capped at CONCURRENCY_LIMIT in-flight requests */
const acquireSlot = async () => {
    while (activeRequests >= CONCURRENCY_LIMIT) {
        await new Promise(resolve => slotWaiters.push(resolve));
    }
    activeRequests += 1;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        activeRequests -= 1;
        const next = slotWaiters.shift();
        if (next) next();
    };
};

/** Block until the host-wide 429 cooldown expires */
const waitWhileCoolingDown = async () => {
    let remaining = cooldownUntil - Date.now();
    while (remaining > 0) {
        await sleep(remaining);
        remaining = cooldownUntil - Date.now();
    }
};

/** Claim the next pacing slot (min interval + jitter between request starts).
 * Reserves the slot synchronously so parallel claims queue instead of racing. */
const claimPacingSlot = async () => {
    const startAt = Math.max(nextAllowedAt, Date.now());
    nextAllowedAt = startAt + computeSlotInterval();
    const waitMs = startAt - Date.now();
    if (waitMs > 0) await sleep(waitMs);
};

/**
 * Reserve a host-wide slot for one NEPSE request.
 * Respects the shared 429 cooldown, the concurrency cap, and minimum pacing.
 * @returns {Promise<Function>} Release callback; call once the request settles.
 */
const schedule = async () => {
    await waitWhileCoolingDown();
    const releaseSlot = await acquireSlot();
    try {
        await claimPacingSlot();
    } catch (error) {
        releaseSlot();
        throw error;
    }
    return releaseSlot;
};

/** Run fn under a scheduled host-wide slot */
const runScheduled = async (fn) => {
    const release = await schedule();
    try {
        return await fn();
    } finally {
        release();
    }
};

/**
 * Mark a host-wide cooldown after a 429 response.
 * Retry-After (seconds or HTTP date) wins; otherwise exponential backoff.
 */
const noteRateLimitError = (error, attempt = 0) => {
    rateLimitHits += 1;
    const retryAfterMs = parseRetryAfterMs(error);
    const backoffMs = Math.min(DEFAULT_COOLDOWN_MS * 2 ** attempt, MAX_COOLDOWN_MS);
    const cooldownMs = retryAfterMs !== null ? retryAfterMs : backoffMs;
    cooldownUntil = Math.max(cooldownUntil, Date.now() + cooldownMs);
};

const isCoolingDown = () => cooldownUntil > Date.now();

const cooldownRemainingMs = () => Math.max(0, cooldownUntil - Date.now());

const getStats = () => ({
    activeRequests,
    queuedRequests: slotWaiters.length,
    concurrencyLimit: CONCURRENCY_LIMIT,
    minRequestIntervalMs: MIN_REQUEST_INTERVAL_MS,
    cooldownRemainingMs: cooldownRemainingMs(),
    rateLimitHits
});

/** Reset all limiter state (for tests) */
const resetLimiter = () => {
    nextAllowedAt = 0;
    cooldownUntil = 0;
    activeRequests = 0;
    rateLimitHits = 0;
    slotWaiters.length = 0;
};

module.exports = {
    schedule,
    runScheduled,
    noteRateLimitError,
    parseRetryAfterMs,
    isCoolingDown,
    cooldownRemainingMs,
    getStats,
    resetLimiter,
    CONFIG: {
        MIN_REQUEST_INTERVAL_MS,
        CONCURRENCY_LIMIT,
        DEFAULT_COOLDOWN_MS,
        MAX_COOLDOWN_MS,
        JITTER_RATIO
    }
};