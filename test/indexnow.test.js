'use strict';
// Task BO (12-17): IndexNow for OpenVibe.Compare (plan-seo-agents-1216). A configured key is served at
// /<key>.txt, public page URLs come from comparisons/things/models (never arena/auth/API/feeds), malformed
// keys disable IndexNow without stopping boot or logging the key, and a data refresh pings changed pages.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');
const { createData } = require('../server/data');
const { publicPagePaths, changedComparisonPaths } = require('../server/indexnow-pages');

const at = '2026-12-17T10:00:00.000Z';
const KEY = 'a'.repeat(16);
const comparisons = [
    { slug: 'openvibe-plans', title: 'OpenVibe plans', summary: 'Published Billing offers.', updated_at: at, things: [{ id: 'thing-1', name: 'Thing 1' }], criteria: [], results: [], sources: [], availability: [], method: 'm' },
    { slug: 'ai-models', title: 'AI models', summary: 'Models.', updated_at: at, things: [{ id: 'maker/m1', name: 'M1' }], criteria: [], results: [], sources: [], availability: [], method: 'm' },
];
const baseOpts = () => ({
    getData: async () => comparisons,
    getCompute: async () => ({ checked_at: at, offers: [], unavailable: 'none' }),
    ai: { comparison: async () => ({ rows: [{ id: 'maker/m1' }, { id: 'maker/m2' }], tasks: [{ id: 'bench-task' }], updated_at: at }) },
});
async function withServer(opts, fn) {
    const app = createApp(opts);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try { await fn(base, app); } finally { await new Promise((r) => server.close(r)); }
}

test('no key: IndexNow is disabled and no key file route exists', async () => {
    await withServer({ ...baseOpts(), indexNowKey: '' }, async (base, app) => {
        assert.equal(app.locals.indexnow.enabled, false);
        assert.equal((await fetch(base + '/abcdef123456.txt')).status, 404);
    });
});

test('malformed key: Compare still boots, IndexNow is disabled, and the log omits the key', async () => {
    const logs = [];
    const bad = 'not a real key!';
    await withServer({ ...baseOpts(), indexNowKey: bad, log: { warn: (m) => logs.push(String(m)) } }, async (base, app) => {
        assert.equal(app.locals.indexnow.enabled, false);
        assert.equal((await fetch(base + '/api/health')).status, 200);
        assert.ok(logs.some((l) => /IndexNow disabled: INDEXNOW_KEY is malformed/.test(l)));
        assert.ok(!logs.join('\n').includes(bad), 'the malformed key value is never logged');
        assert.notEqual((await fetch(base + `/${encodeURIComponent(bad)}.txt`)).status, 200);
    });
});

test('configured key is served and pings public pages with the IndexNow protocol body', async () => {
    const sent = [];
    const fetchImpl = async (url, opts) => { sent.push({ url, method: opts.method, body: JSON.parse(opts.body) }); return { status: 200, headers: { get: () => null } }; };
    await withServer({ ...baseOpts(), indexNowKey: KEY, indexNowFetch: fetchImpl, indexNowForce: true }, async (base, app) => {
        assert.equal(app.locals.indexnow.enabled, true);
        const key = await fetch(`${base}/${KEY}.txt`);
        assert.equal(key.status, 200);
        assert.match(key.headers.get('content-type') || '', /^text\/plain/);
        assert.equal(key.headers.get('cache-control'), 'public, max-age=3600');
        assert.equal(await key.text(), KEY);
        assert.equal((await fetch(base + '/wrongkey12345.txt')).status, 404);

        const urls = await app.locals.indexNowPaths();
        assert.ok(urls.includes('https://openvibe.compare/') && urls.includes('https://openvibe.compare/compute'));
        assert.ok(urls.includes('https://openvibe.compare/comparisons/openvibe-plans'), 'comparison page');
        assert.ok(urls.includes('https://openvibe.compare/things/thing-1'), 'thing page');
        assert.ok(urls.includes('https://openvibe.compare/ai/models/maker%2Fm1'), 'model page');
        assert.ok(urls.includes('https://openvibe.compare/ai/bench-task'), 'AI task page');
        for (const badPath of ['/arena', '/ai/arena', '/api/', '/auth/', '/feed.xml', '/release.json']) {
            assert.ok(!urls.some((u) => u === `https://openvibe.compare${badPath}` || u.startsWith(`https://openvibe.compare${badPath}`)), `${badPath} is not pinged`);
        }

        const sample = urls.slice(0, 3);
        const r = await app.locals.indexnow.ping(sample);
        assert.equal(r.sent, sample.length);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].url, 'https://api.indexnow.org/indexnow');
        assert.equal(sent[0].method, 'POST');
        assert.equal(sent[0].body.host, 'openvibe.compare');
        assert.equal(sent[0].body.key, KEY);
        assert.equal(sent[0].body.keyLocation, `https://openvibe.compare/${KEY}.txt`);
        assert.deepEqual(sent[0].body.urlList, sample);

        const fresh = urls.find((u) => !sample.includes(u));
        assert.equal(app.locals.indexnow.pingSoon([fresh]), 1);
        await app.locals.indexnow.flush();
        assert.equal(sent.length, 2);
        assert.deepEqual(sent[1].body.urlList, [fresh]);
    });
});

test('changed comparisons produce only their paths on a data refresh', async () => {
    const prev = [{ slug: 'a', things: [{ id: 'x' }], results: [{ as_of: '2026-12-16T00:00:00.000Z' }] }, { slug: 'b', things: [{ id: 'y' }], results: [] }];
    const next = [{ slug: 'a', things: [{ id: 'x' }], results: [{ as_of: '2026-12-17T00:00:00.000Z' }] }, { slug: 'b', things: [{ id: 'y' }], results: [] }, { slug: 'c', things: [{ id: 'z' }], results: [] }];
    assert.deepEqual(changedComparisonPaths(next, prev).sort(), ['/comparisons/a', '/comparisons/c', '/things/x', '/things/z']);
    assert.deepEqual(changedComparisonPaths(prev, prev), [], 'unchanged data pings nothing');
    const empty = (updated_at) => [{ slug: 'empty', title: 'Empty', summary: '', updated_at, things: [], criteria: [], results: [], sources: [], availability: [], method: 'm' }];
    assert.deepEqual(changedComparisonPaths(empty('2026-12-17T10:00:00.000Z'), empty('2026-12-17T10:10:00.000Z')), [], 'same empty snapshot with a different refresh time pings nothing');
    assert.deepEqual(publicPagePaths([{ slug: 'ai-models', things: [{ id: 'm/1' }] }], { rows: [{ id: 'm/1' }], tasks: [{ id: 't' }] }).filter((p) => p === '/ai' || p === '/comparisons/ai-models' || p === '/things/m%2F1' || p === '/ai/models/m%2F1' || p === '/ai/t'), ['/ai', '/things/m%2F1', '/ai/models/m%2F1', '/ai/t'], 'ai-models maps to /ai, not /comparisons/ai-models');

    let now = Date.parse('2026-12-17T10:00:00.000Z');
    const calls = [];
    const getData = createData({ fetchImpl: async () => { throw new Error('offline fixture'); }, now: () => now, ttl: 10, onChange: (current, previous) => calls.push({ current: Array.isArray(current), previous: !!previous }) });
    await getData();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].previous, false, 'first build has no previous snapshot');
    now += 11;
    await getData();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(calls.length >= 2 && calls[calls.length - 1].previous === true, 'a refresh calls onChange with the previous snapshot');
});
