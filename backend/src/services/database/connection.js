const { prisma } = require('./prismaClient');
const logger = require('../utils/logger');

let isInitialized = false;

// Per-connection tuning for write-heavy historical backfills and read-heavy
// dashboard queries. WAL and busy_timeout are kept as before.
const SQLITE_PRAGMAS = [
    'PRAGMA journal_mode=WAL;',
    'PRAGMA synchronous=NORMAL;',
    'PRAGMA temp_store=MEMORY;',
    'PRAGMA cache_size=-16000;',
    'PRAGMA foreign_keys=ON;',
    'PRAGMA busy_timeout=5000;'
];

const applySqlitePragmas = async () => {
    try {
        const result = await prisma.$queryRawUnsafe('PRAGMA journal_mode=WAL;');
        const mode = result?.[0]?.journal_mode || 'unknown';
        if (mode.toLowerCase() !== 'wal') {
            logger.warn(`Requested WAL mode, SQLite returned journal_mode=${mode}`);
        }
        for (const pragma of SQLITE_PRAGMAS.slice(1)) {
            await prisma.$queryRawUnsafe(pragma);
        }
        logger.info('Database connected (Prisma) - WAL mode, busy timeout and tuning pragmas enabled');
    } catch (walError) {
        logger.warn(`Failed to apply SQLite pragmas: ${walError.message}`);
    }
};

// Connect Prisma client
const connectDB = async () => {
    try {
        if (isInitialized) return true;

        await prisma.$connect();
        await applySqlitePragmas();
        isInitialized = true;
        return true;
    } catch (error) {
        logger.error(`Database connection failed: ${error.message}`);
        throw error;
    }
};

// Disconnect Prisma client
const disconnectDB = async () => {
    try {
        await prisma.$disconnect();
        logger.info('Database disconnected');
        return true;
    } catch (error) {
        logger.error(`Error during disconnect: ${error.message}`);
        return false;
    }
};

const isConnected = () => isInitialized;

module.exports = {
    connectDB,
    disconnectDB,
    isConnected,
    prisma
};
