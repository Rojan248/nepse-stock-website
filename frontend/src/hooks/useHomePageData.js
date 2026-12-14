import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import logger from '../utils/logger';
import { getMarketSummary, getSectors, getStocks } from '../services/api';

const FALLBACK_UPDATE_INTERVAL = 5 * 60000; // 5 minute fallback
const FETCH_PAGE_SIZE = 500;
const STREAM_URL = (import.meta.env.VITE_API_URL || '/api') + '/stream';

/** Fetch a single page of stocks from the API */
async function fetchPage(page) {
    const res = await getStocks(page, FETCH_PAGE_SIZE);
    return res?.stocks || res?.data || [];
}

/** Fetch ALL stocks by paginating through the API */
async function fetchAllStocks() {
    let all = [], page = 1, batch;
    do {
        batch = await fetchPage(page++);
        all = all.concat(batch);
    } while (batch.length >= FETCH_PAGE_SIZE);
    return all;
}

const isStreamUpdate = (event) => {
    try {
        return JSON.parse(event.data).type === 'update';
    } catch (e) {
        return false;
    }
};

const streamSubscribers = new Set();
let sharedEventSource = null;
let sharedFallbackInterval = null;

function notifyStreamSubscribers() {
    for (const refresh of [...streamSubscribers]) {
        refresh(false);
    }
}

function startSharedStream() {
    if (!sharedEventSource && typeof EventSource !== 'undefined') {
        sharedEventSource = new EventSource(STREAM_URL);
        sharedEventSource.onmessage = (event) => {
            if (isStreamUpdate(event)) notifyStreamSubscribers();
        };
    }
    if (!sharedFallbackInterval) {
        sharedFallbackInterval = setInterval(notifyStreamSubscribers, FALLBACK_UPDATE_INTERVAL);
    }
}

function stopSharedStream() {
    if (sharedEventSource) {
        sharedEventSource.close();
        sharedEventSource = null;
    }
    if (sharedFallbackInterval) {
        clearInterval(sharedFallbackInterval);
        sharedFallbackInterval = null;
    }
}

function subscribeToStream(refresh) {
    streamSubscribers.add(refresh);
    startSharedStream();
    return () => {
        streamSubscribers.delete(refresh);
        if (streamSubscribers.size === 0) {
            stopSharedStream();
        }
    };
}

function useStreamRefresh(refresh) {
    useEffect(() => subscribeToStream(refresh), [refresh]);
}

export function useMarketData() {
    const [marketSummary, setMarketSummary] = useState(null);
    const [sectors, setSectors] = useState([]);
    const [error, setError] = useState(null);
    const mountedRef = useRef(true);

    const fetchMarket = useCallback(async (isInitial = false) => {
        if (!mountedRef.current) return;
        try {
            const summaryPromise = getMarketSummary();
            const sectorsPromise = isInitial ? getSectors() : Promise.resolve(null);

            const [summary, sectorsData] = await Promise.all([summaryPromise, sectorsPromise]);

            if (!mountedRef.current) return;

            setMarketSummary(summary);
            if (sectorsData) setSectors(['all', ...sectorsData]);
            setError(null);
        } catch (err) {
            logger.error('Failed to fetch market data:', err);
            if (mountedRef.current) setError('Failed to update market data');
        }
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        fetchMarket(true);

        return () => {
            mountedRef.current = false;
        };
    }, [fetchMarket]);
    useStreamRefresh(fetchMarket);

    return { marketSummary, sectors, error, setError };
}

export function useStockData() {
    const [stocks, setStocks] = useState([]);
    const [loading, setLoading] = useState(true);
    const mountedRef = useRef(true);

    const loadAll = useCallback(async (isInitial = false) => {
        if (!mountedRef.current) return;
        try {
            if (isInitial) setLoading(true);
            const allStocks = await fetchAllStocks();
            if (mountedRef.current) setStocks(allStocks);
        } catch (err) {
            logger.error('Failed to fetch stocks:', err);
        } finally {
            if (mountedRef.current) setLoading(false);
        }
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        loadAll(true);

        return () => {
            mountedRef.current = false;
        };
    }, [loadAll]);
    useStreamRefresh(loadAll);

    return { stocks, loading };
}
