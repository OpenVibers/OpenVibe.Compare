'use strict';
/**
 * /ai/tasks (plan 278): the forty showcase tasks get their own page on Compare, read from Bench's
 * GET /api/v1/showcase/tasks, each with a link to vote on its newest pair. /showcase and /gallery go there
 * instead of /ai, and one pair's vote page (/showcase/round/<id>) is no longer redirected away.
 */
const test = require('node:test');
const assert = require('node:assert');
const { createBenchClient } = require('../server/ai-bench');
const { createAi } = require('../server/ai-data');
const { createApp } = require('../server/app');
const { createCompareRedirects, targetFor } = require('../server/bench/server/http/redirect');

const quietLog = { warn() {}, info() {}, error() {} };
const task = (over) => ({ kind_id: 'design.svg', kind_name: 'SVG illustration arena', task_class: 'poster', prompt: 'A poster.', in_bench: true, pairs: 0, votes: 0, newest_round_id: null, ...over });
const TASKS = {
    target: 40, count: 5, in_bench: 4, with_pairs: 1,
    tasks: [
        task({ kind_id: 'games.play', kind_name: 'Playable games arena', prompt: 'Build a one-screen arcade game.', pairs: 3, votes: 12, newest_round_id: 'brd_01NEWEST' }),
        task({ prompt: 'A lighthouse at night <script>x</script>.', pairs: 0 }),
        task({ prompt: 'A map of a small island.', in_bench: false, pairs: 0, newest_round_id: 'brd_GONE' }),
        task({ prompt: 'A fox in three shapes.', pairs: 1, votes: 0, newest_round_id: 'javascript:alert(1)' }),
        task({ prompt: 'Counts that are not numbers.', pairs: 'two' }),
    ],
};

function stubFetch(answer) {
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        await new Promise((r) => setTimeout(r, 20));   // slow enough for two reads to overlap
        const a = typeof answer === 'function' ? answer() : answer;
        return { ok: a.status === 200, status: a.status, json: async () => a.body };
    };
    return { fetchImpl, calls };
}

async function serve(ai, fn) {
    const app = createApp({
        getData: async () => [],
        getCompute: async () => ({ checked_at: null, offers: [], unavailable: 'none' }),
        ai: { ...ai, comparison: async () => ({ rows: [], tasks: [], updated_at: '2027-01-01T00:00:00.000Z' }) },
        log: quietLog,
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((r) => server.close(r)); }
}

test('the page lists the tasks from Bench with a vote link for each pair', async () => {
    const { fetchImpl, calls } = stubFetch({ status: 200, body: TASKS });
    const ai = createAi({ bench: createBenchClient({ config: { benchUrl: 'http://bench.test' }, fetchImpl, log: quietLog }), log: quietLog });
    await serve(ai, async (base) => {
        const res = await fetch(`${base}/ai/tasks`);
        assert.strictEqual(res.status, 200);
        const html = await res.text();
        assert.deepStrictEqual(calls, ['http://bench.test/api/v1/showcase/tasks']);
        assert.match(html, /<h1>Forty tasks, two answers each<\/h1>/);
        assert.match(html, /Build a one-screen arcade game\./);
        assert.match(html, /href="\/showcase\/round\/brd_01NEWEST"[^>]*><[^]*?Vote on this pair/);
        assert.match(html, /3 pairs · 12 votes/);
        assert.match(html, /1 of 4 tasks have a pair to vote on\./);
        assert.match(html, /No pair to vote on yet/);
        // A task Bench no longer has shows no link, even if a round id came with it.
        assert.match(html, /Not in Bench yet/);
        assert.ok(!html.includes('brd_GONE'));
        // A round id that is not an id is never a link; a row with broken counts is left out and counted, not a zero.
        assert.ok(!html.includes('javascript:'));
        assert.ok(!html.includes('Counts that are not numbers'));
        assert.match(html, /1 task could not be read and is left out\./);
        assert.ok(!html.includes('<script>x</script>'), 'prompts are escaped');
        assert.match(html, /Playable games arena/);
        assert.match(html, /href="\/battle"/);
        const hub = await (await fetch(`${base}/llms.txt`)).text();
        assert.match(hub, /https:\/\/openvibe\.compare\/ai\/tasks/);
    });
});

test('a failed read says so and draws no empty list', async () => {
    const { fetchImpl } = stubFetch({ status: 500, body: { error: 'internal.error' } });
    const ai = createAi({ bench: createBenchClient({ config: { benchUrl: 'http://bench.test' }, fetchImpl, log: quietLog }), log: quietLog });
    const data = await ai.showcaseTasks();
    assert.strictEqual(data.unavailable, true);
    assert.strictEqual(data.tasks, null);
    await serve(ai, async (base) => {
        const html = await (await fetch(`${base}/ai/tasks`)).text();
        assert.match(html, /The tasks could not be read just now\./);
        assert.ok(!/0 of \d+ tasks/.test(html), 'a failed read is not "no pairs"');
        assert.ok(!html.includes('Bench has no tasks yet'));
    });
    // A read whose rows are all junk is a failed read too.
    const junk = createAi({ bench: { showcaseTasks: async () => ({ data: { tasks: [null, { kind_id: 'x' }] }, at: 'x', stale: false }) }, log: quietLog });
    assert.strictEqual((await junk.showcaseTasks()).unavailable, true);
});

test('two reads at once ask Bench once; a failed refresh keeps the last copy, marked stale', async () => {
    let up = true;
    let ms = Date.parse('2027-01-01T00:00:00.000Z');
    const { fetchImpl, calls } = stubFetch(() => (up ? { status: 200, body: TASKS } : { status: 503, body: {} }));
    const client = createBenchClient({ config: { benchUrl: 'http://bench.test' }, fetchImpl, log: quietLog, now: () => ms });
    const ai = createAi({ bench: client, log: quietLog });
    const [a, b] = await Promise.all([ai.showcaseTasks(), ai.showcaseTasks()]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(a.tasks.length, 4);
    assert.deepStrictEqual(a, b);
    up = false;
    ms += 10 * 60_000;   // past the copy's minute and its stale backstop
    await ai.showcaseTasks();   // serves the last copy and refreshes behind it
    await new Promise((r) => setTimeout(r, 60));
    const later = await ai.showcaseTasks();
    assert.strictEqual(later.tasks.length, 4, 'the last good copy stays');
    assert.ok(later.stale, 'and says it is stale');
    assert.match(require('../server/ai-views').tasksPage(later), /Bench is unavailable\. Showing the last good copy/);
});

test('junk-refresh: an answer with no usable row never replaces the last good copy', async () => {
    let answer = { status: 200, body: { tasks: [null, { kind_id: 'x' }] } };
    let ms = Date.parse('2027-01-01T00:00:00.000Z');
    const calls = [];
    const fetchImpl = async (url) => { calls.push(String(url)); const a = answer; return { ok: a.status === 200, status: a.status, json: async () => a.body }; };
    const flush = () => new Promise((r) => setImmediate(r));   // one turn of the loop: the refresh behind a read settles
    const ai = createAi({ bench: createBenchClient({ config: { benchUrl: 'http://bench.test' }, fetchImpl, log: quietLog, now: () => ms }), log: quietLog });
    // Cold, a junk answer is unavailable and is not kept: the next read asks Bench again.
    const cold = await ai.showcaseTasks();
    assert.strictEqual(cold.unavailable, true);
    assert.strictEqual(cold.tasks, null);
    answer = { status: 200, body: TASKS };
    const warm = await ai.showcaseTasks();
    assert.strictEqual(calls.length, 2, 'the junk answer was not cached');
    assert.strictEqual(warm.tasks.length, 4);
    assert.strictEqual(warm.stale, null);
    // At the copy's minute, Bench answers 200 with the all-junk list: the four tasks stay, marked stale, as with a 503.
    answer = { status: 200, body: { tasks: [null, { kind_id: 'x' }] } };
    ms += 60_000;
    assert.strictEqual((await ai.showcaseTasks()).tasks.length, 4, 'served while the refresh runs');
    await flush();
    assert.strictEqual(calls.length, 3, 'the refresh asked Bench');
    ms += 1;
    const junk = await ai.showcaseTasks();
    assert.strictEqual(junk.unavailable, false);
    assert.strictEqual(junk.tasks.length, 4, 'the last good copy stays');
    assert.strictEqual(junk.stale, '2027-01-01T00:00:00.000Z', 'stale, with the moment the good copy was read');
    // A valid one-row list past the retry replaces it, fresh.
    answer = { status: 200, body: { target: 40, tasks: [task({ prompt: 'One row.', pairs: 1, votes: 2, newest_round_id: 'brd_ONE' })] } };
    ms += 60_000;
    await ai.showcaseTasks();
    await flush();
    const one = await ai.showcaseTasks();
    assert.strictEqual(one.tasks.length, 1);
    assert.strictEqual(one.tasks[0].round_id, 'brd_ONE');
    assert.strictEqual(one.stale, null);
    // And a 503 after that keeps the one row, marked stale.
    answer = { status: 503, body: {} };
    ms += 60_000;
    await ai.showcaseTasks();
    await flush();
    ms += 1;
    const down = await ai.showcaseTasks();
    assert.strictEqual(down.tasks.length, 1);
    assert.ok(down.stale, 'a 503 marks the copy stale');
});

test('/showcase and /gallery go to the tasks page; a pair\'s vote page stays', () => {
    assert.strictEqual(targetFor('/showcase'), 'https://openvibe.compare/ai/tasks');
    assert.strictEqual(targetFor('/gallery'), 'https://openvibe.compare/ai/tasks');
    assert.strictEqual(targetFor('/pick'), 'https://openvibe.compare/ai');
    const mw = createCompareRedirects({});
    const run = (path, method = 'GET', host = 'openvibe.compare') => {
        let out = 'passed';
        const req = { method, path, query: {}, get: () => host };
        const res = { set() {}, redirect(code, url) { out = `${code} ${url}`; } };
        mw(req, res, () => {});
        return out;
    };
    assert.strictEqual(run('/showcase'), '301 https://openvibe.compare/ai/tasks');
    assert.strictEqual(run('/gallery'), '301 https://openvibe.compare/ai/tasks');
    assert.strictEqual(run('/showcase/round/brd_01NEWEST'), 'passed', 'the vote page answers on Compare');
    assert.strictEqual(run('/showcase/round/brd_01NEWEST', 'GET', 'bench.openvibe.services'), 'passed');
    assert.strictEqual(run('/showcase/round/brd_1/extra'), '301 https://openvibe.compare/ai/tasks');
    assert.strictEqual(run('/battle'), 'passed');
});
