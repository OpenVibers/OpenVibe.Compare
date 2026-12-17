'use strict';
// RSS and Atom feeds for the updated comparisons (seo.feedXml), ETag/304, head links and llms Feeds line.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');

const at = '2026-12-17T10:00:00.000Z';
const earlier = '2026-12-16T09:00:00.000Z';
const comparisonResults = (asOf) => [{ thing: 'x', criterion: 'y', value: 1, as_of: asOf, source: { label: 'checked', url: 'https://example.com/evidence' } }];
const comparisons = [
    { slug: 'agent-ready', title: 'Agent-ready sites and tools', summary: 'OpenVibe sites and tools checked for MCP, llms.txt and a Markdown twin.', updated_at: at, things: [], criteria: [], results: comparisonResults(at), sources: [], availability: [], method: 'm' },
    { slug: 'openvibe-plans', title: 'OpenVibe plans', summary: 'Published Billing offers.', updated_at: earlier, things: [], criteria: [], results: comparisonResults(earlier), sources: [], availability: [], method: 'm' },
];
const appFor = (data = comparisons) => createApp({
    getData: async () => data,
    getCompute: async () => ({ checked_at: at, offers: [], unavailable: 'none' }),
    ai: { comparison: async () => ({ rows: [], tasks: [], updated_at: at }) },
});
async function withServer(fn, data) {
    const server = appFor(data).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try { await fn(base); } finally { await new Promise((r) => server.close(r)); }
}
const atomProblems = (xml) => {
    const out = [];
    for (const [name, re] of [
        ['root', /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/],
        ['id', /<id>[^<]+<\/id>/], ['title', /<title>[^<]+<\/title>/],
        ['updated', /<updated>2026-12-17T10:00:00\.000Z<\/updated>/],
        ['feed author', /<author><name>OpenVibe\.Compare<\/name><uri>https:\/\/openvibe\.compare\/<\/uri><\/author>/],
    ]) if (!re.test(xml)) out.push(name);
    for (const entry of xml.match(/<entry>[\s\S]*?<\/entry>/g) || []) {
        for (const [name, re] of [['entry id', /<id>[^<]+<\/id>/], ['entry title', /<title>[^<]+<\/title>/], ['entry link', /<link href="https:\/\/openvibe\.compare\/(?:comparisons\/|ai)[^"]*"\/>/], ['entry updated', /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/]]) {
            if (!re.test(entry)) out.push(name);
        }
        if (/<published>/.test(entry)) out.push('entry published (evidence is updated only)');
    }
    return out;
};

test('RSS and Atom list updated comparisons with validators and stable output', async () => {
    await withServer(async (base) => {
        const rss = await fetch(base + '/feed.xml');
        assert.equal(rss.status, 200);
        assert.match(rss.headers.get('content-type'), /^application\/rss\+xml/);
        assert.equal(rss.headers.get('cache-control'), 'public, max-age=300');
        assert.ok(rss.headers.get('etag'));
        const rssText = await rss.text();
        assert.ok(rssText.includes('<rss version="2.0"') && rssText.includes('<lastBuildDate>'));
        assert.ok(!/<item>[\s\S]*<pubDate>[\s\S]*<\/item>/.test(rssText), 'a dated RSS item has no pubDate from the evidence date');
        assert.ok(rssText.includes('Agent-ready sites and tools') && rssText.includes('https://openvibe.compare/comparisons/agent-ready'));
        assert.strictEqual((await fetch(base + '/feed.xml', { headers: { 'if-none-match': rss.headers.get('etag') } })).status, 304);
        assert.strictEqual((await fetch(base + '/feed.xml', { headers: { 'if-none-match': '"stale"' } })).status, 200);

        const atom = await fetch(base + '/feed.atom');
        const again = await fetch(base + '/feed.atom');
        assert.equal(atom.status, 200);
        assert.match(atom.headers.get('content-type'), /^application\/atom\+xml/);
        const atomText = await atom.text();
        assert.deepEqual(atomProblems(atomText), []);
        assert.equal(atomText, await again.text(), 'byte-identical between calls');
        assert.ok(atomText.includes('https://openvibe.compare/comparisons/openvibe-plans'));
        assert.ok((atomText.match(/<entry>/g) || []).length === 2);
        assert.ok(!/<published>/.test(atomText), 'evidence date is updated, never published');
        assert.strictEqual((await fetch(base + '/feed.atom', { headers: { 'if-none-match': atom.headers.get('etag') } })).status, 304);
    });
});

test('feed dates come from evidence, not the cache refresh clock, and stay stable across real data refreshes', async () => {
    const { createData, ENDPOINTS } = require('../server/data');
    const evidenceAt = '2026-12-10T00:00:00.000Z';
    const fixture = {
        market: { offers: [{ model: 'maker/m1', provider_model: 'm1', name: 'Model 1', kind: 'chat', price: { in: 1, out: 2, currency: 'USD', per: '1M tokens' }, price_source: 'https://example.com/prices', price_checked_at: evidenceAt }] },
        quality: { board: { rows: [{ model: 'maker/m1', games: 10, elo: 1200, median_ms: 500 }] } }, runs: { runs: [] }, tickets: { runs: [] },
        harnesses: { harnesses: [{ id: 'codex', name: 'Codex', provider: 'openai' }] },
        plans: { plans: [] }, perf: { rows: [] },
        directorySites: { count: 1, entries: [{ kind: 'sites', slug: 'good', name: 'Good site', website: 'https://good.example/', agent: {
            mcp: { present: true, checked_at: evidenceAt, url: 'https://good.example/.well-known/mcp.json' },
            llms: { present: true, checked_at: evidenceAt, url: 'https://good.example/llms.txt' },
            twin: { present: false, checked_at: evidenceAt, url: 'https://good.example/' },
        } }] },
        directoryTools: { count: 0, entries: [] },
    };
    let now = Date.parse('2026-12-17T10:00:00.000Z');
    const getData = createData({
        now: () => now,
        fetchImpl: async (url) => ({ ok: true, json: async () => fixture[Object.entries(ENDPOINTS).find(([, v]) => v === url)[0]] }),
    });
    const app = createApp({ getData, getCompute: async () => ({ checked_at: at, offers: [], unavailable: 'none' }), ai: { comparison: async () => ({ rows: [], tasks: [], updated_at: at }) } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const first = await fetch(base + '/feed.atom');
        const firstText = await first.text();
        const firstEtag = first.headers.get('etag');
        assert.ok(firstText.includes(`<updated>${evidenceAt}</updated>`), 'evidence date, not the refresh clock');
        assert.ok(!firstText.includes('2026-12-17T10:00:00.000Z'), 'cache refresh time is not a publication date');
        const entries = firstText.match(/<entry>[\s\S]*?<\/entry>/g) || [];
        assert.ok(!entries.some((e) => e.includes('AI coding agents')), 'undated comparison is omitted from Atom');
        for (const entry of entries) {
            const updated = /<updated>([^<]+)<\/updated>/.exec(entry)?.[1];
            assert.ok(updated && Number.isFinite(Date.parse(updated)), 'every Atom entry has a valid updated date');
            assert.notStrictEqual(updated, '2026-12-17T10:00:00.000Z', 'observation/refresh time is not published as the entry date');
        }
        now += 600_001;
        const second = await fetch(base + '/feed.atom');
        const secondText = await second.text();
        assert.equal(second.headers.get('etag'), firstEtag, 'unchanged data keeps the same ETag after a refresh');
        assert.equal(secondText, firstText, 'unchanged data produces the same feed after a refresh');
    } finally { await new Promise((r) => server.close(r)); }
});

test('observation-only measurements omit entry dates and stay stable across refreshes', async () => {
    let now = Date.parse('2026-12-17T10:00:00.000Z');
    const getData = async () => [{
        slug: 'undated', title: 'Undated comparison', summary: 'Only an observation-time measurement.', updated_at: new Date(now).toISOString(),
        things: [{ id: 'x', name: 'X', maker: 'M', url: 'https://example.com/' }], criteria: [], results: [{
            thing: 'x', criterion: 'y', value: 1, as_of: new Date(now).toISOString(), date_source: 'observation',
            source: { label: 'observed now', url: 'https://example.com/observed' },
        }],
    }];
    const app = createApp({ getData, getCompute: async () => ({ checked_at: at, offers: [], unavailable: 'none' }), ai: { comparison: async () => ({ rows: [], tasks: [], updated_at: at }) } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const first = await fetch(base + '/feed.atom');
        const firstText = await first.text();
        const firstEtag = first.headers.get('etag');
        assert.ok(!firstText.includes('2026-12-17T10:00:00.000Z'), 'refresh/observation time is not a publication date');
        assert.match(firstText, /<updated>1970-01-01T00:00:00\.000Z<\/updated>/, 'feed updated falls back to the stable epoch');
        assert.ok(!/<entry>/.test(firstText), 'undated observation-only comparison is omitted from Atom');
        for (const entry of firstText.match(/<entry>[\s\S]*?<\/entry>/g) || []) {
            const updated = /<updated>([^<]+)<\/updated>/.exec(entry)?.[1];
            assert.ok(updated && Number.isFinite(Date.parse(updated)), 'every Atom entry has a valid updated date');
        }
        now += 600_001;
        const second = await fetch(base + '/feed.atom');
        assert.equal(second.headers.get('etag'), firstEtag);
        assert.equal(await second.text(), firstText);
    } finally { await new Promise((r) => server.close(r)); }
});

test('empty feed has a stable updated time and head links and llms name the feeds', async () => {
    await withServer(async (base) => {
        const empty = await fetch(base + '/feed.atom');
        const one = await empty.text();
        const two = await (await fetch(base + '/feed.atom')).text();
        assert.equal(one, two, 'empty feed is byte-identical');
        assert.match(one, /<updated>1970-01-01T00:00:00\.000Z<\/updated>/);
    }, []);
    await withServer(async (base) => {
        const page = await fetch(base + '/comparisons/agent-ready');
        assert.equal(page.status, 200);
        const html = await page.text();
        assert.ok(html.includes('type="application/rss+xml"') && html.includes('href="/feed.xml"'), 'RSS head link');
        assert.ok(html.includes('type="application/atom+xml"') && html.includes('href="/feed.atom"'), 'Atom head link');

        const llms = await (await fetch(base + '/llms.txt')).text();
        assert.match(llms, /Feeds: RSS https:\/\/openvibe\.compare\/feed\.xml · Atom https:\/\/openvibe\.compare\/feed\.atom/);
        assert.strictEqual((llms.match(/## Command line/g) || []).length, 1, 'one Command line section');
    });
});
