'use strict';
// A core count sent as a string is counted only when it is plain digits. Number('0x1') is 1 and Number('2e2') is 200,
// so a feed sending those would put a core count on the page that nobody published. Such a row has no readable size:
// it shows only its memory, keeps its place by price, and is never the cheapest computer.
const test = require('node:test'), assert = require('node:assert/strict');
const { buildCompute, CORE_NOTE, NO_VCPU } = require('../server/compute');
const views = require('../server/compute-views');

const at = '2026-12-29T00:00:00.000Z';
const now = Date.parse('2026-12-29T12:00:00.000Z');
const until = Date.parse('2027-01-05T00:00:00Z');
const row = (id, provider, hourly, extra = {}) => ({ id, provider, region: 'us', kind: 'cpu', ram_mb: 2048, gpu_mb: 0, currency: 'USD', hourly, billing_seconds: 1, checked_at: at, expires_at: until, source: `https://example.com/${provider}`, ...extra });

test('a core count sent as 0x1 or 2e2 is not a count of cores', () => {
    const compute = buildCompute({
        checked_at: at,
        prices: [
            row('hex-core', 'hex', 0.01, { cpu: null, cores: '0x1' }),
            row('exp-core', 'exp', 0.02, { cpu: null, cores: '2e2' }),
            row('digit-core', 'digit', 0.03, { cpu: null, cores: '2' }),
            row('fly-iad-2x2', 'fly', 13.39 / 720, { cpu: 2 }),
        ],
    }, now);
    const byId = (id) => compute.offers.find((o) => o.id === id);
    for (const id of ['hex-core', 'exp-core']) {
        assert.equal(byId(id).cores, null, id);
        assert.equal(byId(id).core_note, null, id);
        assert.equal(byId(id).not_cheapest_because, NO_VCPU, id);
    }
    assert.equal(byId('digit-core').cores, 2, 'plain digits are still a count');
    assert.equal(byId('digit-core').core_note, CORE_NOTE);
    assert.equal(compute.cheapest.cpu, 'fly-iad-2x2');

    const html = views.body(compute, {});
    const card = html.split('data-offer="hex-core"')[1].split('</article>')[0];
    assert.doesNotMatch(card, /\d cores?\b|Priced by the core/);
    assert.match(card, /class="compute-core">Not ranked as the cheapest computer/);
    assert.doesNotMatch(html, /200 cores/);
});
