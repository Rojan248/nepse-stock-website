import { render, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useParams, useNavigate } from 'react-router-dom';
import * as api from '../../src/services/api';
import StockDetailPage from '../../src/pages/StockDetailPage';

vi.mock('react-router-dom', () => ({
    useParams: vi.fn(),
    useNavigate: vi.fn()
}));

vi.mock('../../src/services/api', () => ({
    getStocks: vi.fn(),
    getStockBySymbol: vi.fn(),
    searchStocks: vi.fn(),
    getTopGainers: vi.fn(),
    getTopLosers: vi.fn(),
    getTopTraded: vi.fn(),
    getUnchangedStocks: vi.fn(),
    getStockDepth: vi.fn(),
    getStockHistory: vi.fn(),
    getStocksBySector: vi.fn()
}));

vi.mock('../../src/components/StockChart', () => ({ default: () => null }));
vi.mock('../../src/components/MetricsPanel', () => ({ default: () => null }));

const flush = () => act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
});

describe('StockDetailPage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        useNavigate.mockReturnValue(vi.fn());
        api.getStockDepth.mockResolvedValue({ buyMarketDepthList: [], sellMarketDepthList: [] });
        api.getStockHistory.mockResolvedValue([]);
    });

    it('fetches related stocks once via the sector endpoint instead of polling all stocks', async () => {
        useParams.mockReturnValue({ symbol: 'NABIL' });
        api.getStockBySymbol.mockResolvedValue({
            symbol: 'NABIL',
            companyName: 'Nabil Bank Limited',
            sector: 'Commercial Banks',
            ltp: 500
        });
        api.getStocksBySector.mockResolvedValue({
            stocks: [
                { symbol: 'NABIL', companyName: 'Nabil Bank Limited', ltp: 500 },
                { symbol: 'SCB', companyName: 'SCB Bank Limited', ltp: 300 },
                { symbol: 'NICBL', companyName: 'NIC Asia Bank', ltp: 250 },
                { symbol: 'NMB', companyName: 'NMB Bank', ltp: 180 },
                { symbol: 'CBBL', companyName: 'Chhomo Bank', ltp: 400 },
                { symbol: 'MBBL', companyName: 'Mega Bank', ltp: 220 }
            ],
            count: 6
        });

        render(<StockDetailPage />);
        await flush();

        expect(api.getStocksBySector).toHaveBeenCalledTimes(1);
        expect(api.getStocksBySector).toHaveBeenCalledWith(
            'Commercial Banks',
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
        // The old useStocks(1, 100) polling is gone
        expect(api.getStocks).not.toHaveBeenCalled();
        // Self excluded, capped at 5 rows
        expect(document.querySelectorAll('.sdp__related-row')).toHaveLength(5);
    });

    it('does not fetch related stocks when the sector is unknown', async () => {
        useParams.mockReturnValue({ symbol: 'NABIL' });
        api.getStockBySymbol.mockResolvedValue({ symbol: 'NABIL', ltp: 500 });

        render(<StockDetailPage />);
        await flush();

        expect(api.getStocksBySector).not.toHaveBeenCalled();
    });

    it('cancels the in-flight sector request and refetches on symbol change', async () => {
        useParams.mockReturnValue({ symbol: 'NABIL' });
        api.getStockBySymbol.mockResolvedValue({
            symbol: 'NABIL',
            sector: 'Commercial Banks',
            ltp: 500
        });
        api.getStocksBySector.mockResolvedValue({ stocks: [], count: 0 });

        const { rerender } = render(<StockDetailPage />);
        await flush();

        useParams.mockReturnValue({ symbol: 'SCB' });
        api.getStockBySymbol.mockResolvedValue({
            symbol: 'SCB',
            sector: 'Commercial Banks',
            ltp: 300
        });
        rerender(<StockDetailPage />);
        await flush();

        expect(api.getStocksBySector).toHaveBeenCalledTimes(2);
        expect(api.getStocksBySector).toHaveBeenNthCalledWith(
            2,
            'Commercial Banks',
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
        // The first request was cancelled on symbol change
        expect(api.getStocksBySector.mock.calls[0][1].signal.aborted).toBe(true);
    });
});