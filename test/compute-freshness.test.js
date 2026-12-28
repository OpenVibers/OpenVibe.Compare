'use strict';
// Historical display only. No Compare server, agent, account or real feed requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { parseHTML } = createRequire(require.resolve('openvibe-shared/package.json'))('linkedom');
const { buildCompute, createCompute, select, api } = require('../server/compute');
const views = require('../server/compute-views');
const { home, computeCard } = require('../server/views');

const at = '2026-12-19T00:00:00Z';
const due = Date.parse('2026-12-26T00:00:00Z');
const reading = (id, hourly, expires_at) => ({ id, provider: id, kind: 'gpu', gpu: 'Fixture GPU', gpu_mb: 1024,
    hourly, checked_at: at, expires_at, source: 'https://example.test/reading' });
const feed = { checked_at: at, prices: [reading('Early', 1, due), reading('Later', 2, due + 100)] };
const ids = (compute, sort = 'hourly') => select(compute, { sort }).offers.map(o => o.id);

function noBest(c) {
    assert.equal(c.cheapest.gpu, null);
    assert.equal(api(c).cheapest.gpu, null);
    assert.ok(c.offers.every(o => !o.cheapest));
    assert.doesNotMatch(views.body(c, {}), /class="compute-best"|Cheapest GPU/);
    assert.doesNotMatch(views.markdown(c, {}), /cheapest of its kind/);
    assert.doesNotMatch(home([], c), /cheapest GPU/);
    assert.doesNotMatch(computeCard(c), /cheapest GPU/);
}

test('freshness: exact review cutoff excludes the expired reading in all public formats', () => {
    const before = buildCompute(feed, due - 1);
    assert.equal(before.cheapest.gpu, 'Early');
    assert.deepEqual(ids(before), ['Early', 'Later']);
    assert.match(views.body(before, {}), /class="compute-best" href="#offer-Early"/);
    assert.match(views.markdown(before, {}), /cheapest of its kind/);
    assert.match(home([], before), /cheapest GPU/);
    const mixed = buildCompute(feed, due);
    assert.equal(mixed.cheapest.gpu, 'Later', 'exact cutoff is already overdue');
    assert.equal(api(mixed).expired_count, 1);
    assert.ok(mixed.offers.find(o => o.id === 'Early').expired);
    for (const sort of ['hourly', 'month', 'gpu-hour']) assert.deepEqual(ids(mixed, sort), ['Later', 'Early']);
    assert.match(views.body(mixed, {}), /class="compute-best" href="#offer-Later"/);
    assert.doesNotMatch(views.body(mixed, {}), /class="compute-best" href="#offer-Early"/);
    assert.match(views.body(mixed, {}), /Review overdue/);
    const doc = parseHTML(views.body(mixed, {})).document;
    const displayed = selector => Array.from(doc.querySelectorAll(selector)).map(el => el.getAttribute('data-offer'));
    assert.deepEqual(displayed('.compute-card[data-offer]'), ['Later', 'Early'], 'phone cards put current readings first');
    assert.deepEqual(displayed('.compute-table tr[data-offer]'), ['Later', 'Early'], 'desktop table follows the same order');
    assert.deepEqual(api(mixed).offers.map(o => o.id), ['Later', 'Early']);
    assert.match(views.markdown(mixed, {}), /review due: 2026-12-26 \(passed\)/);
    assert.equal(buildCompute({ checked_at: at, prices: [...feed.prices].reverse() }, due).cheapest.gpu, 'Later');
    const all = buildCompute(feed, due + 100);
    assert.equal(all.expired_count, 2);
    noBest(all);
    assert.match(views.body(all, {}), /passed the review date/);
});

test('only known, current readings may receive a best badge; unknowns remain historical', () => {
    const extra = { checked_at: at, prices: [reading('Unknown', .1, undefined), ...feed.prices] };
    const current = buildCompute(extra, due - 1);
    assert.equal(current.cheapest.gpu, 'Early');
    assert.equal(ids(current).at(-1), 'Unknown');
    assert.match(views.body(current, {}), /Review date unknown/);
    assert.equal(current.expired_count, 0, 'missing date is not falsely stated as passed');
    noBest(buildCompute(extra, due + 100));
    noBest(buildCompute({ checked_at: at, prices: [] }, due));
    noBest(buildCompute(null, due));
});

test('warm feed keeps retrieval time and re-evaluates current display status at the deadline', async () => {
    let clock = due - 1, calls = 0;
    const before = JSON.stringify(feed);
    const get = createCompute({ now: () => clock, fetchImpl: async () => {
        calls++;
        return { ok: true, json: async () => feed };
    } });
    const [a, b] = await Promise.all([get(), get()]);
    assert.equal(calls, 1);
    assert.equal(a.cheapest.gpu, 'Early');
    assert.equal(b.cheapest.gpu, 'Early');
    clock = due;
    const mixed = await get();
    assert.equal(mixed.cheapest.gpu, 'Later');
    assert.equal(mixed.expired_count, 1);
    assert.deepEqual(ids(mixed), ['Later', 'Early']);
    assert.equal(mixed.retrieved_at, a.retrieved_at);
    clock = due + 100;
    const all = await get();
    noBest(all);
    assert.equal(all.expired_count, 2);
    assert.equal(all.retrieved_at, a.retrieved_at);
    assert.equal(calls, 1, 'one cached source read, no refetch to update expiry');
    assert.equal(JSON.stringify(feed), before);
    assert.equal(a.cheapest.gpu, 'Early', 'already-served snapshot not changed in place');
});
