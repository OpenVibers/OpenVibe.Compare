'use strict';
// Task AP: Compare's agent discovery (agent.json, mcp.json), agent-greeting robots, Markdown twins and Link headers.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');

const at = '2026-12-17T10:00:00.000Z';
const comparison = { slug: 'openvibe-plans', title: 'OpenVibe plans', summary: 'Published Billing offers.', updated_at: at, things: [], criteria: [], results: [], sources: [], availability: [], method: 'm' };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://openvibe.exchange/api/v1/arena/rounds')) {
        return new Response(JSON.stringify({ html: '<p>Arena round</p>' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(url, opts);
};
const app = createApp({
    getData: async () => [comparison],
    getCompute: async () => ({ checked_at: at, offers: [], unavailable: 'none' }),
    ai: { comparison: async () => ({ rows: [], tasks: [], updated_at: at }) },
});

test('agent descriptors, MCP card, greeting robots, twins and Link headers', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const manifest = await (await fetch(base + '/.well-known/agent.json')).json();
        assert.equal(manifest.id, 'compare');
        assert.equal(manifest.name, 'OpenVibe.Compare');
        assert.equal(manifest.home, 'https://openvibe.compare');
        assert.equal(manifest.api, 'https://openvibe.compare/api/v1/comparisons');
        assert.equal(manifest.mcp.url, 'https://openvibe.services/mcp');
        assert.equal(manifest.mcp.transport, 'streamable-http');
        const mcp = await (await fetch(base + '/.well-known/mcp.json')).json();
        assert.equal(mcp.site, 'openvibe.compare');
        assert.ok(mcp.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'));
        assert.equal((await fetch(base + '/.well-known/agent.json', { method: 'HEAD' })).status, 200);

        const robots = await (await fetch(base + '/robots.txt')).text();
        assert.ok(robots.startsWith('# Hello, crawlers and AI agents'), 'robots greets agents');
        assert.match(robots, /Accept: text\/markdown/);
        assert.match(robots, /openvibe\.services\/mcp/);
        assert.match(robots, /Allow: \/ai/);
        assert.match(robots, /Sitemap: https:\/\/openvibe\.compare\/sitemap\.xml/);

        const home = await fetch(base + '/');
        const homeHtml = await home.text();
        assert.match(home.headers.get('link') || '', /rel="alternate"; type="text\/markdown"/, 'Link header names the twin');
        assert.match(home.headers.get('link') || '', /llms\.txt/);
        assert.match(homeHtml, /rel="alternate" type="text\/markdown" href="https:\/\/openvibe\.compare\/index\.md"/);

        const twin = await fetch(base + '/index.md');
        assert.equal(twin.status, 200);
        assert.match(twin.headers.get('content-type') || '', /^text\/markdown/);
        const twinText = await twin.text();
        assert.ok(twinText.includes('## For AI agents'), 'named twin carries the For AI agents block');
        assert.ok(twinText.includes('https://openvibe.services/mcp') && twinText.includes('https://openvibe.network/llms.txt'));
        assert.ok(twin.headers.get('etag'));

        const cmpTwin = await fetch(base + '/comparisons/openvibe-plans.md');
        assert.equal(cmpTwin.status, 200);
        assert.match(cmpTwin.headers.get('content-type') || '', /^text\/markdown/);
        assert.ok((await cmpTwin.text()).includes('## For AI agents'));

        const api = manifest.api.replace('https://openvibe.compare', '');
        assert.equal((await fetch(base + api)).status, 200, 'advertised API endpoint answers');

        const css = await fetch(base + '/compare.css');
        assert.equal(css.status, 200);
        assert.equal(css.headers.get('link'), null, 'static files carry no alternate twin link');
        const arena = await fetch(base + '/arena');
        assert.equal(arena.status, 200);
        assert.equal(arena.headers.get('link'), null, 'noindex arena carries no alternate twin link');
        assert.ok(!/rel="alternate" type="text\/markdown"/.test(await arena.text()), 'noindex arena HTML carries no twin link tag');

        const arenaDetail = await fetch(base + '/arena/round-1');
        assert.equal(arenaDetail.status, 200);
        assert.equal(arenaDetail.headers.get('link'), null, 'noindex Arena detail carries no alternate twin link');
        assert.ok(!/rel="alternate" type="text\/markdown"/.test(await arenaDetail.text()), 'noindex Arena detail carries no twin link tag');

        const missing = await fetch(base + '/no-such-page');
        assert.equal(missing.status, 404);
        assert.equal(missing.headers.get('link'), null, 'a missing path carries no alternate twin link');
        assert.ok(!/rel="alternate" type="text\/markdown"/.test(await missing.text()), '404 HTML carries no twin link tag');

        const comparisonPage = await fetch(base + '/comparisons/openvibe-plans');
        assert.equal(comparisonPage.status, 200);
        assert.match(comparisonPage.headers.get('link') || '', /rel="alternate"; type="text\/markdown"/, 'public comparison page carries the twin link');

        const llms = await (await fetch(base + '/llms.txt')).text();
        assert.ok(llms.includes('https://openvibe.compare/.well-known/agent.json'));
        assert.ok(llms.includes('https://openvibe.compare/.well-known/mcp.json'));
        assert.ok(llms.includes('## Command line'), 'command-line section stays in llms');
        assert.equal((llms.match(/## Command line/g) || []).length, 1, 'one command-line section');
    } finally { await new Promise((r) => server.close(r)); }
});
