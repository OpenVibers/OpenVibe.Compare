'use strict';

/**
 * A capped start on openvibe.codes, read back on its runs (plan 280). When Codes takes a start with a spending cap,
 * Bench keeps the cap with the session Codes answers with; each run Codes publishes under that session then shows
 * its owner, on /runs/:id and in GET /api/v1/runs/:id, the cap, what the start has spent so far and what this run cost.
 *
 * Under test: only the person who set the cap sees it, on a page never cached or indexed; anyone else gets the 301 to
 * Compare's AI pages every run page gave before; a run that did not
 * report its cost makes the spend a floor; a submitted run cannot borrow the session; a start without a cap, and a
 * run on another version, show nothing; spending past the cap is said in words; the same start sent twice keeps one
 * cap; a failed write of the cap still answers 202 for a start Codes already took.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

/**
 * A stand-in for Codes' POST /api/v1/benchmarks/:id/run: answers 202 with a new session each time. `hold()` keeps the
 * next start waiting, as a slow Codes does, until the function it returns is called.
 */
function fakeCodes() {
    const codes = { sessions: 0, starts: 0, gate: null, arrived: null };
    codes.hold = () => {
        let release, arrived;
        codes.gate = new Promise((r) => { release = r; });
        codes.arrived = new Promise((r) => { arrived = r; });
        codes.arrivedNow = arrived;
        return () => { codes.gate = null; release(); };
    };
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', async () => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/api/v1/harnesses') return res.end(JSON.stringify({ harnesses: [{ id: 'codex', label: 'Codex' }] }));
            if (/^\/api\/v1\/benchmarks\/[^/]+\/run$/.test(req.url) && req.method === 'POST') {
                codes.starts += 1; codes.sessions += 1;
                const session = `ses_${codes.sessions}`;
                if (codes.gate) { codes.arrivedNow(); await codes.gate; }
                res.statusCode = 202;
                return res.end(JSON.stringify({ session, tasks: [{ id: 'tsk_1' }], task: { id: 'tsk_1' }, total: 4 }));
            }
            res.statusCode = 404; res.end('{}');
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(Object.assign(codes, { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }))));
}

(async () => {
    const codes = await fakeCodes();
    const t = await boot({ env: { CODES_BENCH_RUN_URL: codes.url } });
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const publisher = t.network.serviceToken({ sub: 'svc:codes', audience: 'openvibe.bench', cap: ['bench.run.publish', 'bench.benchmark.write'] });
    const created = await t.get('/api/v1/benchmarks', { bearer: publisher, json: {
        title: 'Capped arena', description: 'For the spending cap tests.', kind: 'games.play', tags: [], visibility: 'public',
        tasks: [{ id: 't1', prompt: 'Make a game.', files: [], expected: null, holdout: false }, { id: 't2', prompt: 'Make another.', files: [], expected: null, holdout: false }],
        judges: [{ type: 'game_outcome', version: '1.0', config: {} }], scoring: { method: 'mean', scale: { min: 0, max: 100 } },
        limits: { ms: 60000, tokens: 100000, usd: 0.5 }, matrix: { models: ['model-a'], harnesses: ['codex'] },
    } });
    assert.strictEqual(created.status, 201, created.text);
    const id = created.json().benchmark.id;
    assert.strictEqual((await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: publisher, json: {} })).status, 201);
    // 2 tasks × 2 models × 1 harness × once × $0.5 = $2 at most: within a $5 cap; Codes publishes two runs.
    const start = (over = {}, as = alice) => t.get(`/api/v1/benchmarks/${id}/run`, { as, json: { models: ['model-a', 'model-b'], harnesses: ['codex'], repeat: 1, confirm: true, ...over } });
    let seq = 0;
    const publish = async (session, { cost = 0.4, model = 'model-a', as = null, version = 1 } = {}) => {
        seq += 1;
        const doc = {
            id: `brn_01J8Z3Q4R5S6T7V8W9X0Y1Z${String(seq).padStart(3, '0')}`, benchmark: `${id}@${version}`, model, provider: 'test', route: { provider: 'test' },
            harness: { name: 'codex', version: '1.0' }, settings: {}, executor: { kind: 'codes', id: 'tsk_1' },
            tasks: [{ task_id: 't1', score: 50, cost_usd: cost, ms: 1000, tokens: 10, artifacts: [] }, { task_id: 't2', score: 50, cost_usd: cost == null ? null : 0, ms: 1000, tokens: 10, artifacts: [] }],
            score: 50, cost_usd: cost, ms: 2000, tokens: 20, session,
        };
        const res = await t.get('/api/v1/runs', as ? { as, json: doc } : { bearer: publisher, json: doc });
        assert.strictEqual(res.status, 201, res.text);
        return res.json().run;
    };
    // Anyone but the cap's owner gets what every run page gave since 11-08: one 301 to Compare's AI pages, not stored.
    const movedOn = (res) => {
        assert.strictEqual(res.status, 301, res.text);
        assert.match(res.headers.get('location'), /\/ai$/);
        assert.match(res.headers.get('cache-control'), /no-store/);
        assert.doesNotMatch(res.text, /spending cap|for this start/);
    };
    const capRows = async () => t.store.db.many('SELECT * FROM bench_run_caps ORDER BY session');

    let first;
    await check('a capped start keeps its cap with the session Codes answered with, once', async () => {
        const go = await start({ max_usd: 5 });
        assert.strictEqual(go.status, 202, go.text);
        assert.strictEqual(go.json().session, 'ses_1');
        // The same start sent again (a double click) is the same run and the same cap.
        assert.strictEqual((await start({ max_usd: 5 })).json().session, 'ses_1');
        const rows = await capRows();
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].session, 'ses_1');
        assert.strictEqual(rows[0].subject, alice.subject);
        assert.strictEqual(Number(rows[0].max_usd), 5);
        assert.strictEqual(rows[0].runs, 2);
    });

    await check('its owner sees the cap, the spend so far and this run on /runs/:id, never cached for others', async () => {
        first = await publish('ses_1', { cost: 0.4 });
        const page = await t.get(`/runs/${first.id}`, { as: alice });
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /Your spending cap/);
        assert.match(page.text, /\$5\.00 for this start/);
        assert.match(page.text, /Spent so far<\/dt><dd>\$0\.40</);
        assert.match(page.text, /This run<\/dt><dd>\$0\.40</);
        assert.match(page.text, /Runs in<\/dt><dd>1 of 2</);
        assert.doesNotMatch(page.text, /over your cap/);
        assert.match(page.headers.get('cache-control'), /private/);
        assert.match(page.text, /noindex/);
    });

    await check('the API answers the same to its owner, and nothing about the cap to anyone else', async () => {
        const mine = await t.get(`/api/v1/runs/${first.id}`, { as: alice });
        assert.strictEqual(mine.status, 200);
        assert.deepStrictEqual(mine.json().spending, { max_usd: 5, run_cost_usd: 0.4, spent_usd: 0.4, runs_reported: 1, runs_expected: 2, runs_cost_unknown: 0 });
        assert.match(mine.headers.get('cache-control'), /private/);
        for (const as of [null, bob]) {
            const api = await t.get(`/api/v1/runs/${first.id}`, as ? { as } : {});
            assert.strictEqual(api.status, 200);
            assert.strictEqual(api.json().spending, undefined);
            movedOn(await t.get(`/runs/${first.id}`, as ? { as } : {}));
        }
        assert.match((await t.get(`/api/v1/runs/${first.id}`)).headers.get('cache-control'), /public/);
    });

    await check('a submitted run cannot borrow the session: it shows no cap and adds nothing to the spend', async () => {
        const borrowed = await publish('ses_1', { cost: 90, model: 'model-z', as: bob });
        assert.strictEqual(borrowed.provenance, 'submitted');
        movedOn(await t.get(`/runs/${borrowed.id}`, { as: alice }));
        assert.strictEqual((await t.get(`/api/v1/runs/${first.id}`, { as: alice })).json().spending.spent_usd, 0.4);
    });

    await check('a run without a reported cost makes the spend a floor; going past the cap is said in words', async () => {
        const unknown = await publish('ses_1', { cost: null, model: 'model-b' });
        const page = await t.get(`/runs/${unknown.id}`, { as: alice });
        assert.match(page.text, /This run<\/dt><dd>not reported</);
        assert.match(page.text, /Spent so far<\/dt><dd>at least \$0\.40</);
        assert.match(page.text, /1 run did not report a cost/);
        assert.match(page.text, /Runs in<\/dt><dd>2 of 2</);
        const late = await publish('ses_1', { cost: 4.7, model: 'model-b' });
        const over = await t.get(`/runs/${late.id}`, { as: alice });
        assert.match(over.text, /at least \$5\.10/);
        assert.match(over.text, /\$0\.10 over your cap\./);
    });

    await check('a start without a cap, and a run that names another version, show no cap', async () => {
        const plain = await start({ models: ['model-a'] });
        assert.strictEqual(plain.status, 202, plain.text);
        assert.strictEqual(plain.json().session, 'ses_2');
        assert.strictEqual((await capRows()).length, 1);
        const run = await publish('ses_2');
        movedOn(await t.get(`/runs/${run.id}`, { as: alice }));
        movedOn(await t.get('/runs/brn_01J8Z3Q4R5S6T7V8W9X0Y1Z999', { as: alice }));
        assert.strictEqual((await t.get(`/api/v1/runs/${run.id}`, { as: alice })).json().spending, undefined);
        assert.strictEqual((await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: publisher, json: {} })).status, 201);
        const other = await publish('ses_1', { version: 2 });
        assert.strictEqual((await t.get(`/api/v1/runs/${other.id}`, { as: alice })).json().spending, undefined);
    });

    await check('when the cap cannot be kept, a start Codes already took still answers 202, once', async () => {
        const keep = t.ctx.registry.recordRunCap;
        t.ctx.registry.recordRunCap = async () => { throw new Error('database restarting'); };
        try {
            const before = codes.starts;
            const go = await start({ max_usd: 4, repeat: 2 });
            assert.strictEqual(go.status, 202, go.text);
            assert.strictEqual(codes.starts, before + 1);
            assert.match(t.logs(), /keeping a run's spending cap failed: database restarting/);
        } finally { t.ctx.registry.recordRunCap = keep; }
    });

    await check('a person erased while Codes answers their capped start keeps no cap row', async () => {
        const carol = t.network.addUser('carol');
        const release = codes.hold();
        const go = start({ max_usd: 3 }, carol);
        await codes.arrived;
        // Network's deletion reaches Bench while Codes is still starting the run.
        const erased = await t.ctx.accountData.apply({ event_id: 'evt_cap_delete', event_type: 'network.account.deleted', source: 'network',
            payload: { deletion_id: 'del_01M624SX2FFR7RMSXMFJ2GM16G', subject: carol.subject } }, { send: async () => ({ ok: true, status: 200 }) });
        assert.strictEqual(erased, 'erased');
        release();
        assert.strictEqual((await go).status, 202);
        assert.deepStrictEqual(await t.store.db.many('SELECT session FROM bench_run_caps WHERE subject = $1', [carol.subject]), []);
        // Someone not erased still has their cap kept.
        const kept = await start({ max_usd: 2.5 });
        assert.strictEqual(kept.status, 202, kept.text);
        assert.strictEqual((await t.store.db.many('SELECT session FROM bench_run_caps WHERE session = $1', [kept.json().session])).length, 1);
    });

    await check('a start over its cap by less than a micro-dollar still reads as over, never "$0 over"', async () => {
        const go = await start({ max_usd: 2 });
        assert.strictEqual(go.status, 202, go.text);
        await publish(go.json().session, { cost: 1, version: 2 });
        const last = await publish(go.json().session, { cost: 1.0000000004, model: 'model-b', version: 2 });
        const page = await t.get(`/runs/${last.id}`, { as: alice });
        assert.strictEqual(page.status, 200);
        assert.doesNotMatch(page.text, /<b>\$0 over your cap/);
        assert.match(page.text, /<b>Less than \$0\.000001 over your cap\.<\/b>/);
    });

    await check('stop', async () => { await t.close(); codes.close(); });
    done();
})();
