'use strict';
/**
 * Searched descriptions (M6-1): pages whose route passes no description of their own fell back to one
 * generic line ("Compare things with dated sources…") whatever they were about — the compute page and
 * the legacy comparison pages included. The page helper now takes the description from the structured
 * data the route already builds (a Dataset node's own summary) when it has one, and otherwise uses a
 * searched default that names what Compare compares. The home keeps its searched description and
 * WebSite SearchAction; an unknown comparison stays 404.
 */
const test = require('node:test'), assert = require('node:assert/strict');
const v = require('../server/views');
const { build } = require('../server/data');

const metaOf = (html, name) => (html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`)) || [])[1] || '';
const ldOf = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1].replace(/\\u003c/g, '<')));

test('page() takes its description from the route structured data when there is one', () => {
  const html = v.page('Compute prices', '<p>x</p>', '/compute', [{ '@type': 'Dataset', name: 'Compute prices', description: 'GPU and computer rental prices per hour from OpenVibe.Exchange, checked weekly.' }]);
  assert.equal(metaOf(html, 'description'), 'GPU and computer rental prices per hour from OpenVibe.Exchange, checked weekly.');
  assert.match(html, /property="og:title"/);
});

test('page() default description names what Compare compares, within 160 characters', () => {
  const html = v.page('Anything', '<p>x</p>', '/things/example', []);
  const desc = metaOf(html, 'description');
  assert.match(desc, /Compare AI models/);
  assert.ok(desc.length <= 160, `default description too long (${desc.length})`);
  assert.notEqual(desc, 'Compare things with dated sources, transparent methods and your own priorities.');
});

test('served routes carry their own descriptions, with every upstream client stubbed', async () => {
  const at = '2026-11-10T00:00:00.000Z';
  const fixture = { market: { offers: [1, 2, 3].map(n => ({ model: `maker/m${n}`, name: `Model ${n}`, kind: 'chat', price: { in: n, out: n * 2, currency: 'USD', per: '1M tokens' }, price_source: 'https://example.com/prices', price_checked_at: at })) }, harnesses: { harnesses: [{ id: 'codex', name: 'Codex', provider: 'openai' }] }, runs: { runs: [] }, plans: { plans: [] }, quality: { board: { rows: [] } } };
  const data = build(fixture, at);
  // Every default client is stubbed: the real ones fetch production Exchange/Bench, which must never
  // be touched by a test (hosted logs showed those requests returning 429).
  const compute = {
    source: 'https://openvibe.exchange/compute', page: 'https://openvibe.exchange/compute',
    checked_at: at, checked_days_ago: 0, retrieved_at: at,
    offers: [{ id: 'gpu-1', provider: 'ExampleCloud', gpu: 'RTX 4090', kind: 'gpu', region: 'us', hourly: 0.5, hourly_per_gpu_gb: 0.02, monthly_24_7: 360, interruptible: false }],
    cheapest: { gpu: 'gpu-1' }, expired_count: 0, expired_at: null,
  };
  const { createApp } = require('../server/app');
  const server = createApp({
    getData: async () => data,
    getCompute: async () => compute,
    ai: { comparison: async () => null },
    ways: { board: async () => ({}) },
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await (await fetch(`${base}/`)).text();
    assert.match(metaOf(home, 'description'), /Compare AI models/);
    const site = ldOf(home).find((x) => x['@type'] === 'WebSite');
    assert.ok(site && site.potentialAction && site.potentialAction['@type'] === 'SearchAction', 'home WebSite SearchAction stays');

    const computePage = await (await fetch(`${base}/compute`)).text();
    assert.equal(metaOf(computePage, 'description'), 'What an hour of a GPU or a computer costs at each reviewed provider, from OpenVibe.Exchange.', 'served /compute description is its Dataset summary');

    const legacy = data.find((c) => c.slug !== 'ai-models');
    assert.ok(legacy, 'fixture has a legacy comparison');
    const legacyPage = await (await fetch(`${base}/comparisons/${legacy.slug}`)).text();
    assert.equal(metaOf(legacyPage, 'description'), legacy.summary.replace(/"/g, '&quot;'), 'served legacy comparison description is its own summary');

    assert.equal((await fetch(`${base}/comparisons/nope`)).status, 404);
  } finally { await new Promise((r) => server.close(r)); }
});
