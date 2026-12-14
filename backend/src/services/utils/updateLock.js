/**
 * Distributed mutex lock using SQLite/Prisma to prevent race conditions 
 * between multiple Node.js instances (e.g. Scheduler and Watchdog).
 */

const { prisma } = require('../database/connection');
const logger = require('./logger');

const LOCK_ID = 'NEPSE_UPDATE_LOCK';
const LOCK_DURATION_MS = 60000; // 1 minute lock

const isUniqueConstraintError = (error) => error?.code === 'P2002';

// Serialize in-process acquire/release operations before hitting SQLite.
let mutexQueue = Promise.resolve();
const withLockMutex = (fn) => {
    const run = mutexQueue.then(fn, fn);
    mutexQueue = run.catch(() => {});
    return run;
};

/**
 * Acquire the update lock atomically (non-reentrant across identical owners).
 * @param {string} owner - Unique per-invocation identifier (e.g. 'scheduler:scheduled:<uuid>')
 * @returns {Promise<boolean>} True if lock was acquired, false if already held
 */
const acquireLock = (owner) => withLockMutex(async () => {
    if (!owner || typeof owner !== 'string') {
        return false;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + LOCK_DURATION_MS);

    try {
        await prisma.lock.create({
            data: { id: LOCK_ID, owner, expiresAt }
        });
        logger.debug(`[UpdateLock] Lock acquired by '${owner}' (expires in ${LOCK_DURATION_MS / 1000}s)`);
        return true;
    } catch (error) {
        if (!isUniqueConstraintError(error)) {
            logger.error(`[UpdateLock] Failed to acquire lock: ${error.message}`);
            return false;
        }
    }

    try {
        const refreshed = await prisma.lock.updateMany({
            where: {
                id: LOCK_ID,
                expiresAt: { lte: now }
            },
            data: { owner, expiresAt }
        });

        if (refreshed.count === 1) {
            logger.debug(`[UpdateLock] Expired lock acquired by '${owner}' (expires in ${LOCK_DURATION_MS / 1000}s)`);
            return true;
        }

        logger.debug(`[UpdateLock] Lock denied to '${owner}' - active lock already held`);
        return false;
    } catch (error) {
        logger.error(`[UpdateLock] Failed to refresh expired lock: ${error.message}`);
        return false;
    }
});

/**
 * Release the update lock only if still owned by the caller.
 * @param {string} owner - Identifier for who is releasing (must match acquirer)
 */
const releaseLock = (owner) => withLockMutex(async () => {
    if (!owner || typeof owner !== 'string') {
        return;
    }

    try {
        const deleted = await prisma.lock.deleteMany({
            where: { id: LOCK_ID, owner }
        });
        if (deleted.count > 0) {
            logger.debug(`[UpdateLock] Lock released by '${owner}'`);
        }
    } catch (error) {
        logger.error(`[UpdateLock] Failed to release lock: ${error.message}`);
    }
});

/**
 * Check if any lock is active (regardless of owner)
 * @returns {Promise<boolean>} True if any lock is active
 */
const isAnyLockActive = async () => {
    try {
        const existingLock = await prisma.lock.findUnique({
            where: { id: LOCK_ID }
        });
        return !!(existingLock && existingLock.expiresAt > new Date());
    } catch (error) {
        return false;
    }
};

/**
 * Get current lock status
 * @returns {Promise<Object>} Lock status
 */
const getLockStatus = async () => {
    const existingLock = await prisma.lock.findUnique({
        where: { id: LOCK_ID }
    });
    
    const active = !!(existingLock && existingLock.expiresAt > new Date());
    
    return {
        isLocked: active,
        lockOwner: active ? existingLock.owner : null,
        lockExpiry: active ? existingLock.expiresAt.toISOString() : null,
        remainingMs: active ? Math.max(0, existingLock.expiresAt.getTime() - Date.now()) : 0
    };
};

module.exports = {
    acquireLock,
    releaseLock,
    isAnyLockActive,
    getLockStatus
};
