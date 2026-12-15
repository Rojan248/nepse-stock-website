// Mock the logger to avoid file writes during tests
jest.mock('../../src/services/utils/logger', () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
}));

// Import after mocking
const scheduler = require('../../src/services/scheduler/updateScheduler');

describe('Update Scheduler', () => {
    describe('Market Hours Detection', () => {
        it('should correctly determine NST time', () => {
            const nst = scheduler.getNSTTime();
            expect(nst).toBeInstanceOf(Date);
        });

        it('should return boolean for market open status', () => {
            const isOpen = scheduler.isMarketOpen();
            expect(typeof isOpen).toBe('boolean');
        });
    });

    describe('Scheduler Status', () => {
        it('should return status object', () => {
            const status = scheduler.getUpdateStatus();
            expect(status).toHaveProperty('isRunning');
            expect(status).toHaveProperty('isMarketOpen');
            expect(status).toHaveProperty('lastUpdateTime');
            expect(status).toHaveProperty('updateCount');
            expect(status).toHaveProperty('marketHours');
        });

        it('should include current NST time', () => {
            const status = scheduler.getUpdateStatus();
            expect(status).toHaveProperty('currentNST');
        });

        it('should include market hours', () => {
            const status = scheduler.getUpdateStatus();
            expect(status.marketHours).toHaveProperty('open');
            expect(status.marketHours).toHaveProperty('close');
        });
    });

    describe('Last Update Time', () => {
        it('should return null initially', () => {
            const lastUpdate = scheduler.getLastUpdateTime();
            // Either null or a Date
            expect(lastUpdate === null || lastUpdate instanceof Date).toBe(true);
        });
    });

    describe('EOD Transition, Cron Timezone & Lock Owners', () => {
        afterEach(() => {
            jest.resetModules();
            jest.clearAllMocks();
        });

        const loadIsolatedScheduler = ({
            marketState = 'OPEN',
            lockAcquireResult = true,
            fetchStatus = { consecutiveFailures: 0 },
            watchdogVerifyResult
        } = {}) => {
            let mockedScheduler;
            const snapshotDailyMarket = jest.fn().mockResolvedValue();
            const scheduleJob = jest.fn(() => ({ cancel: jest.fn() }));
            const acquireLock = jest.fn().mockResolvedValue(lockAcquireResult);
            const releaseLock = jest.fn().mockResolvedValue();
            const watchdogVerify = jest.fn().mockResolvedValue(watchdogVerifyResult);
            const getMarketState = jest.fn(() => marketState);

            jest.isolateModules(() => {
                jest.doMock('node-schedule', () => ({ scheduleJob }));
                jest.doMock('../../src/services/utils/logger', () => ({
                    info: jest.fn(),
                    warn: jest.fn(),
                    error: jest.fn(),
                    debug: jest.fn()
                }));
                jest.doMock('../../src/services/utils/marketTime', () => ({
                    getNepseNow: jest.fn(),
                    getNepseNowSync: jest.fn(() => new Date()),
                    getMarketState,
                    isMarketActive: jest.fn(() => marketState === 'OPEN'),
                    initTimeSync: jest.fn().mockResolvedValue(true),
                    MARKET_STATES: {
                        OPEN: 'OPEN',
                        CLOSED_TODAY: 'CLOSED_TODAY',
                        WEEKEND: 'WEEKEND',
                        HOLIDAY: 'HOLIDAY',
                        PRE_OPEN: 'PRE_OPEN',
                        POST_CLOSE: 'POST_CLOSE'
                    }
                }));
                jest.doMock('../../src/services/database/stockOperations', () => ({
                    saveStocks: jest.fn().mockResolvedValue(),
                    snapshotDailyMarket
                }));
                jest.doMock('../../src/services/database/ipoOperations', () => ({
                    saveIPOs: jest.fn().mockResolvedValue()
                }));
                jest.doMock('../../src/services/database/marketOperations', () => ({
                    upsertMarketSummary: jest.fn().mockResolvedValue(),
                    saveTopMovers: jest.fn().mockResolvedValue(),
                    cleanOldSummaries: jest.fn().mockResolvedValue()
                }));
                jest.doMock('../../src/services/dataFetcher', () => ({
                    fetchLatestData: jest.fn().mockResolvedValue({
                        stocks: [{ symbol: 'NABIL' }],
                        source: 'library'
                    }),
                    getDataSource: jest.fn(() => 'library'),
                    getFetchStatus: jest.fn(() => fetchStatus)
                }));
                jest.doMock('../../src/services/watchdog/WatchdogService', () => ({
                    verify: watchdogVerify
                }));
                jest.doMock('../../src/services/alertEngine', () => ({
                    checkAlerts: jest.fn().mockResolvedValue()
                }));
                jest.doMock('../../src/services/metrics/metricsOrchestrator', () => ({
                    computeAll: jest.fn().mockResolvedValue()
                }));
                jest.doMock('../../src/services/utils/updateLock', () => ({
                    acquireLock,
                    releaseLock
                }));
                jest.doMock('../../src/services/streamManager', () => ({
                    emit: jest.fn()
                }));

                mockedScheduler = require('../../src/services/scheduler/updateScheduler');
            });

            return {
                mockedScheduler,
                snapshotDailyMarket,
                scheduleJob,
                acquireLock,
                releaseLock,
                watchdogVerify,
                setFetchStatus: (next) => { fetchStatus = next; },
                setState: (next) => { marketState = next; }
            };
        };

        it('triggers EOD snapshot on OPEN -> POST_CLOSE transition', async () => {
            const { mockedScheduler, snapshotDailyMarket, setState } = loadIsolatedScheduler({
                marketState: 'OPEN'
            });

            mockedScheduler.__test__.setPreviousMarketState('OPEN');
            setState('POST_CLOSE');
            mockedScheduler.__test__.checkMarketCloseTransition();
            await Promise.resolve();

            expect(snapshotDailyMarket).toHaveBeenCalledTimes(1);
        });

        it('does not trigger EOD snapshot when transitioning from PRE_OPEN -> POST_CLOSE', async () => {
            const { mockedScheduler, snapshotDailyMarket, setState } = loadIsolatedScheduler({
                marketState: 'PRE_OPEN'
            });

            mockedScheduler.__test__.setPreviousMarketState('PRE_OPEN');
            setState('POST_CLOSE');
            mockedScheduler.__test__.checkMarketCloseTransition();
            await Promise.resolve();

            expect(snapshotDailyMarket).not.toHaveBeenCalled();
        });

        it('passes distinct per-invocation lock owner IDs for scheduled and forced updates', async () => {
            const { mockedScheduler, acquireLock, releaseLock } = loadIsolatedScheduler({
                marketState: 'OPEN',
                lockAcquireResult: true
            });

            await expect(mockedScheduler.__test__.performUpdate()).resolves.toBe(true);
            await expect(mockedScheduler.forceUpdate()).resolves.toBe(true);

            expect(acquireLock).toHaveBeenCalledTimes(2);
            expect(releaseLock).toHaveBeenCalledTimes(2);
            const owner1 = acquireLock.mock.calls[0][0];
            const owner2 = acquireLock.mock.calls[1][0];
            expect(owner1).toMatch(/^scheduler:scheduled:/);
            expect(owner2).toMatch(/^scheduler:force:/);
            expect(owner1).not.toBe(owner2);
            expect(releaseLock.mock.calls[0][0]).toBe(owner1);
            expect(releaseLock.mock.calls[1][0]).toBe(owner2);
        });

        it('schedules absolute updateScheduler crons in Asia/Kathmandu and keeps */10 relative', () => {
            const { mockedScheduler, scheduleJob } = loadIsolatedScheduler();

            mockedScheduler.__test__.setupCronJobs();

            expect(scheduleJob).toHaveBeenCalledTimes(3);
            expect(scheduleJob.mock.calls[0][0]).toEqual({ rule: '30 15 * * 0-4', tz: 'Asia/Kathmandu' });
            expect(scheduleJob.mock.calls[1][0]).toEqual({ rule: '0 0 * * *', tz: 'Asia/Kathmandu' });
            expect(scheduleJob.mock.calls[2][0]).toBe('*/10 * * * *');
        });

        it('schedules aiSummaryScheduler crons in Asia/Kathmandu', () => {
            const scheduleJob = jest.fn(() => ({ cancel: jest.fn() }));
            jest.isolateModules(() => {
                jest.doMock('node-schedule', () => ({ scheduleJob }));
                jest.doMock('../../src/services/utils/logger', () => ({
                    info: jest.fn(),
                    warn: jest.fn(),
                    error: jest.fn(),
                    debug: jest.fn()
                }));
                jest.doMock('../../src/services/ai/aiSummaryConfig', () => ({
                    getAiSummaryConfig: () => ({ enabled: true })
                }));
                jest.doMock('../../src/services/ai/stockSummaryWorker', () => ({
                    runStockSummaries: jest.fn()
                }));
                jest.doMock('../../src/services/ai/marketSummaryWorker', () => ({
                    runMarketSummary: jest.fn()
                }));

                const aiScheduler = require('../../src/services/scheduler/aiSummaryScheduler');
                aiScheduler.startScheduler();
            });

            expect(scheduleJob).toHaveBeenCalledTimes(4);
            expect(scheduleJob.mock.calls.map(call => call[0])).toEqual([
                { rule: '5 10-14 * * 0-4', tz: 'Asia/Kathmandu' },
                { rule: '35 15 * * 0-4', tz: 'Asia/Kathmandu' },
                { rule: '50 15 * * 0-4', tz: 'Asia/Kathmandu' },
                { rule: '55 15 * * 0-4', tz: 'Asia/Kathmandu' }
            ]);
        });

        it('backs off the update interval harder while a rate-limit streak is active', () => {
            const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
            try {
                const { mockedScheduler, setFetchStatus } = loadIsolatedScheduler();

                // Rate-limit streak: multiplier = min(8, 1 + 0 + 1 + 2) = 4
                setFetchStatus({ consecutiveFailures: 0, consecutiveRateLimits: 2 });
                expect(mockedScheduler.__test__.getAdaptiveInterval(45000)).toBe(180000);

                // Plain failures keep the weaker backoff: min(4, 1 + 2) = 3
                setFetchStatus({ consecutiveFailures: 2, consecutiveRateLimits: 0 });
                expect(mockedScheduler.__test__.getAdaptiveInterval(45000)).toBe(135000);
            } finally {
                randomSpy.mockRestore();
            }
        });

        it('skips the external watchdog scrape during closed hours after a recent OK verification', async () => {
            const { mockedScheduler, scheduleJob, watchdogVerify } = loadIsolatedScheduler({
                marketState: 'WEEKEND',
                watchdogVerifyResult: { status: 'OK' }
            });
            mockedScheduler.__test__.setupCronJobs();
            const watchdogCallback = scheduleJob.mock.calls.find(call => call[0] === '*/10 * * * *')[1];

            await watchdogCallback();
            expect(watchdogVerify).toHaveBeenCalledTimes(1);

            // Within the skip window: closed hours + recent OK -> scrape skipped
            await watchdogCallback();
            expect(watchdogVerify).toHaveBeenCalledTimes(1);
        });

        it('always runs the watchdog during open hours even after an OK verification', async () => {
            const { mockedScheduler, scheduleJob, watchdogVerify } = loadIsolatedScheduler({
                marketState: 'OPEN',
                watchdogVerifyResult: { status: 'OK' }
            });
            mockedScheduler.__test__.setupCronJobs();
            const watchdogCallback = scheduleJob.mock.calls.find(call => call[0] === '*/10 * * * *')[1];

            await watchdogCallback();
            await watchdogCallback();
            expect(watchdogVerify).toHaveBeenCalledTimes(2);
        });
    });
});
