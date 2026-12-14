/**
 * API Fetchers
 * Individual API source fetching logic extracted from proxyFetcher
 */

const axios = require('axios');
const https = require('https');
const logger = require('../utils/logger');
const { TIMEOUT, HEADERS } = require('./proxyConfig');
const { transformNepAlphaStock, transformMarketSummary, transformStock } = require('./apiTransformers');

// Shared Keep-Alive Agent for performance
const httpsAgent = new https.Agent({ keepAlive: true });

/**
 * Create axios instance with standard config
 * @param {string} baseURL - Base URL for the client
 * @param {Object} customHeaders - Optional custom headers
 * @returns {AxiosInstance} Configured axios instance
 */
const createClient = (baseURL, customHeaders = {}) => axios.create({
    baseURL,
    timeout: TIMEOUT,
    maxRedirects: 0,
    httpsAgent,
    headers: { ...HEADERS.default, ...customHeaders }
});

/**
 * Extract array of securities from different possible response structures
 * @param {Object} data - The API response data
 * @returns {Array|null} Array of securities or null
 */
const extractSecuritiesArray = (data) => {
    let securities = data;
    if (securities.data) securities = securities.data;
    if (securities.securities) securities = securities.securities;
    if (securities.stocks) securities = securities.stocks;
    return Array.isArray(securities) ? securities : null;
};

/**
 * Fetch from NepAlpha API - Primary NEPSE data source
 * @returns {Promise<Object|null>} Standardized data or null
 */
const fetchFromNepAlpha = async () => {
    try {
        const client = axios.create({
            timeout: TIMEOUT,
            maxRedirects: 0,
            headers: HEADERS.nepAlpha
        });

        const response = await client.get('https://nepalstock.com.np/api/nots/nepse-data/today-price');

        if (response.data && Array.isArray(response.data)) {
            const stocks = response.data.map(transformNepAlphaStock);
            return {
                stocks,
                ipos: [],
                marketSummary: null,
                source: 'nepalpha',
                timestamp: new Date().toISOString()
            };
        }
    } catch (error) {
        logger.debug(`NepAlpha fetch failed: ${error.message}`);
    }
    return null;
};

/**
 * Fetch market summary from a specific source
 * @param {AxiosInstance} client - Configured axios client
 * @param {Object} source - Source configuration object
 * @returns {Promise<Object|null>} Market summary or null
 */
const fetchMarketSummaryFromSource = async (client, source) => {
    try {
        const response = await client.get(source.marketEndpoint);
        if (response.data) {
            return transformMarketSummary(response.data);
        }
    } catch (error) {
        logger.debug(`Market summary fetch from ${source.name} failed: ${error.message}`);
    }
    return null;
};

/**
 * Fetch stocks from a specific source
 * @param {AxiosInstance} client - Configured axios client
 * @param {Object} source - Source configuration object
 * @returns {Promise<Array>} Array of transformed stocks
 */
const fetchStocksFromSource = async (client, source) => {
    try {
        const response = await client.get(source.stocksEndpoint);

        if (response.data) {
            const securities = extractSecuritiesArray(response.data);
            if (securities && securities.length > 0) {
                return securities.map(transformStock);
            }
        }
    } catch (error) {
        logger.debug(`Stocks fetch from ${source.name} failed: ${error.message}`);
    }
    return [];
};

const NPT_OFFSET_MS = 5.75 * 60 * 60 * 1000; // GMT+5:45

const toNptDateString = (value) => {
    if (value instanceof Date) {
        return Number.isNaN(value.getTime())
            ? null
            : new Date(value.getTime() + NPT_OFFSET_MS).toISOString().split('T')[0];
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
            return trimmed;
        }
        const parsed = new Date(trimmed);
        return Number.isNaN(parsed.getTime())
            ? null
            : new Date(parsed.getTime() + NPT_OFFSET_MS).toISOString().split('T')[0];
    }
    return null;
};

/**
 * Check if data is stale (not from today in Nepal Time)
 * @param {Object} marketData - Market data with timestamp
 * @param {Date} [now=new Date()] - Reference time for comparison
 * @returns {boolean} True if data is stale
 */
const isStaleData = (marketData, now = new Date()) => {
    if (!marketData || !marketData.timestamp) return false;

    const sourceDate = toNptDateString(marketData.timestamp);
    const nptDate = toNptDateString(now);
    if (!sourceDate || !nptDate) return false;

    return sourceDate !== nptDate;
};

module.exports = {
    createClient,
    fetchFromNepAlpha,
    fetchMarketSummaryFromSource,
    fetchStocksFromSource,
    isStaleData
};
