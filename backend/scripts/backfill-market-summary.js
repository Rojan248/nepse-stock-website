/**
 * Backfill daily NEPSE index history into MarketSummary.
 *
 * Source: https://nepsedata.com/processed_data.json
 * Available fields: date, NEPSE index close, market capitalization, turnover.
 * Point and percent changes are computed from the previous trading row.
 */

require('dotenv').config();

const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const { log, error, printJson } = require('./scriptUtils');

const prisma = new PrismaClient();
const SOURCE_URL = 'https://nepsedata.com/processed_data.json';
const HOME_URL = 'https://nepsedata.com/';
const ARGS = process.argv.slice(2);
const DRY_RUN = ARGS.includes('--dry-run');

function getArgValue(name) {
    const idx = ARGS.indexOf(name);
    return idx === -1 ? null : ARGS[idx + 1];
}

const FROM = getArgValue('--from');
const TO = getArgValue('--to');

function parseNumber(value) {
    if (value == null || value === '') return null;
    const parsed = Number(String(value).replace(/,/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
}

function parseBusinessDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return null;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isNaN(date.getTime()) ? null : date;
}

function dayRange(date) {
    const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 1);
    return { start, end };
}

function isWithinRequestedRange(date) {
    const day = date.toISOString().slice(0, 10);
    if (FROM && day < FROM) return false;
    if (TO && day > TO) return false;
    return true;
}

function parseMarketSummaryCandidate(row) {
    return {
        date: parseBusinessDate(row.time || row.ad_short),
        indexValue: parseNumber(row.val_index),
        totalTurnover: parseNumber(row.turnover)
    };
}

function isValidMarketSummaryCandidate(row) {
    return row.date && row.indexValue && row.indexValue > 0;
}

function getIndexMovement(row, previous) {
    if (!previous?.indexValue) {
        return { indexChange: null, indexChangePercent: null };
    }

    const indexChange = row.indexValue - previous.indexValue;
    return {
        indexChange: Number(indexChange.toFixed(2)),
        indexChangePercent: Number(((indexChange / previous.indexValue) * 100).toFixed(2))
    };
}

function toStoredMarketSummaryRow(row, previous) {
    return {
        indexValue: row.indexValue,
        ...getIndexMovement(row, previous),
        totalTurnover: row.totalTurnover,
        timestamp: row.date
    };
}

function toMarketSummaryRows(rawRows) {
    const sorted = rawRows
        .map(parseMarketSummaryCandidate)
        .filter(isValidMarketSummaryCandidate)
        .filter(row => isWithinRequestedRange(row.date))
        .sort((a, b) => a.date - b.date);

    return sorted.map((row, idx) => toStoredMarketSummaryRow(row, sorted[idx - 1]));
}

async function fetchRawRows() {
    try {
        const response = await axios.get(SOURCE_URL, {
            timeout: 30000,
            headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
        });
        if (Array.isArray(response.data)) return { data: response.data, source: SOURCE_URL };
        log('processed_data.json did not return an array; falling back to homepage embed');
    } catch (err) {
        log(`processed_data.json unavailable (${err.response?.status || err.message}); falling back to homepage embed`);
    }

    const response = await axios.get(HOME_URL, {
        timeout: 30000,
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html' }
    });
    const match = String(response.data).match(/let rawData = (\[[\s\S]*?\]);\s*window\.rawDataIsPartial/);
    if (!match) throw new Error('No embedded rawData found on nepsedata homepage');

    return { data: JSON.parse(match[1]), source: HOME_URL };
}

async function storeDailySummaries(rows, stats) {
    // Prefetch every existing row for the whole range in one indexed query
    // instead of one lookup per day, then write new days in a single
    // createMany and refresh existing days in one transaction.
    const { end } = dayRange(rows[rows.length - 1].timestamp);
    const existingRows = await prisma.marketSummary.findMany({
        where: { timestamp: { gte: rows[0].timestamp, lt: end } },
        orderBy: { id: 'asc' },
        select: { id: true, timestamp: true }
    });

    const existingByDay = new Map();
    for (const row of existingRows) {
        const day = row.timestamp.toISOString().slice(0, 10);
        if (!existingByDay.has(day)) existingByDay.set(day, []);
        existingByDay.get(day).push(row.id);
    }

    const creates = [];
    const updateOps = [];

    for (const row of rows) {
        const day = row.timestamp.toISOString().slice(0, 10);
        const existingIds = existingByDay.get(day);
        if (!existingIds || existingIds.length === 0) {
            creates.push(row);
            continue;
        }

        updateOps.push(prisma.marketSummary.update({ where: { id: existingIds[0] }, data: row }));
        stats.updated++;
        if (existingIds.length > 1) {
            updateOps.push(prisma.marketSummary.deleteMany({ where: { id: { in: existingIds.slice(1) } } }));
            stats.deduped += existingIds.length - 1;
        }
    }

    if (creates.length > 0) {
        await prisma.marketSummary.createMany({ data: creates });
        stats.created += creates.length;
    }
    if (updateOps.length > 0) {
        await prisma.$transaction(updateOps);
    }
}

async function main() {
    log(`Fetching daily NEPSE index history from ${SOURCE_URL} (homepage embed as fallback)`);
    const { data: rawRows, source } = await fetchRawRows();

    if (!Array.isArray(rawRows)) {
        throw new Error('Source did not return an array');
    }

    const rows = toMarketSummaryRows(rawRows);
    if (rows.length === 0) {
        throw new Error('No valid market summary rows parsed from source');
    }

    const stats = { parsed: rows.length, created: 0, updated: 0, deduped: 0 };
    if (!DRY_RUN) await storeDailySummaries(rows, stats);

    printJson({
        source,
        dryRun: DRY_RUN,
        first: rows[0].timestamp.toISOString().slice(0, 10),
        last: rows[rows.length - 1].timestamp.toISOString().slice(0, 10),
        ...stats
    });
}

main()
    .catch((err) => {
        error(err.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
