/**
 * OHLC enrichment benchmark.
 * Forces enrichment on every call (interval=1ms) so we measure the real cost,
 * captures the enrichment log line, and reports total fetchData timing.
 *
 * Usage:
 *   node bench-ohlc.js
 *   NEPSE_CONCURRENCY_LIMIT=15 NEPSE_OHLC_BATCH_DELAY_MS=0 node bench-ohlc.js
 */
process.env.NEPSE_OHLC_ENRICH_INTERVAL_MS = '1'; // force enrichment each run
const logger = require('./src/services/utils/logger');
const libraryFetcher = require('./src/services/scrapers/libraryFetcher');
const { CONCURRENCY_LIMIT, OHLC_BATCH_DELAY_MS, MISSING_BATCH_DELAY_MS } = require('./src/services/scrapers/libraryConfig');

const captured = [];
const origInfo = logger.info.bind(logger);
logger.info = (msg, ...args) => {
    if (typeof msg === 'string' && (msg.includes('OHLC Enrichment') || msg.includes('Found') || msg.includes('Filtered'))) {
        captured.push(msg);
    }
    return origInfo(msg, ...args);
};

const parseEnrich = (lines) => {
    const start = lines.find((m) => m.includes('Fetching detail for'));
    const done = lines.find((m) => m.includes('Enriched'));
    const nMatch = start && start.match(/for (\d+) traded/);
    const eMatch = done && done.match(/Enriched (\d+)\/(\d+) stocks in (\d+)ms/);
    return {
        traded: nMatch ? Number(nMatch[1]) : null,
        enriched: eMatch ? Number(eMatch[1]) : null,
        total: eMatch ? Number(eMatch[2]) : null,
        enrichMs: eMatch ? Number(eMatch[3]) : null,
    };
};

(async () => {
    const t0 = Date.now();
    const ok = await libraryFetcher.initializeLibrary();
    const initMs = Date.now() - t0;
    if (!ok) {
        console.log(JSON.stringify({ error: 'init failed', initMs }));
        process.exit(1);
    }

    const t1 = Date.now();
    const data = await libraryFetcher.fetchData();
    const fetchMs = Date.now() - t1;

    const enrich = parseEnrich(captured);
    console.log(JSON.stringify({
        config: { CONCURRENCY_LIMIT, OHLC_BATCH_DELAY_MS, MISSING_BATCH_DELAY_MS },
        initMs,
        fetchMs,
        stocks: data && data.stocks ? data.stocks.length : 0,
        ...enrich,
    }, null, 2));
    process.exit(0);
})().catch((err) => {
    console.log(JSON.stringify({ error: err.message }));
    process.exit(1);
});