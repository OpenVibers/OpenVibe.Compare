'use strict';
// RSS and Atom feeds for the updated comparisons (seo.feedXml), ETag/304, head links and llms Feeds line.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');

const at = '2026-12-17T10:00:00.000Z';
const earlier = '2026-12-16T09:00:00.000Z';
const comparisons = [
    { slug: 'agent-ready', title: 'Agent-ready sites and tools', summary: 'OpenVibe sites and tools checked for MCP, llms.txt and a Markdown twin.', updated_at: at, things: [], criteria: [], results: [], sources: [], availability: [], method: 'm' },
    { slug: 'openvibe-plans', title: 'OpenVibe plans', summary: 'Published Billing offers.', updated_at: earlier, things: [], criteria: [], results: [], sources: [], availability: [], method: 'm' },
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
        assert.strictEqual((await fetch(base + '/feed.atom', { headers: { 'if-none-match': atom.headers.get('etag') } })).status, 304);
    });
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
    });
});
