'use strict';

/**
 * A benchmark start sent again with its Idempotency-Key (POST /api/v1/benchmarks/:id/run, plan 276). Bench gives up on
 * Codes after 15 seconds and answers 502 "try again", though Codes may have started the matrix by then: the retry must
 * get that matrix back, not start a second set of tasks on the person's keys.
 *
 * Under test: Bench hands Codes a key made from the caller's key, the person and their choices; the start whose answer
 * was lost, sent again, is one matrix on Codes, also when a version with a higher limit, or none, was frozen in between:
 * the retry is checked against the version its first start was, handed to Codes as it, and its spending cap is kept
 * under it; the newer version is not marked launched. Another key or another person is another start; the same key
 * with other choices (a raised or cleared cap too) is refused, and so is the same key after Codes stopped keeping it
 * (a day), before anything reaches Codes; a bad key is refused before anything reaches Codes; without a key Codes is
 * sent none, as before.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

/**
 * A stand-in for Codes' POST /api/v1/benchmarks/:id/run, with Codes' contract for Idempotency-Key: a key the person
 * already used answers its first session (200, created: false) and starts nothing. With `lose` set it starts the
 * session and then drops the connection, as an answer lost on the way back.
 */
function fakeCodes() {
    const codes = { calls: [], started: [], lose: false };
    const byKey = new Map();
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const run = /^\/api\/v1\/benchmarks\/([^/]+)\/run$/.exec(req.url);
            if (!run || req.method !== 'POST') { res.statusCode = 404; return res.end('{}'); }
            const key = req.headers['idempotency-key'] || null;
            codes.calls.push({ key, ref: decodeURIComponent(run[1]), subject: req.headers['x-ov-subject'], body: JSON.parse(body) });
            res.setHeader('content-type', 'application/json');
            const known = key ? byKey.get(`${req.headers['x-ov-subject']}\u0000${key}`) : null;
            if (known) { res.statusCode = 200; return res.end(JSON.stringify({ session: known, created: false, total: 2 })); }
            const session = `${decodeURIComponent(run[1])}:${codes.started.length + 1}:x`;
            codes.started.push(session);
            if (key) byKey.set(`${req.headers['x-ov-subject']}\u0000${key}`, session);
            if (codes.lose) { codes.lose = false; return req.socket.destroy(); }
            res.statusCode = 202;
            return res.end(JSON.stringify({ session, created: true, total: 2 }));
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(Object.assign(codes, { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }))));
}

(async () => {
    const codes = await fakeCodes();
    const t = await boot({ env: { CODES_BENCH_RUN_URL: codes.url } });
    const alice = t.network.addUser('alice-key');
    const bob = t.network.addUser('bob-key');
    const publisher = t.network.serviceToken({ sub: 'svc:codes', audience: 'openvibe.bench', cap: ['bench.run.publish', 'bench.benchmark.write'] });
    const definition = (usd) => ({
        title: 'Request key arena', description: 'For the request key tests.', kind: 'games.play', tags: [], visibility: 'public',
        tasks: [{ id: 't1', prompt: 'Make a game.', files: [], expected: null, holdout: false }, { id: 't2', prompt: 'Make another.', files: [], expected: null, holdout: false }],
        judges: [{ type: 'game_outcome', version: '1.0', config: {} }], scoring: { method: 'mean', scale: { min: 0, max: 100 } },
        limits: { ms: 60000, tokens: 100000, usd }, matrix: { models: [], harnesses: [] },
    });
    const created = await t.get('/api/v1/benchmarks', { bearer: publisher, json: definition(0.25) });
    assert.strictEqual(created.status, 201, created.text);
    const id = created.json().benchmark.id;
    assert.strictEqual((await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: publisher, json: {} })).status, 201);
    const body = { models: ['model-a'], harnesses: ['codex'], repeat: 1, max_usd: 1 };
    const start = (key, o = {}) => t.get(`/api/v1/benchmarks/${id}/run`, { as: o.as || alice, json: { ...body, ...(o.json || {}) }, headers: key == null ? {} : { 'idempotency-key': key } });
    const capOf = (session) => t.store.db.maybe('SELECT benchmark_version AS version, max_usd FROM bench_run_caps WHERE session = $1', [session]);
    const launched = async (version) => (await t.store.db.maybe('SELECT launched_at FROM bench_benchmark_versions WHERE benchmark_id = $1 AND version = $2', [id, version])).launched_at;
    const freeze = async (usd) => assert.strictEqual((await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: publisher, json: definition(usd) })).status, 201);

    await check('a start whose answer was lost, sent again with its key, is the one matrix Codes started', async () => {
        codes.lose = true;
        const lost = await start('retry-1');
        assert.strictEqual(lost.status, 502, lost.text);
        assert.strictEqual(codes.started.length, 1, 'Codes did start it');
        // A new version with a higher limit is frozen before the retry: two tasks at $0.75 are above the $1 cap, but the
        // start Codes has is the one checked against version 1, and the retry is that start.
        await freeze(0.75);
        assert.strictEqual(await launched(2), null, 'version 2 was never handed to Codes');
        const again = await start('retry-1');
        assert.strictEqual(again.status, 202, again.text);
        assert.strictEqual(again.json().session, codes.started[0], 'the retry answers the first matrix');
        assert.strictEqual(again.json().created, false);
        assert.strictEqual(codes.started.length, 1, 'no second set of tasks');
        assert.strictEqual(codes.calls[0].key, codes.calls[1].key, 'Codes was handed the same key twice');
        assert.deepStrictEqual(codes.calls.map((c) => c.ref), [`${id}@1`, `${id}@1`], 'handed to Codes as version 1 both times');
        assert.strictEqual(await launched(2), null, 'the retry does not mark version 2 launched');
        assert.match(codes.calls[0].key, /^bench\.[A-Za-z0-9_-]{43}$/, 'a key Codes accepts, not the caller\'s own text');
        const cap = await capOf(codes.started[0]);
        assert.ok(cap, 'the cap is kept for the matrix the retry answered');
        assert.deepStrictEqual([Number(cap.version), Number(cap.max_usd)], [1, 1], 'under version 1, the one Codes runs');
    });

    await check('a retry after a version with no dollar limit was frozen is still its first start', async () => {
        codes.lose = true;
        const before = codes.started.length;
        const lost = await start('retry-3', { json: { max_usd: 2, confirm: true } });
        assert.strictEqual(lost.status, 502, lost.text);
        assert.strictEqual(codes.started.length, before + 1);
        await freeze(null);
        const again = await start('retry-3', { json: { max_usd: 2, confirm: true } });
        assert.strictEqual(again.status, 202, again.text);
        assert.strictEqual(again.json().session, codes.started.at(-1));
        assert.strictEqual(codes.started.length, before + 1, 'no second set of tasks');
        assert.deepStrictEqual(codes.calls.slice(-2).map((c) => c.ref), [`${id}@2`, `${id}@2`]);
        assert.strictEqual(await launched(3), null, 'version 3 was never handed to Codes');
        // The same choices without the key are a new start, checked against the newest version: no limit, no cap.
        assert.strictEqual((await start(null, { json: { max_usd: 2, confirm: true } })).json().code, 'bench.run_cap_unbounded');
    });

    await check('the same key with other choices is refused, another key or person is another start', async () => {
        const calls = codes.calls.length;
        for (const other of [{ max_usd: null, confirm: true }, { max_usd: 5 }, { models: ['model-b'] }, { repeat: 2 }]) {
            const res = await start('retry-1', { json: other });
            assert.strictEqual(res.status, 409, `${JSON.stringify(other)}: ${res.text}`);
            assert.strictEqual(res.json().code, 'bench.idempotency_conflict');
        }
        const pinned = await t.get(`/api/v1/benchmarks/${id}@2/run`, { as: alice, json: body, headers: { 'idempotency-key': 'retry-1' } });
        assert.strictEqual(pinned.status, 409, pinned.text);
        assert.strictEqual(pinned.json().code, 'bench.idempotency_conflict', 'another version named outright is another choice');
        assert.strictEqual(codes.calls.length, calls, 'nothing reached Codes');
        const before = codes.started.length;
        assert.strictEqual((await start('retry-2', { json: { max_usd: null, confirm: true } })).status, 202);
        assert.strictEqual((await start('retry-1', { as: bob, json: { max_usd: null, confirm: true } })).status, 202);
        assert.strictEqual(codes.started.length, before + 2);
        assert.strictEqual(new Set(codes.calls.slice(-2).map((c) => c.key)).size, 2, 'two keys');
    });

    await check('the same key after Codes stopped keeping it is refused, never started anew', async () => {
        // Codes forgets a start's key a day after it (OpenVibe.Codes bench-queue KEEP_MS): age alice's first start.
        await t.store.db.exec("UPDATE bench_run_starts SET created_at = created_at - interval '23 hours' WHERE subject = $1 AND request = $2", [alice.subject, codes.calls[0].key]);
        const calls = codes.calls.length;
        const late = await start('retry-1');
        assert.strictEqual(late.status, 409, late.text);
        assert.strictEqual(late.json().code, 'bench.idempotency_key_expired');
        assert.strictEqual(codes.calls.length, calls, 'nothing reached Codes');
    });

    await check('a bad key is refused before anything reaches Codes', async () => {
        const before = codes.calls.length;
        for (const bad of ['x'.repeat(201), 'has space', 'tab\tkey']) {
            const res = await start(bad);
            assert.strictEqual(res.status, 400, `${JSON.stringify(bad)}: ${res.text}`);
            assert.strictEqual(res.json().code, 'bench.idempotency_key_invalid');
        }
        assert.strictEqual(codes.calls.length, before, 'nothing reached Codes');
    });

    await check('without a key Codes is sent none, as before', async () => {
        const res = await start(null, { json: { models: ['model-c'], max_usd: null, confirm: true } });
        assert.strictEqual(res.status, 202, res.text);
        assert.strictEqual(codes.calls.at(-1).key, null);
    });

    await check('stop', async () => { await t.close(); codes.close(); });
    done();
})();
