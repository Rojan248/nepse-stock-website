import { useEffect } from 'react';

/**
 * Visibility-aware polling: runs fetchFn immediately and repeats every
 * intervalMs while the document is visible. Polling pauses while the tab
 * is hidden and refreshes at once on return if the data went stale.
 */
export function useVisibilityPolling(fetchFn, intervalMs) {
    useEffect(() => {
        let lastFetchAt = 0;
        let intervalId = null;

        const run = () => {
            lastFetchAt = Date.now();
            fetchFn();
        };
        const start = () => {
            if (intervalId === null) intervalId = setInterval(run, intervalMs);
        };
        const stop = () => {
            if (intervalId !== null) {
                clearInterval(intervalId);
                intervalId = null;
            }
        };
        const handleVisibilityChange = () => {
            if (document.hidden) {
                stop();
                return;
            }
            if (Date.now() - lastFetchAt >= intervalMs) run();
            start();
        };

        run();
        if (!document.hidden) start();
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            stop();
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, [fetchFn, intervalMs]);
}