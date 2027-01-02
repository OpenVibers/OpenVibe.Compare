'use strict';

const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const svc = t.network.serviceToken({ sub: 'svc:games', audience: 'openvibe.bench', cap: ['bench.entry.create'] });

    await check('a cookie write from another origin is refused', async () => {
        const r = await t.get('/api/v1/kinds/design.page/tasks', {
            as: alice,
            json: { prompt: 'A page for a robot.', public: true },
            origin: 'https://evil.example',
        });
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(r.json().code, 'bench.cross_site');
    });

    await check('the same cookie write is allowed from this origin', async () => {
        const r = await t.get('/api/v1/kinds/design.page/tasks', {
            as: alice,
            json: { prompt: 'A page for a robot.', public: true },
            origin: t.config.baseUrl,
        });
        assert.strictEqual(r.status, 201, r.text);
    });

    await check('a vote without signing in from openvibe.compare counts when the browser sends no Sec-Fetch-Site', async () => {
        // The vote page is also served on openvibe.compare (Bench mounted in Compare), so a browser with no
        // Sec-Fetch-Site (Safari before 16.4) sends Origin: https://openvibe.compare. That origin is ours too:
        // the vote must count, and another origin's vote on the same page must still be refused.
        const task = await t.get('/api/v1/kinds/design.ui/tasks', { as: alice, json: { prompt: 'A page voted on from Compare.', public: true } });
        assert.strictEqual(task.status, 201, task.text);
        const rr = await t.get('/api/v1/tasks/' + task.json().task.id + '/rounds', { as: alice, json: {} });
        assert.strictEqual(rr.status, 201, rr.text);
        const roundId = rr.json().round.id;
        const e1 = await t.get('/api/v1/rounds/' + roundId + '/entries', { bearer: svc, json: { provider: 'acme', model: 'alpha-1', payload: { html: '<p>a</p>' } } });
        const e2 = await t.get('/api/v1/rounds/' + roundId + '/entries', { bearer: svc, json: { provider: 'beta', model: 'beta-2', payload: { html: '<p>b</p>' } } });
        assert.strictEqual(e1.status, 201, e1.text);
        assert.strictEqual(e2.status, 201, e2.text);
        const page = await t.get('/showcase/round/' + roundId);
        assert.strictEqual(page.status, 200, page.text);
        const anonCookie = String(page.headers.get('set-cookie') || '').split(';')[0];
        assert.ok(anonCookie.startsWith('bench_anon='), 'the visitor gets an anonymous voter cookie: ' + anonCookie);
        const body = 'outcome=A&a=' + encodeURIComponent(e1.json().entry.id) + '&b=' + encodeURIComponent(e2.json().entry.id);
        const votesOf = async () => Number(await t.ctx.s.db.value(
            "SELECT COUNT(*)::int AS n FROM bench_judgements WHERE round_id = $1 AND voter_kind = 'anon'", [roundId]));
        const forged = await t.get('/showcase/round/' + roundId, {
            method: 'POST', cookie: anonCookie, body, origin: 'https://evil.example',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
        });
        assert.strictEqual(forged.status, 302, forged.text);
        assert.strictEqual(await votesOf(), 0, 'a vote from another origin is refused');
        const own = await t.get('/showcase/round/' + roundId, {
            method: 'POST', cookie: anonCookie, body, origin: 'https://openvibe.compare',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
        });
        assert.strictEqual(own.status, 302, own.text);
        assert.strictEqual(own.headers.get('location'), '/showcase/round/' + roundId, 'the vote counted, so the person is back on the round');
        assert.strictEqual(await votesOf(), 1, 'the vote from openvibe.compare counts');
    });

    await check('a Bearer write is unaffected by the Origin header', async () => {
        const r = await t.get('/api/v1/kinds/design.page/tasks', {
            bearer: t.network.userToken(alice),
            json: { prompt: 'A page for a robot.', public: true },
            origin: 'https://evil.example',
        });
        assert.strictEqual(r.status, 201, r.text);
    });

    await check('stop', async () => { await t.close(); });

    done();
})();
