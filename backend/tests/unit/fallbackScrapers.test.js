const { enrichAndFinalize } = require('../../src/services/dataEnricher');
const { isStaleData } = require('../../src/services/scrapers/apiFetchers');
const { API_SOURCES } = require('../../src/services/scrapers/proxyConfig');
const { fetchIPOs } = require('../../src/services/scrapers/proxyFetcher');
const { parseMerolaganiLatestMarketHtml } = require('../../src/services/scrapers/customScraper');

describe('P0-5 meta fan-out gating and fallback scrapers', () => {
    describe('enrichAndFinalize', () => {
        const sampleStocks = [
            {
                symbol: 'NABIL',
                companyName: 'Nabil Bank Limited',
                sector: 'Commercial Banks',
                lastTradedPrice: 520,
                previousClose: 515,
                volume: 1000,
                turnover: 520000,
                totalTrades: 15
            }
        ];

        it('does not call fetchLiveMarketMeta when required market totals are already present', async () => {
            const fetchLiveMarketMeta = jest.fn();
            const data = {
                stocks: sampleStocks,
                marketSummary: {
                    totalTransactions: 42000,
                    totalTurnover: 4500000000,
                    totalVolume: 12000000
                }
            };

            const result = await enrichAndFinalize(data, fetchLiveMarketMeta);

            expect(fetchLiveMarketMeta).not.toHaveBeenCalled();
            expect(result.marketSummary.totalTransactions).toBe(42000);
        });

        it('calls fetchLiveMarketMeta and patches totals when any required total is missing', async () => {
            const fetchLiveMarketMeta = jest.fn().mockResolvedValue({
                totalTransactions: 55000,
                totalTurnover: 6100000000,
                totalVolume: 15000000
            });
            const data = {
                stocks: [{ ...sampleStocks[0], totalTrades: 0 }],
                marketSummary: {
                    totalTransactions: 0,
                    totalTurnover: 520000,
                    totalVolume: 1000
                }
            };

            const result = await enrichAndFinalize(data, fetchLiveMarketMeta);

            expect(fetchLiveMarketMeta).toHaveBeenCalledTimes(1);
            expect(result.marketSummary.totalTransactions).toBe(55000);
            expect(result.marketSummary.totalTurnover).toBe(520000);
            expect(result.marketSummary.totalVolume).toBe(1000);
        });
    });

    describe('proxyConfig and proxyFetcher', () => {
        it('drops dead third-party API_SOURCES and returns empty IPOs immediately', async () => {
            expect(API_SOURCES).toEqual([]);
            await expect(fetchIPOs()).resolves.toEqual([]);
        });
    });

    describe('customScraper Merolagani LatestMarket parser', () => {
        it('parses stock rows from LatestMarket.aspx HTML', () => {
            const html = `
                <table><tbody>
                <tr class='decrease-row'>
                    <td><a href='/CompanyDetail.aspx?symbol=ACLBSL' title='ACLBSL (Aarambha Chautari Laghubitta Bittiya Sanstha Limited)'>ACLBSL</a></td>
                    <td class='text-right'>724.00</td>
                    <td class='text-right'>-0.55</td>
                    <td class='text-right'>739.70</td>
                    <td class='text-right'>714.00</td>
                    <td class='text-right'>739.70</td>
                    <td class='text-right'>1,533</td>
                </tr>
                </tbody></table>
            `;

            const stocks = parseMerolaganiLatestMarketHtml(html);
            expect(stocks).toHaveLength(1);
            expect(stocks[0]).toMatchObject({
                symbol: 'ACLBSL',
                companyName: 'Aarambha Chautari Laghubitta Bittiya Sanstha Limited',
                lastTradedPrice: 724,
                percentageChange: -0.55,
                volume: 1533
            });
        });
    });

    describe('apiFetchers isStaleData', () => {
        it('does not mark data stale between 00:00 and 05:45 NST', () => {
            const nowInEarlyMorningNst = new Date('2026-12-14T19:00:00.000Z'); // 2026-12-15 00:45 NST
            const dataFromSameNstDay = { timestamp: '2026-12-14T18:30:00.000Z' }; // 2026-12-15 00:15 NST
            const offsetTimestamp = { timestamp: '2026-12-15T00:15:00+05:45' };

            expect(isStaleData(dataFromSameNstDay, nowInEarlyMorningNst)).toBe(false);
            expect(isStaleData(offsetTimestamp, nowInEarlyMorningNst)).toBe(false);
        });

        it('marks data from the previous NST date as stale across NST midnight', () => {
            const afterNstMidnight = new Date('2026-12-14T18:20:00.000Z'); // 2026-12-15 00:05 NST
            const beforeNstMidnight = { timestamp: '2026-12-14T18:10:00.000Z' }; // 2026-12-14 23:55 NST

            expect(isStaleData(beforeNstMidnight, afterNstMidnight)).toBe(true);
        });
    });
});
