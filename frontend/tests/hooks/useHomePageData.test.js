import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useMarketData, useStockData } from '../../src/hooks/useHomePageData';
import * as api from '../../src/services/api';

vi.mock('../../src/services/api', () => ({
    getMarketSummary: vi.fn(),
    getSectors: vi.fn(),
    getStocks: vi.fn(),
}));

describe('useHomePageData', () => {
    let eventSources;
    let originalEventSource;

    class MockEventSource {
        constructor(url) {
            this.url = url;
            this.onmessage = null;
            this.close = vi.fn();
            eventSources.push(this);
        }
    }

    beforeEach(() => {
        vi.useFakeTimers();
        eventSources = [];
        originalEventSource = globalThis.EventSource;
        globalThis.EventSource = MockEventSource;

        api.getMarketSummary.mockResolvedValue({ indexValue: 2650.5, totalTurnover: 500000000 });
        api.getSectors.mockResolvedValue(['Commercial Banks', 'Hydropower']);
        api.getStocks.mockResolvedValue({ stocks: Array.from({ length: 300 }, (_, i) => ({ symbol: `STK${i}` })) });
    });

    afterEach(() => {
        globalThis.EventSource = originalEventSource;
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    it('fetches ~300 stocks in a single page using FETCH_PAGE_SIZE=500', async () => {
        const { result, unmount } = renderHook(() => useStockData());

        await act(async () => {
            await Promise.resolve();
        });

        expect(api.getStocks).toHaveBeenCalledTimes(1);
        expect(api.getStocks).toHaveBeenCalledWith(1, 500);
        expect(result.current.stocks).toHaveLength(300);
        expect(result.current.loading).toBe(false);

        unmount();
    });

    it('stores marketSummary without _updateId and updates when summary changes', async () => {
        const initialSummary = { indexValue: 2650.5, totalTurnover: 500000000 };
        const updatedSummary = { indexValue: 2655.0, totalTurnover: 600000000 };
        api.getMarketSummary
            .mockResolvedValueOnce(initialSummary)
            .mockResolvedValueOnce(updatedSummary);

        const { result, unmount } = renderHook(() => useMarketData());

        await act(async () => {
            await Promise.resolve();
        });

        expect(result.current.marketSummary).toBe(initialSummary);
        expect(result.current.marketSummary).not.toHaveProperty('_updateId');

        await act(async () => {
            eventSources[0].onmessage({ data: JSON.stringify({ type: 'update' }) });
            await Promise.resolve();
        });

        expect(result.current.marketSummary).toBe(updatedSummary);
        expect(result.current.marketSummary).not.toHaveProperty('_updateId');

        unmount();
    });

    it('shares one EventSource and one fallback timer across hooks and cleans up at zero subscribers', async () => {
        const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
        const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

        const { unmount: unmountMarket } = renderHook(() => useMarketData());
        const { unmount: unmountStocks } = renderHook(() => useStockData());

        await act(async () => {
            await Promise.resolve();
        });

        expect(eventSources).toHaveLength(1);
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(api.getMarketSummary).toHaveBeenCalledTimes(1);
        expect(api.getStocks).toHaveBeenCalledTimes(1);

        // Non-update or malformed events do not trigger refreshes
        await act(async () => {
            eventSources[0].onmessage({ data: JSON.stringify({ type: 'ping' }) });
            eventSources[0].onmessage({ data: 'not-json' });
            await Promise.resolve();
        });
        expect(api.getMarketSummary).toHaveBeenCalledTimes(1);
        expect(api.getStocks).toHaveBeenCalledTimes(1);

        // Single SSE update refreshes both subscribers
        await act(async () => {
            eventSources[0].onmessage({ data: JSON.stringify({ type: 'update' }) });
            await Promise.resolve();
        });
        expect(api.getMarketSummary).toHaveBeenCalledTimes(2);
        expect(api.getStocks).toHaveBeenCalledTimes(2);

        // Fallback timer triggers both subscribers once per interval
        await act(async () => {
            vi.advanceTimersByTime(5 * 60000);
            await Promise.resolve();
        });
        expect(api.getMarketSummary).toHaveBeenCalledTimes(3);
        expect(api.getStocks).toHaveBeenCalledTimes(3);

        // Unmounting first subscriber keeps shared stream alive
        unmountMarket();
        expect(eventSources[0].close).not.toHaveBeenCalled();
        expect(clearIntervalSpy).not.toHaveBeenCalled();

        // Unmounting last subscriber closes EventSource and clears fallback timer
        unmountStocks();
        expect(eventSources[0].close).toHaveBeenCalledTimes(1);
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

        // Re-mounting lazily creates a fresh EventSource singleton
        const { unmount: unmountReopened } = renderHook(() => useMarketData());
        await act(async () => {
            await Promise.resolve();
        });
        expect(eventSources).toHaveLength(2);
        unmountReopened();
        expect(eventSources[1].close).toHaveBeenCalledTimes(1);
    });
});
