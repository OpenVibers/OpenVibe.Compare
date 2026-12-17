'use strict';
// Task AO: Compare's llms.txt carries a Command line section with working curl | jq recipes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');

const at = '2026-12-17T10:00:00.000Z';
const comparison = { slug: 'openvibe-plans', title: 'OpenVibe plans', summary: 'Published Billing offers.', updated_at: at, things: [], criteria: [], results: [], sources: [], availability: [], method: 'm' };
const app = createApp({
    getData: async () => [comparison],
    getCompute: async () => ({ checked_at: at, offers: [], unavailable: 'none' }),
    ai: { comparison: async () => ({ rows: [], tasks: [], updated_at: at }) },
});

test('llms.txt Command line recipes and their API/twin endpoints answer', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const llms = await (await fetch(base + '/llms.txt')).text();
        assert.ok(llms.includes('## Command line'), 'Command line section');
        for (const recipe of [
            'curl -fsS "https://openvibe.compare/api/v1/comparisons" | jq ".comparisons[] | {slug, updated_at}"',
            'curl -fsS "https://openvibe.compare/api/v1/comparisons/openvibe-plans" | jq "{things: (.things | length), results: (.results | length)}"',
            'curl -fsS -H "Accept: text/markdown" "https://openvibe.compare/comparisons/openvibe-plans" | head -20',
        ]) assert.ok(llms.includes(recipe), `missing recipe: ${recipe}`);
        assert.equal((await fetch(base + '/api/v1/comparisons')).status, 200);
        assert.equal((await fetch(base + '/api/v1/comparisons/openvibe-plans')).status, 200);
        const twin = await fetch(base + '/comparisons/openvibe-plans', { headers: { accept: 'text/markdown' } });
        assert.equal(twin.status, 200);
        assert.match(twin.headers.get('content-type') || '', /^text\/markdown/);
    } finally { await new Promise((r) => server.close(r)); }
});
