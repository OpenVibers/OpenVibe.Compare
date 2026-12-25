'use strict';

/**
 * A started benchmark matrix on openvibe.codes (plan 276, behind BENCH_CODES_SESSIONS): Bench reads Codes'
 * GET /api/v1/benchmarks/sessions/:session and shows "n waiting", and "Cancel all" calls the cancel route.
 *
 * Under test: off by default (the form still lands on Codes' task list, the page is 404 and Codes is never asked);
 * on, the form lands on the matrix page and the API names it; the read goes out with Bench's own codes.task.read token
 * for the signed-in person; a failed, moved or old-shape answer shows no invented count; another person's matrix is
 * 404; signed out nothing is asked; Cancel all sends codes.task.cancel once per press and a cross-site post is
 * refused; a cancel Codes did not confirm (a failure, a move, a 200 without its counts) is not shown as cancelled; a
 * benchmark made private or erased after the start leaves the run its starter's to see and cancel.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const capOf = (header) => {
    const token = String(header || '').replace(/^Bearer /, '');
    try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).cap || []; } catch { return []; }
};

function fakeCodes() {
    const calls = [];
    const elsewhere = { calls: [], url: '' };
    const other = http.createServer((req, res) => { elsewhere.calls.push({ url: req.url, headers: req.headers }); res.setHeader('content-type', 'application/json'); res.end('{"total":8,"running":0,"waiting":0,"ended":8}'); });
    other.listen(0, '127.0.0.1', () => { elsewhere.url = `http://127.0.0.1:${other.address().port}`; });
    const mode = { read: 'ok', cancel: 'ok' };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            calls.push({ method: req.method, url: req.url, headers: req.headers });
            res.setHeader('content-type', 'application/json');
            const send = (status, doc) => { res.statusCode = status; res.end(JSON.stringify(doc)); };
            if (req.url === '/api/v1/harnesses') return send(200, { harnesses: [{ id: 'codex', label: 'Codex' }] });
            const start = req.url.match(/^\/api\/v1\/benchmarks\/([^/]+)\/run$/);
            if (start && req.method === 'POST') return send(202, { session: `${decodeURIComponent(start[1])}:1766500000000:k3x9qa`, tasks: [], task: null, total: 8, running: 3, ended: 0, waiting: 5, limit: 3 });
            const at = req.url.match(/^\/api\/v1\/benchmarks\/sessions\/([^/]+)(\/cancel)?$/);
            if (!at) return send(404, {});
            const m = at[2] ? mode.cancel : mode.read;
            if (m === 'missing') return send(404, { code: 'codes.bench_session_unknown' });
            if (m === 'fail') return send(500, { code: 'internal' });
            if (m === 'moved') { res.statusCode = 308; res.setHeader('location', elsewhere.url + req.url); return res.end(); }
            if (m === 'old') return send(200, { session: decodeURIComponent(at[1]), tasks: [], total: 8 });
            if (m === 'done') return send(200, { session: decodeURIComponent(at[1]), tasks: [], total: 8, running: 0, ended: 8, waiting: 0, limit: 3 });
            if (at[2] && m === 'blank') return send(200, {});
            if (at[2] && m === 'again') return send(200, { session: decodeURIComponent(at[1]), tasks: [], total: 8, running: 0, ended: 8, waiting: 0, limit: 3, cancelled: 0, stopped: 0 });
            if (at[2]) return send(200, { session: decodeURIComponent(at[1]), tasks: [], total: 8, running: 0, ended: 8, waiting: 0, limit: 3, cancelled: 2, stopped: 3 });
            return send(200, { session: decodeURIComponent(at[1]), tasks: [], total: 8, running: 3, ended: 3, waiting: 2, limit: 3 });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, calls, mode, elsewhere, close: () => { server.close(); other.close(); } })));
}

(async () => {
    const codes = await fakeCodes();
    const t = await boot({ env: { CODES_BENCH_RUN_URL: codes.url } });
    const alice = t.network.addUser('alice');
    const publisher = t.network.serviceToken({ sub: 'svc:codes', audience: 'openvibe.bench', cap: ['bench.run.publish', 'bench.benchmark.write'] });
    const created = await t.get('/api/v1/benchmarks', { bearer: publisher, json: {
        title: 'Session arena', description: 'For the session page tests.', kind: 'games.play', tags: [], visibility: 'public',
        tasks: [{ id: 't1', prompt: 'Make a game.', files: [], expected: null, holdout: false }, { id: 't2', prompt: 'Make another.', files: [], expected: null, holdout: false }],
        judges: [{ type: 'game_outcome', version: '1.0', config: {} }], scoring: { method: 'mean', scale: { min: 0, max: 100 } },
        limits: { ms: 60000, tokens: 100000, usd: 0.5 }, matrix: { models: ['model-a'], harnesses: ['codex'] },
    } });
    assert.strictEqual(created.status, 201, created.text);
    const id = created.json().benchmark.id;
    assert.strictEqual((await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: publisher, json: {} })).status, 201);
    // Codes names the session after the ref Bench hands it, `<id>@<version>` since a start runs its checked version.
    const session = `${id}@1:1766500000000:k3x9qa`;
    const pagePath = `/benchmarks/${encodeURIComponent(id)}/sessions/${encodeURIComponent(session)}`;
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    // The same start sent again within a minute gets its first answer back (#308), so the switched-off start is another
    // choice (repeat=2) than the switched-on one.
    const startForm = (repeat = 1) => t.get(`/benchmarks/${encodeURIComponent(id)}/run`, { as: alice, body: `models=model-a&harnesses=codex&repeat=${repeat}&confirm=1`, headers: form });
    const sessionCalls = () => codes.calls.filter((c) => c.url.startsWith('/api/v1/benchmarks/sessions/'));
    const text = (res) => res.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

    await check('off by default: the form lands on Codes\' task list and the page is 404, Codes never asked', async () => {
        assert.strictEqual(t.config.codesSessions, false);
        const go = await startForm(2);
        assert.strictEqual(go.status, 303, go.text);
        assert.strictEqual(go.headers.get('location'), `${codes.url}/tasks`);
        assert.strictEqual((await t.get(pagePath, { as: alice })).status, 404);
        assert.strictEqual((await t.get(`${pagePath}/cancel`, { as: alice, body: 'go=1', headers: form })).status, 404);
        assert.strictEqual(sessionCalls().length, 0);
    });

    t.config.codesSessions = true;

    await check('on: the form lands on the matrix page, and the API names it', async () => {
        const go = await startForm();
        assert.strictEqual(go.status, 303, go.text);
        assert.strictEqual(go.headers.get('location'), pagePath);
        assert.ok(codes.calls.some((c) => c.method === 'POST' && c.url === `/api/v1/benchmarks/${encodeURIComponent(`${id}@1`)}/run`), 'Codes is handed the checked version');
        const api = await t.get(`/api/v1/benchmarks/${id}/run`, { as: alice, json: { models: ['model-a'], harnesses: ['codex'], repeat: 1, confirm: true } });
        assert.strictEqual(api.status, 202, api.text);
        assert.strictEqual(api.json().session_url, `https://bench.openvibe.services${pagePath}`);
    });

    await check('the page reads Codes as Bench for alice and shows 2 waiting, 3 running, and Cancel all', async () => {
        const before = sessionCalls().length;
        const res = await t.get(pagePath, { as: alice });
        assert.strictEqual(res.status, 200, res.text);
        assert.match(text(res), /2 waiting · 3 running/);
        assert.match(res.text, /<button class="bm-btn" type="submit">Cancel all<\/button>/);
        assert.match(text(res), /At most 3 of your benchmark tasks run at once/);
        const call = sessionCalls().slice(before);
        assert.strictEqual(call.length, 1);
        assert.strictEqual(call[0].method, 'GET');
        assert.strictEqual(call[0].url, `/api/v1/benchmarks/sessions/${encodeURIComponent(session)}`);
        assert.strictEqual(call[0].headers['x-ov-subject'], alice.subject);
        assert.deepStrictEqual(capOf(call[0].headers.authorization), ['codes.task.read']);
        assert.strictEqual(call[0].headers['x-ov-user-token'], undefined, 'the person\'s own token is not sent');
    });

    for (const [m, why] of [['fail', 'a failed read'], ['moved', 'a route moved elsewhere'], ['old', 'an answer without the counts']]) {
        await check(`${why} shows no count, never 0 waiting, and keeps Cancel all`, async () => {
            codes.mode.read = m;
            const res = await t.get(pagePath, { as: alice });
            assert.strictEqual(res.status, 200, res.text);
            assert.doesNotMatch(text(res), /0 waiting|All 8 tasks ended/);
            assert.match(text(res), m === 'old' ? /Codes did not say how many tasks run or wait/ : /Codes did not answer/);
            assert.match(res.text, />Cancel all</);
        });
    }
    codes.mode.read = 'ok';

    await check('a moved route is not followed: the token and the person never reach the other host', async () => {
        assert.strictEqual(codes.elsewhere.calls.length, 0);
    });

    await check('a matrix that is not hers is 404; signed out asks nothing; another benchmark\'s session is 404', async () => {
        codes.mode.read = 'missing';
        assert.strictEqual((await t.get(pagePath, { as: alice })).status, 404);
        codes.mode.read = 'ok';
        const before = sessionCalls().length;
        const out = await t.get(pagePath);
        assert.strictEqual(out.status, 200);
        assert.match(text(out), /Sign in first/);
        assert.doesNotMatch(out.text, /Cancel all/);
        assert.strictEqual((await t.get(`/benchmarks/${encodeURIComponent(id)}/sessions/${encodeURIComponent('other:1:x')}`, { as: alice })).status, 404);
        // Only `<id>:…` or `<id>@<version>:…` is this benchmark's: a longer id, a non-number version or no ':' is not.
        for (const look of [`${id}x:1:x`, `${id}@x:1:x`, `${id}@0:1:x`, `${id}@1`, `${id}@:1:x`]) {
            assert.strictEqual((await t.get(`/benchmarks/${encodeURIComponent(id)}/sessions/${encodeURIComponent(look)}`, { as: alice })).status, 404, look);
        }
        assert.strictEqual(sessionCalls().length, before);
    });

    await check('a session Codes named before a start ran its checked version (`<id>:…`) is still read', async () => {
        const legacy = `${id}:1766400000000:old1aa`;
        const before = sessionCalls().length;
        const res = await t.get(`/benchmarks/${encodeURIComponent(id)}/sessions/${encodeURIComponent(legacy)}`, { as: alice });
        assert.strictEqual(res.status, 200, res.text);
        assert.match(text(res), /2 waiting · 3 running/);
        assert.deepStrictEqual(sessionCalls().slice(before).map((c) => c.url), [`/api/v1/benchmarks/sessions/${encodeURIComponent(legacy)}`]);
    });

    await check('a finished matrix says so and offers no Cancel all', async () => {
        codes.mode.read = 'done';
        const res = await t.get(pagePath, { as: alice });
        assert.match(text(res), /All 8 tasks ended/);
        assert.doesNotMatch(res.text, />Cancel all</);
        codes.mode.read = 'ok';
    });

    await check('Cancel all sends codes.task.cancel once for alice and shows what stopped', async () => {
        const before = sessionCalls().length;
        const res = await t.get(`${pagePath}/cancel`, { as: alice, body: 'go=1', headers: form });
        assert.strictEqual(res.status, 200, res.text);
        assert.match(text(res), /Cancelled\. 2 waiting tasks will not start\. 3 running tasks stopped\./);
        assert.match(text(res), /All 8 tasks ended/);
        const call = sessionCalls().slice(before);
        assert.strictEqual(call.length, 1);
        assert.strictEqual(call[0].method, 'POST');
        assert.strictEqual(call[0].url, `/api/v1/benchmarks/sessions/${encodeURIComponent(session)}/cancel`);
        assert.strictEqual(call[0].headers['x-ov-subject'], alice.subject);
        assert.deepStrictEqual(capOf(call[0].headers.authorization), ['codes.task.cancel']);
    });

    await check('a second press (a double click) says nothing was left, not "0 waiting tasks will not start"', async () => {
        codes.mode.cancel = 'again';
        const res = await t.get(`${pagePath}/cancel`, { as: alice, body: 'go=1', headers: form });
        assert.strictEqual(res.status, 200, res.text);
        assert.match(text(res), /Nothing was left to stop/);
        assert.doesNotMatch(text(res), /Cancelled\./);
        codes.mode.cancel = 'ok';
    });

    await check('a cross-site or signed-out cancel reaches nothing', async () => {
        const before = sessionCalls().length;
        assert.strictEqual((await t.get(`${pagePath}/cancel`, { as: alice, body: 'go=1', headers: form, origin: 'https://evil.example' })).status, 403);
        const out = await t.get(`${pagePath}/cancel`, { body: 'go=1', headers: { ...form, origin: 'https://bench.openvibe.services' } });
        assert.match(text(out), /Sign in first/);
        assert.strictEqual(sessionCalls().length, before);
    });

    await check('a cancel Codes did not confirm is not shown as cancelled', async () => {
        for (const m of ['fail', 'moved']) {
            codes.mode.cancel = m;
            const res = await t.get(`${pagePath}/cancel`, { as: alice, body: 'go=1', headers: form });
            assert.strictEqual(res.status, 502, res.text);
            assert.match(text(res), /Codes did not confirm the cancel/);
            assert.doesNotMatch(text(res), /Cancelled\./);
            assert.match(text(res), /2 waiting · 3 running/, 'it reads the matrix again');
        }
        codes.mode.cancel = 'ok';
    });

    await check('a cancel answered 200 without its counts is not shown as cancelled', async () => {
        codes.mode.cancel = 'blank';
        const res = await t.get(`${pagePath}/cancel`, { as: alice, body: 'go=1', headers: form });
        assert.strictEqual(res.status, 502, res.text);
        assert.match(text(res), /Codes did not confirm the cancel/);
        assert.doesNotMatch(text(res), /Cancelled\./);
        assert.match(text(res), /2 waiting · 3 running/, 'it reads the matrix again');
        codes.mode.cancel = 'ok';
    });

    await check('a benchmark made private or erased after the start: its starter still sees the run and Cancel all reaches Codes', async () => {
        const bm = await t.ctx.registry.getBenchmark(id);
        assert.ok((await t.ctx.registry.setVisibility(id, { visibility: 'private', subject: bm.owner })).ok);
        const before = sessionCalls().length;
        const res = await t.get(pagePath, { as: alice });
        assert.strictEqual(res.status, 200, res.text);
        assert.match(text(res), /2 waiting · 3 running/);
        assert.doesNotMatch(res.text, /Session arena/, 'the benchmark she may no longer see is not named');
        const stop = await t.get(`${pagePath}/cancel`, { as: alice, body: 'go=1', headers: form });
        assert.strictEqual(stop.status, 200, stop.text);
        assert.match(text(stop), /Cancelled\. 2 waiting tasks will not start\. 3 running tasks stopped\./);
        const call = sessionCalls().slice(before);
        assert.deepStrictEqual(call.map((c) => c.method), ['GET', 'POST']);
        assert.ok(call.every((c) => c.headers['x-ov-subject'] === alice.subject));
        // Codes still decides whose run it is: not hers is 404, signed out shows nothing of it.
        codes.mode.read = 'missing'; codes.mode.cancel = 'missing';
        assert.strictEqual((await t.get(pagePath, { as: alice })).status, 404);
        assert.strictEqual((await t.get(`${pagePath}/cancel`, { as: alice, body: 'go=1', headers: form })).status, 404);
        codes.mode.read = 'ok'; codes.mode.cancel = 'ok';
        const out = await t.get(pagePath);
        assert.match(text(out), /Sign in first/);
        assert.doesNotMatch(out.text, /Session arena|Cancel all/);
        const gone = `/benchmarks/gone/sessions/${encodeURIComponent('gone:1766500000000:k3x9qa')}`;
        const erased = await t.get(`${gone}/cancel`, { as: alice, body: 'go=1', headers: form });
        assert.strictEqual(erased.status, 200, erased.text);
        assert.match(text(erased), /Cancelled\. 2 waiting tasks will not start/);
    });

    await check('stop', async () => { await t.close(); codes.close(); });
    done();
})();
