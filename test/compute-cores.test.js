'use strict';
// Computers sold by the core (Exchange's daytona-*-1core-2gb rows, 2026-12-29): `cpu: null, cores: 1`.
// A core is 1 or 2 vCPUs, so a core row shows '1 core', says so, keeps its place in the price order,
// and is never the cheapest computer beside vCPU rows.
const test = require('node:test'), assert = require('node:assert/strict');
const { buildCompute, select, api, CORE_NOTE, NOT_CHEAPEST, NO_VCPU } = require('../server/compute');
const views = require('../server/compute-views');

const at = '2026-12-29T00:00:00.000Z';
const now = Date.parse('2026-12-29T12:00:00.000Z');
const until = Date.parse('2027-01-05T00:00:00Z');
const row = (id, provider, hourly, extra = {}) => ({ id, provider, region: 'us', kind: 'cpu', ram_mb: 2048, gpu_mb: 0, currency: 'USD', hourly, billing_seconds: 1, checked_at: at, expires_at: until, source: `https://example.com/${provider}`, ...extra });
const feed = {
    checked_at: at,
    prices: [
        row('cheap-1core-2gb', 'cheapcore', 0.01, { cpu: null, cores: 1 }),
        row('fly-iad-2x2', 'fly', 13.39 / 720, { cpu: 2 }),
        row('daytona-us-1core-2gb', 'daytona', 0.1332, { cpu: null, cores: 1 }),
        row('bare-2gb', 'bare', 0.05, { cpu: null }),
        row('baseten-2x4', 'baseten', 0.2154, { cpu: 2, ram_mb: 4096 }),
        row('half-core', 'odd', 0.3, { cpu: null, cores: 1.5 }),
        row('zero-core', 'odd', 0.31, { cpu: null, cores: 0 }),
        row('true-core', 'odd', 0.32, { cpu: null, cores: true }),
    ],
};
const compute = buildCompute(feed, now);
const byId = (id) => compute.offers.find((o) => o.id === id);

test('cores is kept as a positive whole number, else null, and a core row carries its note', () => {
    const core = byId('daytona-us-1core-2gb');
    assert.equal(core.cores, 1);
    assert.equal(core.cpu, null);
    assert.equal(core.core_note, CORE_NOTE);
    assert.match(CORE_NOTE, /1 or 2 vCPUs/);
    assert.equal(core.not_cheapest_because, NOT_CHEAPEST);
    for (const id of ['half-core', 'zero-core', 'true-core']) {
        assert.equal(byId(id).cores, null, id);
        assert.equal(byId(id).core_note, null, id);
    }
    const vcpu = byId('fly-iad-2x2');
    assert.equal(vcpu.cores, null);
    assert.equal(vcpu.core_note, null);
    assert.equal(vcpu.not_cheapest_because, null);
});

test('a core row is not the cheapest computer, says why, and keeps its place by price', () => {
    assert.equal(compute.cheapest.cpu, 'fly-iad-2x2', 'the cheaper core row is not ranked beside the vCPU row');
    assert.equal(byId('cheap-1core-2gb').cheapest, false);
    assert.equal(byId('fly-iad-2x2').cheapest, true);
    assert.deepEqual(select(compute, { kind: 'cpu' }).offers.slice(0, 5).map((o) => o.id), ['cheap-1core-2gb', 'fly-iad-2x2', 'bare-2gb', 'daytona-us-1core-2gb', 'baseten-2x4']);
    assert.deepEqual(select(compute, { sort: 'month' }).offers.slice(0, 2).map((o) => o.id), ['cheap-1core-2gb', 'fly-iad-2x2']);
    const only = buildCompute({ checked_at: at, prices: [feed.prices[0], feed.prices[2]] }, now);
    assert.equal(only.cheapest.cpu, null, 'core rows alone make no cheapest computer');
    assert.doesNotMatch(views.body(only, {}), /Cheapest computer/);
});

test('the cards and the table show 1 core with the note where others show 2 vCPU', () => {
    const html = views.body(compute, {});
    const cards = html.split('class="compute-cards"')[1].split('class="compute-table"')[0];
    const card = cards.split('data-offer="daytona-us-1core-2gb"')[1].split('</article>')[0];
    assert.match(card, /1 core · 2 GB/);
    assert.match(card, /Priced by the core/);
    assert.match(card, /class="compute-core">A core is 1 or 2 vCPUs; the provider does not say which\. Not ranked as the cheapest computer/);
    assert.doesNotMatch(card, /Cheapest computer/);
    assert.match(cards.split('data-offer="fly-iad-2x2"')[1].split('</article>')[0], /2 vCPU · 2 GB/);
    const table = html.split('class="compute-table"')[1];
    const tr = table.split('<tr data-offer="cheap-1core-2gb">')[1].split('</tr>')[0];
    assert.match(tr, /<td>1 core · 2 GB<\/td>/);
    assert.match(tr, /A core is 1 or 2 vCPUs/);
    assert.match(tr, /Not ranked as the cheapest computer/);
    assert.match(table.split('<tr data-offer="fly-iad-2x2">')[1].split('</tr>')[0], /<td>2 vCPU · 2 GB<\/td>[\s\S]*Cheapest computer/);
    assert.match(html, /class="compute-best"[\s\S]*Cheapest computer[\s\S]*fly · 2 vCPU · 2 GB/);
});

test('the side-by-side and the Markdown twin say a core is not a vCPU', () => {
    const side = views.body(compute, { pick: 'daytona-us-1core-2gb,fly-iad-2x2' }).split('id="side-by-side"')[1];
    assert.match(side, /<small>1 core · 2 GB<\/small>/);
    assert.match(side, /<td>1 core · 2 GB<br><small>A core is 1 or 2 vCPUs; the provider does not say which\. Not ranked/);
    assert.match(side, /<td>2 vCPU · 2 GB<\/td>/);
    const md = views.markdown(compute, { kind: 'cpu', pick: 'daytona-us-1core-2gb,fly-iad-2x2' });
    assert.match(md, /## daytona 1 core · 2 GB\n\n- Kind: computer\n- Priced by the core: A core is 1 or 2 vCPUs; the provider does not say which\. Not ranked as the cheapest computer/);
    assert.match(md, /## fly 2 vCPU · 2 GB\n\n- Kind: computer\n- Region/);
    assert.match(md, /## cheapcore 1 core · 2 GB[\s\S]*?- Per hour: \$0\.01\n/, 'the cheaper core row is not marked cheapest');
    assert.match(md, /### daytona 1 core · 2 GB\n- [^\n]*priced by the core: A core is 1 or 2 vCPUs/);
});

test('the JSON keeps cores and the notes', () => {
    const body = JSON.parse(JSON.stringify(api(compute)));
    const core = body.offers.find((o) => o.id === 'daytona-us-1core-2gb');
    assert.equal(core.cores, 1);
    assert.equal(core.cpu, null);
    assert.equal(core.core_note, CORE_NOTE);
    assert.equal(core.not_cheapest_because, NOT_CHEAPEST);
    assert.equal(body.cheapest.cpu, 'fly-iad-2x2');
});

test('a row with neither cpu nor cores shows only its memory, no core note, and is not ranked', () => {
    const bare = byId('bare-2gb');
    assert.equal(bare.cpu, null);
    assert.equal(bare.cores, null);
    assert.equal(bare.core_note, null);
    assert.equal(bare.not_cheapest_because, NO_VCPU);
    const html = views.body(compute, { pick: 'bare-2gb,fly-iad-2x2' });
    const card = html.split('data-offer="bare-2gb"')[1].split('</article>')[0];
    assert.match(card, /<dd>2 GB<\/dd>/);
    assert.doesNotMatch(card, /\d cores?\b|Priced by the core|A core is/);
    assert.match(html.split('<tr data-offer="bare-2gb">')[1].split('</tr>')[0], /<td>2 GB<\/td>/);
    assert.match(views.markdown(compute, {}), /## bare 2 GB\n\n- Kind: computer\n- Not ranked as the cheapest computer: the provider does not state how many vCPUs it has\.\n- Region/);
});

// The PR's promise: the cheapest computer is picked from vCPU rows only. A size that cannot be read (half a core,
// a word, no field at all) is not a vCPU row, and must not win by being read as no constraint.
test('a computer whose size cannot be read is never the cheapest, even when it is the lowest price', () => {
    const unsized = [
        row('half-core-cheap', 'odd', 0.001, { cpu: null, cores: 0.5 }),
        row('word-core-cheap', 'odd', 0.002, { cpu: null, cores: '1 core' }),
        row('no-size-cheap', 'odd', 0.003, { cpu: null }),
        row('zero-cpu-cheap', 'odd', 0.004, { cpu: 0 }),
    ];
    const mixed = buildCompute({ checked_at: at, prices: [...unsized, row('fly-iad-2x2', 'fly', 13.39 / 720, { cpu: 2 })] }, now);
    assert.deepEqual(mixed.offers.map((o) => o.id).slice(0, 4), unsized.map((p) => p.id), 'they keep their place by price');
    assert.equal(mixed.cheapest.cpu, 'fly-iad-2x2');
    for (const p of unsized) {
        const o = mixed.offers.find((x) => x.id === p.id);
        assert.equal(o.cheapest, false, p.id);
        assert.equal(o.not_cheapest_because, NO_VCPU, p.id);
        assert.equal(o.core_note, null, p.id);
    }
    assert.equal(JSON.parse(JSON.stringify(api(mixed))).offers[0].not_cheapest_because, NO_VCPU);
    const html = views.body(mixed, { pick: 'half-core-cheap,fly-iad-2x2' });
    const card = html.split('data-offer="half-core-cheap"')[1].split('</article>')[0];
    assert.doesNotMatch(card, /Cheapest computer|Priced by the core/);
    assert.match(card, /class="compute-core">Not ranked as the cheapest computer: the provider does not state how many vCPUs it has\./);
    assert.match(html.split('<tr data-offer="no-size-cheap">')[1].split('</tr>')[0], /<small>Not ranked as the cheapest computer: the provider does not state/);
    assert.match(html.split('id="side-by-side"')[1], /<td>2 GB<br><small>Not ranked as the cheapest computer/);
    assert.match(html, /class="compute-best"[\s\S]*Cheapest computer[\s\S]*fly · 2 vCPU · 2 GB/);
    assert.match(views.markdown(mixed, { pick: 'half-core-cheap,fly-iad-2x2' }), /### odd 2 GB\n- [^\n]*on demand; Not ranked as the cheapest computer: the provider does not state/);
    const alone = buildCompute({ checked_at: at, prices: unsized }, now);
    assert.equal(alone.cheapest.cpu, null, 'unsized rows alone make no cheapest computer');
    assert.doesNotMatch(views.body(alone, {}), /Cheapest computer/);
});
