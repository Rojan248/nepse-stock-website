describe('WatchdogService database lifecycle', () => {
    beforeEach(() => {
        jest.resetModules();
    });

    afterEach(() => {
        jest.clearAllMocks();
        jest.resetModules();
    });

    it('uses the shared Prisma connection instead of creating a standalone client', async () => {
        const findFirst = jest.fn().mockResolvedValue({
            timestamp: new Date('2026-06-13T00:00:00.000Z'),
            nepseIndex: 2500,
            totalTurnover: 100000,
            totalTransactions: 1000,
            totalVolume: 50000,
            advancedCompanies: 80,
            declinedCompanies: 40,
            unchangedCompanies: 20
        });
        const prisma = {
            marketSummary: { findFirst },
            stock: { findMany: jest.fn() },
            $transaction: jest.fn()
        };
        const PrismaClient = jest.fn(() => {
            throw new Error('WatchdogService must use the shared prisma singleton');
        });

        jest.doMock('@prisma/client', () => ({ PrismaClient }));
        jest.doMock('../../src/services/database/connection', () => ({ prisma }));
        jest.doMock('../../src/services/utils/logger', () => ({
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn()
        }));
        jest.doMock('../../src/services/watchdog/providers/MerolaganiProvider', () => ({}));
        jest.doMock('../../src/services/watchdog/providers/NepseAlphaProvider', () => ({}));
        jest.doMock('../../src/services/dataFetcher', () => ({
            fetchPreviousTradingDayData: jest.fn()
        }));
        jest.doMock('../../src/services/utils/updateLock', () => ({
            acquireLock: jest.fn(),
            releaseLock: jest.fn()
        }));

        const watchdogService = require('../../src/services/watchdog/WatchdogService');
        const localData = await watchdogService.getLocalData();

        expect(PrismaClient).not.toHaveBeenCalled();
        expect(findFirst).toHaveBeenCalledWith({ orderBy: { timestamp: 'desc' } });
        expect(localData.source).toBe('Local Database');
        expect(localData.data.breadth).toEqual({
            advanced: 80,
            declined: 40,
            unchanged: 20
        });
    });

    const setupWatchdogTest = ({
        prisma,
        merolagani = {},
        nepseAlpha = {},
        fetchPreviousTradingDayData = jest.fn(),
        acquireLock = jest.fn(),
        releaseLock = jest.fn()
    }) => {
        jest.doMock('../../src/services/database/connection', () => ({ prisma }));
        jest.doMock('../../src/services/utils/logger', () => ({
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn()
        }));
        jest.doMock('../../src/services/watchdog/providers/MerolaganiProvider', () => merolagani);
        jest.doMock('../../src/services/watchdog/providers/NepseAlphaProvider', () => nepseAlpha);
        jest.doMock('../../src/services/dataFetcher', () => ({ fetchPreviousTradingDayData }));
        jest.doMock('../../src/services/utils/updateLock', () => ({ acquireLock, releaseLock }));

        return require('../../src/services/watchdog/WatchdogService');
    };

    it('does not acquire NEPSE_UPDATE_LOCK during read-only verify()', async () => {
        const acquireLock = jest.fn().mockResolvedValue(true);
        const releaseLock = jest.fn().mockResolvedValue();
        const prisma = {
            marketSummary: {
                findFirst: jest.fn().mockResolvedValue({
                    timestamp: new Date(),
                    nepseIndex: 2500,
                    totalTurnover: 100000,
                    totalTransactions: 1000,
                    totalVolume: 50000,
                    advancedCompanies: 80,
                    declinedCompanies: 40,
                    unchangedCompanies: 20
                }),
                update: jest.fn()
            },
            stock: { findMany: jest.fn() },
            $transaction: jest.fn()
        };

        const watchdogService = setupWatchdogTest({
            prisma,
            merolagani: {
                fetchMarketSummary: jest.fn().mockResolvedValue({
                    source: 'Merolagani',
                    data: { totalTurnover: 100000, totalTransactions: 1000 }
                })
            },
            nepseAlpha: {
                fetchMarketSummary: jest.fn().mockResolvedValue({ source: 'NepseAlpha', status: 'skipped' })
            },
            acquireLock,
            releaseLock
        });
        watchdogService.saveReport = jest.fn().mockResolvedValue();

        const report = await watchdogService.verify();

        expect(report.status).toBe('OK');
        expect(acquireLock).not.toHaveBeenCalled();
        expect(releaseLock).not.toHaveBeenCalled();
    });

    it('acquires and releases a unique lock only around applyBreadthCorrection DB write', async () => {
        const events = [];
        const acquireLock = jest.fn(async (owner) => {
            events.push(`acquire:${owner}`);
            return true;
        });
        const releaseLock = jest.fn(async (owner) => {
            events.push(`release:${owner}`);
        });
        const fetchPreviousTradingDayData = jest.fn(async () => {
            events.push('fetchPrevious');
            return { advanced: 90, declined: 30, unchanged: 10 };
        });
        const update = jest.fn(async () => {
            events.push('dbUpdate');
            return {};
        });
        const prisma = {
            marketSummary: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 1,
                    timestamp: new Date(),
                    nepseIndex: 2500,
                    totalTurnover: 100000,
                    totalTransactions: 1000,
                    totalVolume: 50000,
                    advancedCompanies: 0,
                    declinedCompanies: 0,
                    unchangedCompanies: 0
                }),
                update
            },
            stock: { findMany: jest.fn() },
            $transaction: jest.fn()
        };

        const watchdogService = setupWatchdogTest({
            prisma,
            merolagani: {
                fetchMarketSummary: jest.fn().mockResolvedValue({
                    source: 'Merolagani',
                    data: { totalTurnover: 100000, totalTransactions: 1000 }
                })
            },
            nepseAlpha: {
                fetchMarketSummary: jest.fn().mockResolvedValue({ source: 'NepseAlpha', status: 'skipped' })
            },
            fetchPreviousTradingDayData,
            acquireLock,
            releaseLock
        });
        watchdogService.saveReport = jest.fn().mockResolvedValue();

        const report = await watchdogService.verify();

        expect(report.correctionApplied).toBe(true);
        expect(acquireLock).toHaveBeenCalledTimes(1);
        expect(releaseLock).toHaveBeenCalledTimes(1);
        const owner = acquireLock.mock.calls[0][0];
        expect(owner).toMatch(/^watchdog:correction:/);
        expect(releaseLock.mock.calls[0][0]).toBe(owner);
        expect(events).toEqual([
            'fetchPrevious',
            `acquire:${owner}`,
            'dbUpdate',
            `release:${owner}`
        ]);
    });

    it('audits zero-volume anomalies without calling a missing fixSpecificStock method', async () => {
        const prisma = {
            marketSummary: { findFirst: jest.fn() },
            stock: {
                findMany: jest.fn().mockResolvedValue([
                    { symbol: 'NABIL', change: 12.5 }
                ])
            },
            $transaction: jest.fn()
        };

        const watchdogService = setupWatchdogTest({ prisma });
        expect(watchdogService.fixSpecificStock).toBeUndefined();

        const result = await watchdogService.auditZeroVolume();
        expect(result).toEqual({
            anomaliesFound: 1,
            anomalies: [{ symbol: 'NABIL', change: 12.5 }]
        });
    });
});
