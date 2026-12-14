function createStatefulPrismaLockMock() {
    let row = null;
    return {
        getRow: () => row,
        setRow: (next) => { row = next; },
        lock: {
            create: jest.fn(async ({ data }) => {
                if (row && row.id === data.id) {
                    const err = new Error('Unique constraint failed');
                    err.code = 'P2002';
                    throw err;
                }
                row = { ...data, createdAt: new Date() };
                return row;
            }),
            updateMany: jest.fn(async ({ where, data }) => {
                if (!row || row.id !== where.id) return { count: 0 };
                if (where.expiresAt?.lte && !(row.expiresAt <= where.expiresAt.lte)) {
                    return { count: 0 };
                }
                row = { ...row, ...data };
                return { count: 1 };
            }),
            deleteMany: jest.fn(async ({ where }) => {
                if (!row || row.id !== where.id) return { count: 0 };
                if (where.owner && row.owner !== where.owner) return { count: 0 };
                row = null;
                return { count: 1 };
            }),
            findUnique: jest.fn(async ({ where }) => (row && row.id === where.id ? row : null))
        }
    };
}

describe('updateLock', () => {
    let mockDb;
    let updateLock;

    beforeEach(() => {
        jest.resetModules();
        mockDb = createStatefulPrismaLockMock();
        jest.doMock('../../src/services/database/connection', () => ({ prisma: mockDb }));
        jest.doMock('../../src/services/utils/logger', () => ({
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn()
        }));
        updateLock = require('../../src/services/utils/updateLock');
    });

    afterEach(() => {
        jest.clearAllMocks();
        jest.resetModules();
    });

    it('acquires an unheld lock and does not re-enter for the same owner', async () => {
        await expect(updateLock.acquireLock('scheduler:scheduled:run-1')).resolves.toBe(true);
        await expect(updateLock.acquireLock('scheduler:scheduled:run-1')).resolves.toBe(false);
        await expect(updateLock.acquireLock('scheduler:force:run-2')).resolves.toBe(false);
    });

    it('serializes concurrent in-process acquireLock calls so only one wins', async () => {
        let markFirstInside;
        const firstInside = new Promise((resolve) => { markFirstInside = resolve; });
        let releaseFirst;
        const allowFirstFinish = new Promise((resolve) => { releaseFirst = resolve; });

        const originalCreate = mockDb.lock.create;
        mockDb.lock.create.mockImplementationOnce(async (args) => {
            markFirstInside();
            await allowFirstFinish;
            return originalCreate(args);
        });

        const firstPromise = updateLock.acquireLock('owner-a');
        await firstInside;
        const secondPromise = updateLock.acquireLock('owner-b');
        releaseFirst();

        const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
        expect([firstResult, secondResult]).toEqual([true, false]);
        expect(mockDb.getRow().owner).toBe('owner-a');
    });

    it('claims an expired lock atomically via conditional updateMany', async () => {
        mockDb.setRow({
            id: 'NEPSE_UPDATE_LOCK',
            owner: 'stale-owner',
            expiresAt: new Date(Date.now() - 5000)
        });

        await expect(updateLock.acquireLock('fresh-owner')).resolves.toBe(true);
        expect(mockDb.getRow().owner).toBe('fresh-owner');
        expect(mockDb.lock.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({
                id: 'NEPSE_UPDATE_LOCK',
                expiresAt: { lte: expect.any(Date) }
            })
        }));
    });

    it('only releases the lock when the caller owner matches', async () => {
        await updateLock.acquireLock('owner-1');
        await updateLock.releaseLock('other-owner');
        expect(mockDb.getRow()).not.toBeNull();

        await updateLock.releaseLock('owner-1');
        expect(mockDb.getRow()).toBeNull();
    });
});
