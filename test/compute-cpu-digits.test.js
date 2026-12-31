'use strict';
// A vCPU count sent as a string (or as a one-item list, which Number() reads the same way) is counted only when it is
// plain digits: Number('2e2') is 200 and Number('0x1') is 1, so a feed sending those would put a size on the page that
// nobody published, and the row could win the cheapest computer. Such a row has no readable size: it shows only its
// memory, keeps its place by price, and is never the cheapest computer.
const test = require('node:test'), assert = require('node:assert/strict');
const { buildCompute, select, api, NO_VCPU } = require('../server/compute');
const views = require('../server/compute-views');

const at = '2026-12-29T00:00:00.000Z';
const now = Date.parse('2026-12-29T12:00:00.000Z');
const until = Date.parse('2027-01-05T00:00:00Z');
const row = (id, provider, hourly, extra = {}) => ({ id, provider, region: 'us', kind: 'cpu', ram_mb: 2048, gpu_mb: 0, currency: 'USD', hourly, billing_seconds: 1, checked_at: at, expires_at: until, source: `https://example.com/${provider}`, ...extra });

const compute = buildCompute({
    checked_at: at,
    prices: [
        row('exp-cpu-cheap', 'exp', 0.001, { cpu: '2e2' }),
        row('hex-cpu-cheap', 'hex', 0.002, { cpu: '0x1' }),
        row('list-cpu-cheap', 'list', 0.003, { cpu: ['2e2'] }),
        row('fly-iad-2x2', 'fly', 13.39 / 720, { cpu: 2 }),
        row('digit-cpu', 'digit', 0.03, { cpu: '2' }),
    ],
}, now);
const byId = (id) => compute.offers.find((o) => o.id === id);

test('a vCPU count sent as 2e2 or 0x1 is not a count of vCPUs', () => {
    for (const id of ['exp-cpu-cheap', 'hex-cpu-cheap', 'list-cpu-cheap']) {
        assert.equal(byId(id).cpu, null, id);
        assert.equal(byId(id).core_note, null, id);
        assert.equal(byId(id).not_cheapest_because, NO_VCPU, id);
        assert.equal(byId(id).cheapest, false, id);
    }
    assert.equal(byId('digit-cpu').cpu, 2, 'plain digits are still a count');
    assert.equal(byId('digit-cpu').not_cheapest_because, null);
    assert.equal(byId('fly-iad-2x2').cpu, 2);
    assert.equal(compute.cheapest.cpu, 'fly-iad-2x2', 'the cheapest computer is a row with a stated vCPU count');
});

test('such a row keeps its place by price and is not ranked beside a vCPU row', () => {
    assert.deepEqual(select(compute, { kind: 'cpu' }).offers.map((o) => o.id), ['exp-cpu-cheap', 'hex-cpu-cheap', 'list-cpu-cheap', 'fly-iad-2x2', 'digit-cpu']);
    const body = JSON.parse(JSON.stringify(api(compute)));
    assert.equal(body.offers.find((o) => o.id === 'exp-cpu-cheap').cpu, null);
    assert.equal(body.offers.find((o) => o.id === 'exp-cpu-cheap').not_cheapest_because, NO_VCPU);
});

test('the page, the table and the Markdown twin show no size nobody published', () => {
    const html = views.body(compute, { pick: 'exp-cpu-cheap,fly-iad-2x2' });
    assert.doesNotMatch(html, /200 vCPU|1 vCPU/);
    const card = html.split('data-offer="exp-cpu-cheap"')[1].split('</article>')[0];
    assert.match(card, /<dd>2 GB<\/dd>/);
    assert.match(card, /class="compute-core">Not ranked as the cheapest computer: the provider does not state how many vCPUs it has\./);
    assert.doesNotMatch(card, /Cheapest computer|Priced by the core/);
    assert.match(html.split('<tr data-offer="exp-cpu-cheap">')[1].split('</tr>')[0], /<td>2 GB<\/td>/);
    assert.match(html, /class="compute-best"[\s\S]*Cheapest computer[\s\S]*fly · 2 vCPU · 2 GB/);
    const md = views.markdown(compute, {});
    assert.doesNotMatch(md, /200 vCPU|1 vCPU/);
    assert.match(md, /## exp 2 GB\n\n- Kind: computer\n- Not ranked as the cheapest computer: the provider does not state how many vCPUs it has\.\n- Region/);
});
