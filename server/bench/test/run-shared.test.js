'use strict';
/**
 * A private benchmark shared with specific people: whoever may read it may start it. The benchmark page and its run
 * form read the share row (http/pages.js readableBenchmark), and so must the launcher behind the form and
 * POST /api/v1/benchmarks/:id/run, or a person it is shared with sees the form, submits and gets "No such benchmark".
 *
 * Under test: the person it is shared with starts it from the form and from the API, as themselves; a stranger still
 * gets 404 and nothing reaches Codes; a failed share lookup is not read as shared; a share taken back while the start
 * was on its way stops it before Codes.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

/** A stand-in for Codes' POST /api/v1/benchmarks/:id/run that keeps every start it is sent. */
function fakeCodes() {
    const codes = { starts: [] };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/api/v1/harnesses') return res.end(JSON.stringify({ harnesses: [{ id: 'codex', label: 'Codex' }] }));
            if (req.method === 'POST' && /^\/api\/v1\/benchmarks\/[^/]+\/run$/.test(req.url)) {
                codes.starts.push({ subject: req.headers['x-ov-subject'], body: JSON.parse(body) });
                res.statusCode = 202;
                return res.end(JSON.stringify({ session: `ses_${codes.starts.length}`, total: 1 }));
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
    const sam = t.network.addUser('sam');
    const share = (id, body) => t.get(`/api/v1/benchmark/${id}/share`, { as: alice, method: 'PUT', headers: { 'x-requested-with': 'ov-share' }, json: body });
    const withBob = { audience: 'people', members: [{ subject: { type: 'user', id: bob.subject }, role: 'viewer' }] };
    const make = async (title) => {
        const made = await t.get('/api/v1/benchmarks', { as: alice, json: {
            title, description: 'Shared with one person.', kind: 'games.play', tags: [], visibility: 'private',
            tasks: [{ id: 't1', prompt: 'Make a game.', files: [], expected: null, holdout: false }],
            judges: [{ type: 'game_outcome', version: '1.0', config: {} }], scoring: { method: 'mean', scale: { min: 0, max: 100 } },
            limits: { ms: 60000, tokens: 100000, usd: 0.5 }, matrix: { models: ['model-a'], harnesses: ['codex'] },
        } });
        assert.strictEqual(made.status, 201, made.text);
        const id = made.json().benchmark.id;
        assert.strictEqual((await t.get(`/api/v1/benchmarks/${id}/versions`, { as: alice, json: {} })).status, 201);
        const put = await share(id, withBob);
        assert.strictEqual(put.status, 200, put.text);
        return id;
    };
    const run = { models: ['model-a'], harnesses: ['codex'], repeat: 1, confirm: true };
    const canView = t.ctx.sharing.canView;

    await check('the person it is shared with starts it from the run form and lands on the run', async () => {
        const id = await make('Shared form bench');
        const form = await t.get(`/benchmarks/${id}/run`, { as: bob });
        assert.strictEqual(form.status, 200, 'bob sees the form');
        const go = await t.get(`/benchmarks/${id}/run`, { as: bob, headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams([['models', 'model-a'], ['harnesses', 'codex'], ['repeat', '1']]).toString() });
        assert.strictEqual(go.status, 303, go.text.slice(0, 300));
        assert.strictEqual(codes.starts.length, 1);
        assert.strictEqual(codes.starts[0].subject, bob.subject, 'Codes runs it as bob');
    });

    await check('the API starts it for the person it is shared with, and still not for a stranger', async () => {
        const id = await make('Shared API bench');
        const before = codes.starts.length;
        const stranger = await t.get(`/api/v1/benchmarks/${id}/run`, { as: sam, json: run });
        assert.strictEqual(stranger.status, 404, stranger.text);
        assert.strictEqual(codes.starts.length, before, 'nothing reached Codes for the stranger');
        const go = await t.get(`/api/v1/benchmarks/${id}/run`, { as: bob, json: run });
        assert.strictEqual(go.status, 202, go.text);
        assert.strictEqual(codes.starts.length, before + 1);
    });

    await check('a share lookup that fails is not read as shared', async () => {
        const id = await make('Lookup down bench');
        const before = codes.starts.length;
        t.ctx.sharing.canView = async () => { throw new Error('share store down'); };
        try {
            const res = await t.get(`/api/v1/benchmarks/${id}/run`, { as: bob, json: run });
            assert.strictEqual(res.status, 404, res.text);
        } finally { t.ctx.sharing.canView = canView; }
        assert.strictEqual(codes.starts.length, before);
    });

    await check('a share taken back while the start was on its way stops it before Codes', async () => {
        const id = await make('Taken back bench');
        const before = codes.starts.length;
        let calls = 0;
        // The first check says yes; the owner takes the share back right after it, before the start reaches Codes.
        t.ctx.sharing.canView = async (...args) => {
            const yes = await canView(...args);
            if (++calls === 1) assert.strictEqual((await share(id, { audience: 'private' })).status, 200);
            return yes;
        };
        try {
            const res = await t.get(`/api/v1/benchmarks/${id}/run`, { as: bob, json: run });
            assert.strictEqual(res.status, 404, res.text);
        } finally { t.ctx.sharing.canView = canView; }
        assert.ok(calls >= 2, 'the share was asked again before the send');
        assert.strictEqual(codes.starts.length, before, 'nothing reached Codes');
    });

    await done();
    await t.close();
    codes.close();
})();
