/**
 * Library Fetcher Configuration
 * Centralized configuration for NEPSE library-based data fetching
 */

/** Parse an integer env override, falling back when unset or invalid */
const envInt = (name, fallback) => {
    const value = parseInt(process.env[name], 10);
    return Number.isFinite(value) ? value : fallback;
};

// Request configuration
const MAX_RETRIES = 3;
const RETRY_DELAY = 1000;
const CONCURRENCY_LIMIT = Math.max(1, envInt('NEPSE_CONCURRENCY_LIMIT', 12));
const KEEP_ALIVE_MAX_SOCKETS = Math.max(CONCURRENCY_LIMIT, envInt('NEPSE_MAX_SOCKETS', 24));
const TIMEOUT = 8000;
const OHLC_ENRICH_INTERVAL = parseInt(process.env.NEPSE_OHLC_ENRICH_INTERVAL_MS) || 5 * 60 * 1000;
const OHLC_BATCH_DELAY_MS = envInt('NEPSE_OHLC_BATCH_DELAY_MS', 300);
const MISSING_BATCH_DELAY_MS = envInt('NEPSE_MISSING_BATCH_DELAY_MS', 500);
const COMPANY_LIST_TTL_MS = Math.max(60 * 1000, envInt('NEPSE_COMPANY_LIST_TTL_MS', 30 * 60 * 1000));

// Sector ID mapping from NEPSE API
const SECTOR_IDS = {
    // 58: 'NEPSE Index', // Removed to prevent it being used as a stock sector
    57: 'Sensitive Index',
    51: 'Commercial Banks',
    52: 'Hotels And Tourism',
    53: 'Others',
    54: 'Hydro Power',
    55: 'Development Banks',
    56: 'Manufacturing And Processing',
    59: 'Non Life Insurance',
    60: 'Finance',
    61: 'Trading',
    64: 'Microfinance',
    65: 'Life Insurance',
    66: 'Mutual Fund',
    67: 'Investment'
};

// All sector IDs to fetch (58 = NEPSE Index contains all stocks)
const ALL_SECTORS = [58];

// Index IDs for market summary
const INDEX_IDS = {
    NEPSE: 58,
    SENSITIVE: 57,
    FLOAT: 62,
    SENSITIVE_FLOAT: 63,
    BANKING: 51,
    HOTELS: 52,
    HYDROPOWER: 54,
    DEVELOPMENT_BANKS: 55,
    MANUFACTURING: 56,
    NON_LIFE_INSURANCE: 59,
    FINANCE: 60,
    TRADING: 61,
    MICROFINANCE: 64,
    LIFE_INSURANCE: 65,
    MUTUAL_FUND: 66,
    INVESTMENT: 67
};

module.exports = {
    MAX_RETRIES,
    RETRY_DELAY,
    CONCURRENCY_LIMIT,
    KEEP_ALIVE_MAX_SOCKETS,
    OHLC_ENRICH_INTERVAL,
    OHLC_BATCH_DELAY_MS,
    MISSING_BATCH_DELAY_MS,
    COMPANY_LIST_TTL_MS,
    TIMEOUT,
    SECTOR_IDS,
    ALL_SECTORS,
    INDEX_IDS
};
