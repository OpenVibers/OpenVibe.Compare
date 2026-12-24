'use strict';

/**
 * OpenVibe.Bench's own PostgreSQL database (ADR-035): migrations/NNNN_*.sql, applied at boot. Nothing written
 * here is a secret; the open dataset is anonymous by design.
 */
const fs = require('fs');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { ids } = require('openvibe-contracts');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const DEV_PGLITE = path.join(__dirname, '..', 'data', 'pglite');

async function openDb(config, { log = console, registry } = {}) {
    if (!config.db.url) {
        if (config.isProduction) throw new Error('DATABASE_URL is not set: production serves from PostgreSQL');
        const dir = config.db.pgliteDir || DEV_PGLITE;
        log.warn(`[OpenVibe.Bench] DATABASE_URL unset: embedded PGlite database in ${dir} (development only, one process)`);
        fs.mkdirSync(dir, { recursive: true });
        const db = createDb({ pglite: dir, service: 'bench', registry, log });
        await db.migrate({ dir: MIGRATIONS, log });
        return db;
    }
    if (!config.db.directUrl) throw new Error('DATABASE_DIRECT_URL is not set: migrations run with the owner role on a direct connection');
    const owner = createDb({ url: config.db.directUrl, service: 'bench-migrate', max: 1, log });
    try { await owner.migrate({ dir: MIGRATIONS, log }); } finally { await owner.close(); }
    return createDb({ url: config.db.url, service: 'bench', registry, log });
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The ULID one step after `id` (same length, Crockford base32), or null when it is the last one. */
function nextUlid(id) {
    const chars = id.split('');
    for (let i = chars.length - 1; i >= 10; i--) {
        const d = CROCKFORD.indexOf(chars[i]);
        if (d < 31) { chars[i] = CROCKFORD[d + 1]; return chars.join(''); }
        chars[i] = CROCKFORD[0];
    }
    return null;
}

/**
 * A ULID source that is monotonic within one store: rows written in the same millisecond (a run's tasks, a round's
 * entries) share created_at, and `ORDER BY created_at, id` must then read them back in the order they were written,
 * not in the order of a random tail.
 */
function monotonicUlid() {
    let last = '';
    return (ms) => {
        let id = ids.ulid(ms);
        if (last && id.slice(0, 10) === last.slice(0, 10) && id <= last) id = nextUlid(last) || id;
        last = id;
        return id;
    };
}

/** The store every module takes: the db handle, a clock (epoch ms; tests inject one), ids and transactions. */
function createStore(db, { now = () => Date.now() } = {}) {
    const ulid = monotonicUlid();
    return {
        db,
        now,
        iso: () => new Date(now()).toISOString(),
        newId: (prefix) => `${prefix}_${ulid(now())}`,
        tx: async (fn) => await db.tx((t) => fn(t)),
        close: () => db.close(),
    };
}

async function openStore(config, { now, log } = {}) {
    return createStore(await openDb(config, { log }), { now });
}

module.exports = { openDb, openStore, createStore, MIGRATIONS };
