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

test('home keeps its searched description and WebSite SearchAction; unknown comparisons stay 404', async () => {
  const at = '2026-11-10T00:00:00.000Z';
  const fixture = { market: { offers: [1, 2, 3].map(n => ({ model: `maker/m${n}`, name: `Model ${n}`, kind: 'chat', price: { in: n, out: n * 2, currency: 'USD', per: '1M tokens' }, price_source: 'https://example.com/prices', price_checked_at: at })) }, harnesses: { harnesses: [{ id: 'codex', name: 'Codex', provider: 'openai' }] }, runs: { runs: [] }, plans: { plans: [] }, quality: { board: { rows: [] } } };
  const { createApp } = require('../server/app');
  const server = createApp({ getData: async () => build(fixture, at) }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await (await fetch(`${base}/`)).text();
    assert.match(metaOf(home, 'description'), /Compare AI models/);
    const site = ldOf(home).find((x) => x['@type'] === 'WebSite');
    assert.ok(site && site.potentialAction && site.potentialAction['@type'] === 'SearchAction', 'home WebSite SearchAction stays');
    assert.equal((await fetch(`${base}/comparisons/nope`)).status, 404);
  } finally { await new Promise((r) => server.close(r)); }
});
