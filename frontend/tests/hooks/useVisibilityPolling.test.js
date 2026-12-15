import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useVisibilityPolling } from '../../src/hooks/useVisibilityPolling';

const setHidden = (hidden) => {
    Object.defineProperty(document, 'hidden', {
        value: hidden,
        configurable: true,
        writable: true
    });
};

describe('useVisibilityPolling', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        setHidden(false);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    it('fetches immediately on mount and repeats at the interval', () => {
        const fetchFn = vi.fn();
        const { unmount } = renderHook(() => useVisibilityPolling(fetchFn, 1000));

        expect(fetchFn).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1000);
        expect(fetchFn).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(2000);
        expect(fetchFn).toHaveBeenCalledTimes(4);

        unmount();
        vi.advanceTimersByTime(5000);
        expect(fetchFn).toHaveBeenCalledTimes(4);
    });

    it('pauses polling while the document is hidden', () => {
        const fetchFn = vi.fn();
        renderHook(() => useVisibilityPolling(fetchFn, 1000));

        setHidden(true);
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(5000);

        // Only the mount fetch ran; the interval was stopped
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('refreshes immediately when returning visible with stale data', () => {
        const fetchFn = vi.fn();
        renderHook(() => useVisibilityPolling(fetchFn, 1000));

        setHidden(true);
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(5000);
        expect(fetchFn).toHaveBeenCalledTimes(1);

        setHidden(false);
        document.dispatchEvent(new Event('visibilitychange'));
        // Data is stale (5000ms >= 1000ms interval) -> immediate refresh
        expect(fetchFn).toHaveBeenCalledTimes(2);

        // Interval polling resumes
        vi.advanceTimersByTime(1000);
        expect(fetchFn).toHaveBeenCalledTimes(3);
    });

    it('does not start the interval when the document is hidden from mount', () => {
        setHidden(true);
        const fetchFn = vi.fn();
        renderHook(() => useVisibilityPolling(fetchFn, 1000));

        // The immediate fetch still runs on mount
        expect(fetchFn).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(5000);
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });
});