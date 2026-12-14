const axios = require('axios');
const logger = require('../utils/logger');
const https = require('https');
const http = require('http');

/**
 * Custom NEPSE Scraper - Tier 3 Fallback
 * 
 * STRATEGY:
 * 1. Try NEPSE's public API endpoints (Today's Price) with browser headers.
 * 2. Try Merolagani JSON API.
 * 3. Last Resort: Merolagani DOM Scraper (HTML parsing).
 * 
 * Removed: Simulation/Mock logic. This file now only provides REAL data.
 */

const NEPSE_BASE_URL = 'https://nepalstock.com.np';
const TIMEOUT = 8000;

// Browser-like headers to bypass basic WAF checks
const BROWSER_HEADERS = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Connection': 'keep-alive',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer': 'https://nepalstock.com.np/',
    'Origin': 'https://nepalstock.com.np'
};

const nepseClient = axios.create({
    baseURL: NEPSE_BASE_URL,
    timeout: TIMEOUT,
    maxRedirects: 0,
    httpAgent: new http.Agent({ keepAlive: true }),
    httpsAgent: new https.Agent({ keepAlive: true }),
    headers: BROWSER_HEADERS
});

// ==================== Shared Helpers ====================

const resolveFloat = (obj, fields) => {
    for (const f of fields) {
        const v = parseFloat(obj[f]);
        if (!isNaN(v) && v !== 0) return v;
    }
    return 0;
};

const resolveInt = (obj, fields) => {
    for (const f of fields) {
        let v = obj[f];
        if (typeof v === 'string') v = v.replace(/,/g, '');
        const n = parseInt(v, 10);
        if (!isNaN(n) && n !== 0) return n;
    }
    return 0;
};

const resolveStr = (obj, fields, fallback = '') => {
    for (const f of fields) {
        if (obj[f]) return obj[f].toString().trim();
    }
    return fallback;
};

const hasValidStockData = (result) =>
    result && result.stocks && result.stocks.length > 0;

/**
 * Main Fetch Function
 */
const fetchData = async () => {
    logger.info('Custom scraper (Tier 3) starting...');

    // Strategy 1: NEPSE Public Endpoints
    try {
        const publicData = await fetchFromNEPSEPublic();
        if (hasValidStockData(publicData)) {
            return publicData;
        }
    } catch (error) {
        logger.debug(`Custom scraper: NEPSE public API failed: ${error.message}`);
    }

    // Strategy 2: Merolagani API
    try {
        const altData = await fetchFromMerolaganiAPI();
        if (hasValidStockData(altData)) {
            return altData;
        }
    } catch (error) {
        logger.debug(`Custom scraper: Merolagani API failed: ${error.message}`);
    }

    // Strategy 3 (DOM Scraping) has been retired from the MVP completely.

    logger.warn('Custom scraper: All Tier 3 sources failed.');
    return null;
};

/**
 * Fetch from NEPSE public endpoints
 */
const fetchFromNEPSEPublic = async () => {
    const endpoint = '/api/nots/nepse-data/today-price';
    try {
        const response = await nepseClient.get(endpoint);
        let data = response.data;
        if (data.data) data = data.data;
        if (data.content) data = data.content;

        if (Array.isArray(data) && data.length > 0) {
            logger.info(`✓ Custom scraper: Got ${data.length} stocks from NEPSE public API`);
            return {
                stocks: data.map(transformNEPSEStock),
                source: 'nepse-public',
                timestamp: new Date().toISOString()
            };
        }
    } catch (error) {
        throw error;
    }
    return null;
};

const transformNEPSEStock = (item) => {
    const ltp = resolveFloat(item, ['lastTradedPrice', 'closePrice', 'ltp']);
    const prevClose = resolveFloat(item, ['previousClose', 'previousDayClosePrice']);
    const change = parseFloat(item.pointChange) || (ltp - prevClose) || 0;
    const cp = parseFloat(item.percentageChange) || (prevClose ? (change / prevClose * 100) : 0);

    return {
        symbol: resolveStr(item, ['symbol', 'securitySymbol']),
        companyName: resolveStr(item, ['securityName', 'companyName'], 'Unknown'),
        lastTradedPrice: ltp,
        previousClose: prevClose,
        change: Math.round(change * 100) / 100,
        percentageChange: Math.round(cp * 100) / 100,
        volume: resolveInt(item, ['totalTradedQuantity', 'volume']),
        turnover: resolveFloat(item, ['totalTradedValue', 'turnover']),
        lastUpdated: new Date().toISOString()
    };
};

const MEROLAGANI_LATEST_MARKET_URL = 'https://merolagani.com/LatestMarket.aspx';

const stripTags = (html) => String(html || '').replace(/<[^>]*>/g, '').trim();

const parseNumericCell = (text) => {
    const cleaned = String(text || '').replace(/,/g, '').trim();
    const parsed = parseFloat(cleaned);
    return Number.isFinite(parsed) ? parsed : 0;
};

const parseMerolaganiCompanyName = (anchorHtml, symbol) => {
    const titleMatch = anchorHtml.match(/title=['"]([^'"]+)['"]/i);
    if (!titleMatch) return symbol;
    const raw = titleMatch[1].trim();
    const prefix = `${symbol} (`;
    if (raw.startsWith(prefix) && raw.endsWith(')')) {
        return raw.slice(prefix.length, -1).trim() || symbol;
    }
    return raw;
};

const parseMerolaganiLatestMarketHtml = (html) => {
    if (typeof html !== 'string' || !html) return [];
    const rows = html.split(/<tr\b/i).slice(1);
    const stocks = [];
    const updatedAt = new Date().toISOString();

    for (const row of rows) {
        const symbolMatch = row.match(/href=['"]\/CompanyDetail\.aspx\?symbol=([A-Za-z0-9]+)['"][^>]*>([^<]+)<\/a>/i);
        if (!symbolMatch) continue;

        const symbol = symbolMatch[1].trim().toUpperCase();
        if (!symbol) continue;

        const tdMatches = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
        if (tdMatches.length < 7) continue;

        const ltp = parseNumericCell(stripTags(tdMatches[1][1]));
        if (ltp <= 0) continue;

        const percentageChange = parseNumericCell(stripTags(tdMatches[2][1]));
        const volume = Math.round(parseNumericCell(stripTags(tdMatches[6][1])));
        const divisor = 1 + percentageChange / 100;
        const previousClose = divisor > 0 ? Math.round((ltp / divisor) * 100) / 100 : ltp;
        const change = Math.round((ltp - previousClose) * 100) / 100;
        const companyName = parseMerolaganiCompanyName(tdMatches[0][1], symbol);

        stocks.push({
            symbol,
            companyName,
            lastTradedPrice: ltp,
            previousClose,
            change,
            percentageChange: Math.round(percentageChange * 100) / 100,
            volume,
            turnover: 0,
            lastUpdated: updatedAt
        });
    }

    return stocks;
};

/**
 * Fetch from Merolagani LatestMarket page
 */
const fetchFromMerolaganiAPI = async () => {
    const response = await axios.get(MEROLAGANI_LATEST_MARKET_URL, {
        timeout: TIMEOUT,
        maxRedirects: 0,
        headers: { 'User-Agent': BROWSER_HEADERS['User-Agent'] }
    });

    const stocks = parseMerolaganiLatestMarketHtml(response.data);
    if (stocks.length > 0) {
        logger.info(`✓ Custom scraper: Got ${stocks.length} stocks from Merolagani LatestMarket`);
        return {
            stocks,
            source: 'merolagani-market',
            timestamp: new Date().toISOString()
        };
    }
    return null;
};

module.exports = {
    fetchData,
    parseMerolaganiLatestMarketHtml
};
