'use strict';

// /ai/harnesses: what each harness says it can do, from OpenVibe.Codes' harness list, beside Bench's measured effect.
// A flag a harness does not state reads "Not stated", never "no"; Codes down, a body without a list, or rows of which
// none can be read is an unavailable list, never an empty one; the last good list is kept and marked stale; two reads at
// once are one call to Codes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp } = require('../server/app');
const { createAi, normaliseHarnessCatalog } = require('../server/ai-data');
const { build } = require('../server/data');
const views = require('../server/ai-views');

const at = '2026-12-23T00:00:00.000Z';
const CODES = 'https://openvibe.codes/api/v1/harnesses';
const list = {
    harnesses: [
        { id: 'codex', name: 'Codex', provider: 'openai', capabilities: { host_access: true, mcp: true, long_autonomy: true, resume: false, edit: true, review: true, runtimes: ['code'] }, address: { kind: 'cli', target: 'codex' }, price: { amount_usd: 0, unit: 'hour' }, limits: { max_duration_seconds: 14400, max_concurrent_runs: 4, max_context_tokens: 200000 }, byo_key: true },
        { id: 'aider', name: 'Aider', provider: 'aider', capabilities: { host_access: false, mcp: false, long_autonomy: false, resume: false }, address: { kind: 'cli', target: 'aider' }, price: { amount_usd: 0, unit: 'hour' }, limits: { max_duration_seconds: 0, max_concurrent_runs: 2, max_context_tokens: 'lots' } },
        'not a row',
    ],
};
const fit = {
    task_kind: 'code', days: 90, matches: 40, games: 40, models: [], agents: [],
    harnesses: [{ harness: 'codex-old', effect: 90, ci_lower: 60, ci_upper: 120, games: 50 }, { harness: 'codex', effect: 45, ci_lower: 20, ci_upper: 70, games: 110 }],
};
const json = (body) => ({ ok: true, status: 200, json: async () => body });

function fakeBench() {
    return { factors: async () => ({ data: fit, at, stale: false }) };
}

function codes(state) {
    return async (url) => {
        assert.equal(url, CODES, 'only Codes is read here');
        state.calls += 1;
        if (state.wait) await state.wait;
        if (state.down) throw new Error('offline');
        return json(state.body);
    };
}

test('the board shows what each harness says it can do, unstated as unstated, and the measured effect by exact id', async () => {
    const state = { calls: 0, body: list };
    const ai = createAi({ fetchImpl: codes(state), bench: fakeBench(), log: { warn() {} }, now: () => at });
    const server = createApp({ ai, getData: async () => build({}, at), getCompute: async () => ({}), ways: { board: async () => ({}) } }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/ai/harnesses?task_kind=code&days=90`);
        assert.equal(r.status, 200);
        const html = await r.text();
        assert.match(html, /What each harness can do/);
        assert.match(html, /This list does not pick for you: a harness you chose stays your choice\./);
        const codex = html.slice(html.indexOf('<b>Codex</b>'), html.indexOf('<b>Aider</b>'));
        const aider = html.slice(html.indexOf('<b>Aider</b>'), html.indexOf('</ol>', html.indexOf('<b>Aider</b>')));
        assert.match(codex, /<dt>Can<\/dt><dd>edit files, review a change, use MCP tools, work alone for long, reach the host machine<\/dd>/);
        assert.match(codex, /<dt>Cannot<\/dt><dd>resume a run<\/dd>/);
        assert.match(codex, /<dt>Not stated<\/dt><dd>run tools, read images, use a browser, use a desktop<\/dd>/);
        assert.match(codex, /<dt>Runs as<\/dt><dd>Command line · code<\/dd>/);
        assert.match(codex, /<dt>Key<\/dt><dd>Your own provider key<\/dd>/);
        assert.match(codex, /<dt>Context<\/dt><dd>200k tokens<\/dd>/);
        assert.match(codex, /<dt>Longest run<\/dt><dd>4 h<\/dd>/);
        assert.match(codex, /<dt>Effect here<\/dt><dd>\+45 Elo · 110 games<\/dd>/, 'the exact id, not codex-old');
        // Missing is not zero: no key flag, a context that is not a number and a 0 s limit are not stated; no fit row is not a zero effect.
        assert.match(aider, /<dt>Key<\/dt><dd><span class="ai-quiet">Not stated<\/span><\/dd>/);
        assert.match(aider, /<dt>Context<\/dt><dd><span class="ai-quiet">Not stated<\/span><\/dd>/);
        assert.match(aider, /<dt>Longest run<\/dt><dd><span class="ai-quiet">Not stated<\/span><\/dd>/);
        assert.match(aider, /<dt>Effect here<\/dt><dd><span class="ai-quiet">Not in this fit yet<\/span><\/dd>/);
        assert.match(aider, /<dt>Can<\/dt><dd><span class="ai-quiet">Not stated<\/span><\/dd>/);
        assert.match(html, /1 row could not be read and is left out\./);
        assert.doesNotMatch(html, /0 tokens|\+0 Elo/);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('Codes down, a body without a list, or no readable row is unavailable, never an empty list', async () => {
    for (const state of [{ calls: 0, down: true }, { calls: 0, body: { error: 'nope' } }, { calls: 0, body: { harnesses: [null, 'x', { name: 'no id' }] } }]) {
        const ai = createAi({ fetchImpl: codes(state), bench: fakeBench(), log: { warn() {} }, now: () => at });
        const catalog = await ai.harnessCatalog();
        assert.equal(catalog.harnesses, null);
        const html = views.harnesses({ taskKind: 'code', days: 90, fit, catalog });
        assert.match(html, /OpenVibe\.Codes did not answer its harness list\. Nothing is filled in/);
        assert.doesNotMatch(html, /lists no harness right now/);
    }
    assert.deepEqual(normaliseHarnessCatalog({ harnesses: [] }), { harnesses: [], unreadable: 0 }, 'an empty list Codes sent is empty');
    assert.match(views.harnesses({ taskKind: 'code', days: 90, fit, catalog: { harnesses: [], unreadable: 0 } }), /OpenVibe\.Codes lists no harness right now\./);
});

test('the list is held, two reads at once are one call, and the last good list is kept and marked stale when Codes goes away', async () => {
    let clock = Date.parse(at);
    let release;
    const state = { calls: 0, body: list, wait: new Promise((resolve) => { release = resolve; }) };
    const ai = createAi({ fetchImpl: codes(state), bench: fakeBench(), log: { warn() {} }, now: () => new Date(clock).toISOString() });
    const both = Promise.all([ai.harnessCatalog(), ai.harnessCatalog()]);
    release();
    const [a, b] = await both;
    assert.equal(state.calls, 1, 'two reads at once: one call');
    assert.equal(a.harnesses.length, 2);
    assert.deepEqual(a, b);
    state.wait = null;
    await ai.harnessCatalog();
    assert.equal(state.calls, 1, 'held for the page lifetime');
    clock += 3 * 60_000;
    state.down = true;
    const first = await ai.harnessCatalog();
    assert.equal(state.calls, 2, 'past its time it reads again');
    assert.equal(first.harnesses.length, 2, 'the last good copy answers while the fresh read runs');
    await new Promise((resolve) => setImmediate(resolve));
    const stale = await ai.harnessCatalog();
    assert.equal(state.calls, 2, 'a failed refresh is not retried on every request');
    assert.equal(stale.stale, at);
    assert.equal(stale.harnesses.length, 2);
    const html = views.harnesses({ taskKind: 'code', days: 90, fit, catalog: stale });
    assert.match(html, /OpenVibe\.Codes is unavailable\. Showing the last good list, read 2026-12-23 00:00 UTC\./);
    assert.match(html, /<b>Codex<\/b>/);
    state.down = false;
    clock += 3 * 60_000;
    await ai.harnessCatalog();
    assert.equal(state.calls, 3, 'a page lifetime after the failure Codes is asked again');
    await new Promise((resolve) => setImmediate(resolve));
    const back = await ai.harnessCatalog();
    assert.equal(back.stale, null, 'Codes back: fresh again');
    assert.equal(back.read_at, new Date(clock).toISOString());
});

test('past its time, a slow Codes does not hold the page: the last good list answers at once and the fresh one replaces it', async () => {
    let clock = Date.parse(at);
    let calls = 0;
    let body = list;
    let hanging = null;
    // Codes as the real fetch sees it: a reply that has not come yet is given up when the request's signal aborts (3 s).
    const fetchImpl = async (url, { signal } = {}) => {
        assert.equal(url, CODES, 'only Codes is read here');
        calls += 1;
        if (!hanging) return json(body);
        await new Promise((resolve, reject) => {
            hanging.release = resolve;
            hanging.signal = signal;
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return json(body);
    };
    const ai = createAi({ fetchImpl, bench: fakeBench(), log: { warn() {} }, now: () => new Date(clock).toISOString() });
    await ai.harnessCatalog();
    hanging = {};
    body = { harnesses: [list.harnesses[0]] };
    clock += 3 * 60_000;
    const server = createApp({ ai, getData: async () => build({}, at), getCompute: async () => ({}), ways: { board: async () => ({}) } }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/ai/harnesses?task_kind=code&days=90`);
        assert.equal(r.status, 200);
        const html = await r.text();
        assert.equal(calls, 2, 'past its time Codes is read again');
        assert.equal(hanging.signal.aborted, false, 'the page answered while Codes had not, before its timeout');
        assert.match(html, /<b>Aider<\/b>/, 'the last good list');
        assert.doesNotMatch(html, /OpenVibe\.Codes is unavailable/, 'a refresh still running is not a failure');
    } finally {
        if (hanging.release) hanging.release();
        await new Promise((resolve) => server.close(resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
    const fresh = await ai.harnessCatalog();
    assert.equal(calls, 2, 'one read behind the page');
    assert.deepEqual(fresh.harnesses.map((h) => h.id), ['codex'], 'the fresh list replaces the last one');
    assert.equal(fresh.stale, null);
});
