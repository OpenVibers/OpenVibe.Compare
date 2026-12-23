'use strict';

/**
 * Starting a benchmark on openvibe.codes (stage B3): the API and the run form share one launcher.
 *
 * Under test: a signed-out visitor is sent to sign in; the form lists Codes' harnesses; an estimate above $1 asks
 * for a confirmation before anything reaches Codes; a confirmed run reaches Codes once, as the person, with a service
 * token, and the browser lands on the person's task list; a cross-site form post is refused; the API answers the same
 * way (409 with the estimate, then 202). A spending cap (`max_usd`) refuses a bad value, a run whose top cost is above
 * it and a capped run with no per-task dollar limit, before anything reaches Codes; the form keeps the typed cap.
 * Codes is handed the version that was checked, and that version is not edited in place once it is on its way; the
 * same start sent twice is one run.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

/**
 * A stand-in for Codes' POST /api/v1/benchmarks/:id/run. With `bench` set it does what Codes does: reads the definition
 * back from Bench by the id in its path, as the executor, and keeps what it read in `read`. `beforeRead` runs first
 * (something that happens while the start is on its way); `status` makes it answer something else than 202.
 */
function fakeCodes() {
    const calls = [];
    const codes = { calls, read: [], bench: null, beforeRead: null, status: 202, sessions: 0 };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', async () => {
            calls.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
            res.setHeader('content-type', 'application/json');
            if (req.url === '/api/v1/harnesses') return res.end(JSON.stringify({ harnesses: [{ id: 'claude-code', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }] }));
            const run = /^\/api\/v1\/benchmarks\/([^/]+)\/run$/.exec(req.url);
            if (run && req.method === 'POST') {
                if (codes.beforeRead) { const hook = codes.beforeRead; codes.beforeRead = null; await hook(); }
                if (codes.bench) {
                    const id = decodeURIComponent(run[1]);
                    const got = await fetch(`${codes.bench.base}/api/v1/benchmarks/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${codes.bench.token}` } });
                    const d = await got.json();
                    codes.read.push({ id, status: got.status, version: d.version && d.version.version, usd: d.definition && d.definition.limits && d.definition.limits.usd, tasks: d.definition && d.definition.tasks && d.definition.tasks.length });
                }
                res.statusCode = codes.status;
                if (codes.status !== 202) return res.end(JSON.stringify({ code: 'codes.unavailable', detail: 'Codes is restarting.' }));
                codes.sessions += 1;
                return res.end(JSON.stringify({ session: `ses_${codes.sessions}`, tasks: [{ id: 'tsk_1' }], task: { id: 'tsk_1' }, total: 1 }));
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
    const publisher = t.network.serviceToken({ sub: 'svc:codes', audience: 'openvibe.bench', cap: ['bench.run.publish', 'bench.benchmark.write'] });
    const created = await t.get('/api/v1/benchmarks', { bearer: publisher, json: {
        title: 'Run form arena', description: 'For the run form tests.', kind: 'games.play', tags: [], visibility: 'public',
        tasks: [{ id: 't1', prompt: 'Make a game.', files: [], expected: null, holdout: false }, { id: 't2', prompt: 'Make another.', files: [], expected: null, holdout: false }],
        judges: [{ type: 'game_outcome', version: '1.0', config: {} }], scoring: { method: 'mean', scale: { min: 0, max: 100 } },
        limits: { ms: 60000, tokens: 100000, usd: 0.5 }, matrix: { models: ['model-a'], harnesses: ['codex'] },
    } });
    assert.strictEqual(created.status, 201, created.text);
    const id = created.json().benchmark.id;
    assert.strictEqual((await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: publisher, json: {} })).status, 201);
    // The spending cap is checked before anything reaches Codes. 2 tasks × 2 models × 1 harness × once × $0.5 = $2.
    const starts = () => codes.calls.filter((c) => c.method === 'POST').length;
    const pair = { models: ['model-a', 'model-b'], harnesses: ['codex'], repeat: 1 };

    await check('the API answers the same way: 409 with the estimate, then 202', async () => {
        const body = { models: ['model-a', 'model-b'], harnesses: ['codex'], repeat: 1 };
        const ask = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: body });
        assert.strictEqual(ask.status, 409, ask.text);
        assert.strictEqual(ask.json().cost_estimate_usd, 2);
        const go = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: { ...body, confirm: true } });
        assert.strictEqual(go.status, 202, go.text);
        assert.strictEqual(go.json().total, 1);
    });

    await check('a benchmark with no dollar limit always asks before it starts', async () => {
        const res2 = await t.get('/api/v1/benchmarks', { bearer: publisher, json: {
            title: 'No limit arena', description: 'No usd limit.', kind: 'games.play', tags: [], visibility: 'public',
            tasks: [{ id: 't1', prompt: 'Make a game.', files: [], expected: null, holdout: false }],
            judges: [{ type: 'game_outcome', version: '1.0', config: {} }], scoring: { method: 'mean', scale: { min: 0, max: 100 } },
            limits: { ms: 60000, tokens: 100000 }, matrix: { models: [], harnesses: [] },
        } });
        assert.strictEqual(res2.status, 201, res2.text);
        const nid = res2.json().benchmark.id;
        assert.strictEqual((await t.get(`/api/v1/benchmarks/${nid}/versions`, { bearer: publisher, json: {} })).status, 201);
        const ask = await t.get(`/api/v1/benchmarks/${nid}/run`, { as: alice, json: { models: ['m'], harnesses: ['codex'], repeat: 1 } });
        assert.strictEqual(ask.status, 409, ask.text);
        assert.strictEqual(ask.json().cost_estimate_usd, null, 'no estimate is invented');
        const before = starts();
        const capped = await t.get(`/api/v1/benchmarks/${nid}/run`, { as: alice, json: { models: ['m'], harnesses: ['codex'], repeat: 1, max_usd: 5, confirm: true } });
        assert.strictEqual(capped.status, 422, capped.text);
        assert.strictEqual(capped.json().code, 'bench.run_cap_unbounded', 'a cap nothing can keep is refused, even confirmed');
        assert.strictEqual(starts(), before, 'nothing reached Codes');
    });

    await check('max_usd: a bad cap is refused before anything starts', async () => {
        const before = starts();
        for (const bad of [0, -1, 1001, 'abc', '1e2', '0x10', true, [5], { usd: 5 }]) {
            const res = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: { ...pair, confirm: true, max_usd: bad } });
            assert.strictEqual(res.status, 400, `${JSON.stringify(bad)}: ${res.text}`);
            assert.strictEqual(res.json().code, 'bench.run_cap_invalid', JSON.stringify(bad));
        }
        assert.strictEqual(starts(), before, 'nothing reached Codes');
    });

    await check('max_usd: a run that may cost more than the cap is refused, even confirmed', async () => {
        const before = starts();
        const res = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: { ...pair, confirm: true, max_usd: 1.99 } });
        assert.strictEqual(res.status, 422, res.text);
        assert.strictEqual(res.json().code, 'bench.run_over_cap');
        assert.match(res.json().detail, /up to \$2\.00, more than your \$1\.99 cap/);
        // Exact, not rounded to cents: one model is $1.00 at most, above a cap of $0.999999.
        const close = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: { ...pair, models: ['model-a'], confirm: true, max_usd: '0.999999' } });
        assert.strictEqual(close.status, 422, close.text);
        assert.strictEqual(starts(), before, 'nothing reached Codes');
    });

    await check('max_usd: a run within the cap still confirms, then starts once with the cap in the answer', async () => {
        const ask = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: { ...pair, max_usd: 2 } });
        assert.strictEqual(ask.status, 409, ask.text);
        assert.strictEqual(ask.json().max_usd, 2);
        const before = starts();
        const go = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: { ...pair, confirm: true, max_usd: '2' } });
        assert.strictEqual(go.status, 202, go.text);
        assert.strictEqual(go.json().max_usd, 2);
        assert.strictEqual(go.json().cost_estimate_usd, 2);
        assert.strictEqual(starts(), before + 1);
        const none = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: { ...pair, confirm: true, max_usd: null } });
        assert.strictEqual(none.status, 202, 'no cap is still allowed');
        assert.strictEqual(none.json().max_usd, undefined);
    });

    await check('the run form has a cap box; over the cap it says so and keeps what was typed', async () => {
        const form = await t.get(`/benchmarks/${id}/run`, { as: alice });
        assert.strictEqual(form.status, 200, form.text);
        assert.match(form.text, /name="max_usd"[^>]*inputmode="decimal"/);
        assert.match(form.text, /Spending cap in dollars \(optional\)/);
        const post = (cap) => t.get(`/benchmarks/${id}/run`, { as: alice, headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams([['models', 'model-a'], ['models', 'model-b'], ['harnesses', 'codex'], ['repeat', '1'], ['confirm', '1'], ['max_usd', cap]]).toString() });
        const before = starts();
        const over = await post('1.50');
        assert.strictEqual(over.status, 422, over.text);
        assert.match(over.text, /role="alert">This run may cost up to \$2\.00, more than your \$1\.50 cap/);
        assert.match(over.text, /name="max_usd"[^>]*value="1\.50"/, 'the typed cap stays in the box');
        const bad = await post('lots');
        assert.strictEqual(bad.status, 400, bad.text);
        assert.match(bad.text, /The spending cap must be a number/);
        assert.strictEqual(starts(), before, 'nothing reached Codes');
        const ask = await t.get(`/benchmarks/${id}/run`, { as: alice, headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams([['models', 'model-a'], ['models', 'model-b'], ['harnesses', 'codex'], ['repeat', '1'], ['max_usd', '5']]).toString() });
        assert.strictEqual(ask.status, 200, ask.text);
        assert.match(ask.text, /may cost up to <b>\$2\.00<\/b> on your own keys, within your <b>\$5\.00<\/b> cap/);
        const go = await post('5');
        assert.strictEqual(go.status, 303, go.text);
        assert.strictEqual(starts(), before + 1);
    });

    // A benchmark with these per-task dollar limits, frozen, for the cap checks below.
    const withLimit = async (title, usd) => {
        const res = await t.get('/api/v1/benchmarks', { bearer: publisher, json: {
            title, description: 'For the cap tests.', kind: 'games.play', tags: [], visibility: 'public',
            tasks: [{ id: 't1', prompt: 'Make a game.', files: [], expected: null, holdout: false }, { id: 't2', prompt: 'Make another.', files: [], expected: null, holdout: false }],
            judges: [{ type: 'game_outcome', version: '1.0', config: {} }], scoring: { method: 'mean', scale: { min: 0, max: 100 } },
            limits: { ms: 60000, tokens: 100000, usd }, matrix: { models: [], harnesses: [] },
        } });
        assert.strictEqual(res.status, 201, res.text);
        const bid = res.json().benchmark.id;
        assert.strictEqual((await t.get(`/api/v1/benchmarks/${bid}/versions`, { bearer: publisher, json: {} })).status, 201);
        return bid;
    };

    await check('max_usd: a per-task dollar limit too large for a float in nano-dollars is over the cap, not a 500', async () => {
        const bid = await withLimit('Huge limit arena', 1e300);
        const before = starts();
        const res = await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: { models: ['m'], harnesses: ['codex'], repeat: 1, confirm: true, max_usd: 5 } });
        assert.strictEqual(res.status, 422, res.text);
        assert.strictEqual(res.json().code, 'bench.run_over_cap');
        assert.match(res.json().detail, /up to \$\d+, more than your \$5\.00 cap/, 'the top cost is a figure, not Infinity');
        const form = await t.get(`/benchmarks/${bid}/run`, { as: alice, headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams([['models', 'm'], ['harnesses', 'codex'], ['repeat', '1'], ['confirm', '1'], ['max_usd', '5']]).toString() });
        assert.strictEqual(form.status, 422, form.text);
        assert.strictEqual(starts(), before, 'nothing reached Codes');
    });

    await check('max_usd: a per-task limit is never rounded down under the cap', async () => {
        // $0.0000000014 a task rounds to 1 nano-dollar; 2 tasks × 20 models × 20 runs = 800 tasks may cost
        // $0.00000112, above a $0.000001 cap, though 800 rounded nano-dollars fit under it.
        const bid = await withLimit('Tiny limit arena', 0.0000000014);
        const models = Array.from({ length: 20 }, (_, i) => `model-${i}`);
        const before = starts();
        const res = await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: { models, harnesses: ['codex'], repeat: 20, confirm: true, max_usd: '0.000001' } });
        assert.strictEqual(res.status, 422, res.text);
        assert.strictEqual(res.json().code, 'bench.run_over_cap');
        assert.strictEqual(starts(), before, 'nothing reached Codes');
        // Exactly at the cap still starts: 2 tasks × $0.25 = $0.50 under a $0.50 cap.
        const exact = await withLimit('Exact limit arena', 0.25);
        const go = await t.get(`/api/v1/benchmarks/${exact}/run`, { as: alice, json: { models: ['m'], harnesses: ['codex'], repeat: 1, max_usd: '0.5' } });
        assert.strictEqual(go.status, 202, go.text);
        assert.strictEqual(starts(), before + 1);
    });

    // From here the fake Codes reads the definition back from Bench as Codes does, by the id Bench handed it.
    codes.bench = { base: t.base, token: publisher };
    const definitionWith = (title, usd) => ({
        title, description: 'For the cap tests.', kind: 'games.play', tags: [], visibility: 'public',
        tasks: [{ id: 't1', prompt: 'Make a game.', files: [], expected: null, holdout: false }, { id: 't2', prompt: 'Make another.', files: [], expected: null, holdout: false }],
        judges: [{ type: 'game_outcome', version: '1.0', config: {} }], scoring: { method: 'mean', scale: { min: 0, max: 100 } },
        limits: { ms: 60000, tokens: 100000, usd }, matrix: { models: [], harnesses: [] },
    });

    await check('max_usd: a version frozen while the start is on its way is not what Codes runs; the checked one is', async () => {
        // $1 cap, 2 tasks × $0.5: fits. The owner freezes version 2 at $100 a task before Codes reads the definition.
        const bid = await withLimit('Race arena', 0.5);
        let v2 = null;
        codes.beforeRead = async () => { v2 = await t.get(`/api/v1/benchmarks/${bid}/versions`, { bearer: publisher, json: definitionWith('Race arena', 100) }); };
        const go = await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: { models: ['m'], harnesses: ['codex'], repeat: 1, max_usd: 1 } });
        assert.strictEqual(v2.status, 201, v2.text);
        assert.strictEqual(go.status, 202, go.text);
        const read = codes.read.at(-1);
        assert.strictEqual(read.id, `${bid}@1`, 'Codes is handed the version that was checked');
        assert.deepStrictEqual([read.status, read.version, read.usd], [200, 1, 0.5], 'Codes runs version 1 at $0.50 a task, not version 2 at $100');
        assert.strictEqual(codes.calls.filter((c) => c.method === 'POST').at(-1).body.benchmark, `${bid}@1`);
    });

    await check('max_usd: a version handed to Codes is not edited in place afterwards, nor while it is on its way', async () => {
        const bid = await withLimit('In-place arena', 0.5);
        // The owner raises version 1's limit in place while the start is on its way to Codes.
        let during = null;
        codes.beforeRead = async () => { during = await t.get(`/api/v1/benchmarks/${bid}`, { bearer: publisher, method: 'PUT', json: { version: 1, limits: { ms: 60000, tokens: 100000, usd: 100 } } }); };
        const go = await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: { models: ['m'], harnesses: ['codex'], repeat: 1, max_usd: 1 } });
        assert.strictEqual(during.status, 409, during.text);
        assert.strictEqual(during.json().code, 'bench.version_frozen');
        assert.strictEqual(go.status, 202, go.text);
        assert.deepStrictEqual([codes.read.at(-1).version, codes.read.at(-1).usd], [1, 0.5], 'Codes reads the limit that was checked');
        const later = await t.get(`/api/v1/benchmarks/${bid}`, { bearer: publisher, method: 'PUT', json: { version: 1, limits: { ms: 60000, tokens: 100000, usd: 100 } } });
        assert.strictEqual(later.status, 409, later.text);
        const now = await t.get(`/api/v1/benchmarks/${bid}@1`, { bearer: publisher });
        assert.strictEqual(now.json().definition.limits.usd, 0.5);
        // A version never started is still edited in place, as before.
        const fresh = await withLimit('Never started arena', 0.5);
        const edit = await t.get(`/api/v1/benchmarks/${fresh}`, { bearer: publisher, method: 'PUT', json: { version: 1, limits: { ms: 60000, tokens: 100000, usd: 0.75 } } });
        assert.strictEqual(edit.status, 200, edit.text);
    });

    await check('max_usd: a version edited between the cap check and the start is refused; nothing reaches Codes', async () => {
        const bid = await withLimit('Edited arena', 0.5);
        const registry = t.ctx.registry;
        const getDefinition = registry.getDefinition;
        // The launcher has read version 1 at $0.5; before it hands the run over, version 1 is raised to $100 in place.
        let edit = null;
        registry.getDefinition = async (...args) => {
            registry.getDefinition = getDefinition;
            const out = await getDefinition(...args);
            edit = await t.get(`/api/v1/benchmarks/${bid}`, { bearer: publisher, method: 'PUT', json: { version: 1, limits: { ms: 60000, tokens: 100000, usd: 100 } } });
            return out;
        };
        const before = starts();
        const api = await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: { models: ['m'], harnesses: ['codex'], repeat: 1, max_usd: 1 } });
        assert.strictEqual(registry.getDefinition, getDefinition);
        assert.strictEqual(edit.status, 200, edit.text);
        assert.strictEqual(api.status, 409, api.text);
        assert.strictEqual(api.json().code, 'bench.version_changed');
        assert.strictEqual(starts(), before, 'nothing reached Codes');
        // Checked again, the new $100 limit is over the $1 cap.
        const again = await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: { models: ['m'], harnesses: ['codex'], repeat: 1, max_usd: 1 } });
        assert.strictEqual(again.status, 422, again.text);
        assert.strictEqual(again.json().code, 'bench.run_over_cap');
        assert.strictEqual(starts(), before, 'nothing reached Codes');
        // The run form, the same: it says so, and does not ask for a confirmation instead.
        const other = await withLimit('Edited form arena', 0.5);
        registry.getDefinition = async (...args) => {
            registry.getDefinition = getDefinition;
            const out = await getDefinition(...args);
            edit = await t.get(`/api/v1/benchmarks/${other}`, { bearer: publisher, method: 'PUT', json: { version: 1, limits: { ms: 60000, tokens: 100000, usd: 100 } } });
            return out;
        };
        const form = await t.get(`/benchmarks/${other}/run`, { as: alice, headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams([['models', 'm'], ['harnesses', 'codex'], ['repeat', '1'], ['confirm', '1'], ['max_usd', '1']]).toString() });
        assert.strictEqual(edit.status, 200, edit.text);
        assert.strictEqual(form.status, 409, form.text);
        assert.match(form.text, /role="alert">This benchmark changed while the run was being checked/);
        assert.doesNotMatch(form.text, /Confirm and start/);
        assert.strictEqual(starts(), before, 'nothing reached Codes');
    });

    await check('max_usd: the same start sent twice at once, or again a moment later, is one run on Codes', async () => {
        const bid = await withLimit('Twice arena', 1);
        const body = { models: ['model-a'], harnesses: ['codex'], repeat: 1, confirm: true, max_usd: 2 };
        const before = starts();
        const [a, b] = await Promise.all([1, 2].map(() => t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: body })));
        assert.deepStrictEqual([a.status, b.status], [202, 202], a.text + b.text);
        assert.strictEqual(a.json().session, b.json().session, 'both answers name the one run');
        assert.strictEqual(starts(), before + 1, 'a $2 cap clicked twice is one $2 run, not two');
        const form = () => t.get(`/benchmarks/${bid}/run`, { as: alice, headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams([['models', 'model-a'], ['harnesses', 'codex'], ['repeat', '1'], ['confirm', '1'], ['max_usd', '2']]).toString() });
        const again = await form();
        assert.strictEqual(again.status, 303, again.text);
        assert.strictEqual(starts(), before + 1, 'the form sent again lands on the same run');
        // Another person, or other choices, are another start.
        const bob = t.network.addUser('bob-twice');
        assert.strictEqual((await t.get(`/api/v1/benchmarks/${bid}/run`, { as: bob, json: body })).status, 202);
        assert.strictEqual((await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: { ...body, max_usd: 3 } })).status, 202);
        assert.strictEqual(starts(), before + 3);
    });

    await check('max_usd: a start Codes refused is not remembered; sent again it reaches Codes again', async () => {
        const bid = await withLimit('Refused arena', 0.25);
        const body = { models: ['m'], harnesses: ['codex'], repeat: 1, max_usd: 1 };
        codes.status = 503;
        const before = starts();
        const failed = await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: body });
        codes.status = 202;
        assert.strictEqual(failed.status, 502, failed.text);
        const go = await t.get(`/api/v1/benchmarks/${bid}/run`, { as: alice, json: body });
        assert.strictEqual(go.status, 202, go.text);
        assert.strictEqual(starts(), before + 2);
    });

    await check('a run Codes publishes for `<id>@<version>` (it names it `<id>@<version>@<version>`) is recorded, once', async () => {
        const bid = await withLimit('Publish arena', 0.25);
        const doc = { id: 'brn_01MAH3B2C6S9B7NM6J568A2QGA', benchmark: `${bid}@1@1`, model: 'm', provider: 'p', route: { provider: 'p', model: 'm' },
            harness: { name: 'codex', version: '1' }, settings: {}, executor: { kind: 'codes', id: 'tsk_1' }, session: `${bid}@1:1:x`,
            tasks: [{ task_id: 't1', score: 50, cost_usd: 0.01, ms: 10, tokens: 10, artifacts: [] }], score: 50, cost_usd: 0.01, ms: 10, tokens: 10 };
        const first = await t.get('/api/v1/runs', { bearer: publisher, json: doc });
        assert.strictEqual(first.status, 201, first.text);
        assert.strictEqual(first.json().run.benchmark, `${bid}@1`);
        assert.strictEqual(first.json().run.provenance, 'verified');
        const again = await t.get('/api/v1/runs', { bearer: publisher, json: doc });
        assert.ok(again.status === 200 || again.status === 201, again.text);
        assert.strictEqual(again.json().run.id, 'brn_01MAH3B2C6S9B7NM6J568A2QGA');
    });

    await check('stop', async () => { await t.close(); codes.close(); });
    done();
})();
