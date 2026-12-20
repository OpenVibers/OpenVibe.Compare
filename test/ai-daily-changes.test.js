'use strict';
/**
 * /ai/daily and /ai/changes (R5): the daily prompt page reads Bench's daily rounds (prompts named,
 * answers labelled, sandboxed, never payloads); the monthly page digests public runs month on month
 * from paged reads, with the read's reach stated. Bad dates/months fall back flagged, never guessed
 * silently; a Bench that cannot be read says so.
 */
const assert = require('assert');
const { createAi, buildChanges, normaliseDay, normaliseMonth } = require('../server/ai-data');
const views = require('../server/ai-views');

const NOW = () => '2026-11-15T12:00:00.000Z';
const day = {
    date: '2026-11-01',
    kinds: [
        {
            kind_id: 'design.page', prompt: 'A landing page for a fictional seed library.', status: 'created', reason: null,
            round_id: 'rnd_1', spent_usd: 0.12, errored: 1,
            entries: [
                { id: 'ent_1', provider: 'acme', model: 'acme/seed-1', ms: 1200, cost_usd: 0.05, tokens: 900, render_url: 'https://bench-render.openvibe.services/render/w/ent_1', payload: 'SECRET-PAYLOAD' },
                { id: 'ent_2', provider: 'globex', model: 'globex/sprout-2', ms: null, cost_usd: null, tokens: null, render_url: 'https://bench-render.openvibe.services/render/w/ent_2' },
            ],
        },
        { kind_id: 'design.svg', prompt: 'Three icons for a tide guide.', status: 'skipped', reason: 'budget', round_id: null, spent_usd: null, entries: [], errored: 0 },
        { kind_id: 'design.ui', prompt: 'A modal dialog.', status: 'not_run', reason: null, round_id: null, spent_usd: null, entries: [], errored: 0 },
    ],
};

function fakeBench({ dailyRead, runPages = [] } = {}) {
    let calls = 0;
    return {
        daily: async (date) => { assert.strictEqual(date.slice(0, 4), '2026'); return dailyRead; },
        runs: async () => {
            const page = runPages[calls++];
            if (!page) return null;
            return { data: { runs: page }, at: '2026-11-15T11:00:00.000Z', stale: false };
        },
        isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t,
    };
}

let runSeq = 0;
const run = (model, benchmark_id, created_at) => ({ id: `run_${++runSeq}`, model, benchmark_id, created_at, score: 1, provenance: 'verified' });

(async () => {
    // ── normalisers ──
    assert.strictEqual(normaliseDay('2026-11-01'), '2026-11-01');
    assert.strictEqual(normaliseDay('2026-02-30'), null);
    assert.strictEqual(normaliseDay('nope'), null);
    assert.strictEqual(normaliseMonth('2026-11'), '2026-11');
    assert.strictEqual(normaliseMonth('2026-13'), null);

    // ── daily data + page ──
    const ai = createAi({ bench: fakeBench({ dailyRead: { data: day, at: '2026-11-15T11:00:00.000Z', stale: false } }), now: NOW, log: { warn() {} } });
    const d = await ai.daily({ date: '2026-11-01' });
    assert.strictEqual(d.date, '2026-11-01');
    assert.strictEqual(d.prev, '2026-10-31');
    assert.strictEqual(d.next, '2026-11-02');
    assert.strictEqual(d.fellBack, false);
    assert.strictEqual(d.day.kinds.length, 3);

    let html = views.dailyPage(d);
    assert.match(html, /<h1>One prompt, many answers<\/h1>/);
    assert.match(html, /A landing page for a fictional seed library\./);
    assert.match(html, /sandbox="allow-scripts allow-same-origin"/, 'answers render sandboxed');
    assert.match(html, /acme\/seed-1/);
    assert.match(html, /Answered by 2 models today; 1 answer could not be made/);
    assert.match(html, /No answers today: the day&#39;s budget was spent/);
    assert.match(html, /No round ran for this prompt today/);
    assert.match(html, /href="\/ai\/daily\?date=2026-10-31"/);
    assert.match(html, /href="\/ai\/daily\?date=2026-11-02"/);
    assert.ok(!html.includes('SECRET-PAYLOAD'), 'entry payloads never reach the page');

    const bad = await ai.daily({ date: '2026-99-99' });
    assert.strictEqual(bad.fellBack, true);
    assert.strictEqual(bad.date, '2026-11-15', 'falls back to today (the injected clock)');

    const down = createAi({ bench: fakeBench({ dailyRead: null }), now: NOW, log: { warn() {} } });
    const dd = await down.daily({});
    assert.strictEqual(dd.unavailable, true);
    assert.strictEqual(dd.day, null);
    html = views.dailyPage(dd);
    assert.match(html, /could not be read just now/);

    assert.match(views.hub({ rows: [] }), /<a href="\/ai\/daily">One prompt, many answers<\/a>/, 'the hub links the daily page');
    assert.match(views.hub({ rows: [] }), /<a href="\/ai\/changes">What changed<\/a>/, 'the hub links the changes page');

    // ── monthly digest builder ──
    const runs = [
        run('new-one', 'bench.a', '2026-11-03T00:00:00.000Z'),
        run('new-one', 'bench.a', '2026-11-20T00:00:00.000Z'),
        run('riser', 'bench.a', '2026-11-01T00:00:00.000Z'),      // first instant of the month counts here
        run('riser', 'bench.b', '2026-11-10T00:00:00.000Z'),
        run('riser', 'bench.b', '2026-11-12T00:00:00.000Z'),
        run('riser', 'bench.b', '2026-10-31T23:59:59.000Z'),      // last instant of prev month counts there
        run('faller', 'bench.a', '2026-10-05T00:00:00.000Z'),
        run('faller', 'bench.a', '2026-10-06T00:00:00.000Z'),
        run('faller', 'bench.a', '2026-10-07T00:00:00.000Z'),
        run('steady', 'bench.b', '2026-10-10T00:00:00.000Z'),
        run('steady', 'bench.b', '2026-11-10T00:00:00.000Z'),
        run('outside', 'bench.a', '2026-09-30T00:00:00.000Z'),    // before prev month: ignored
        run('future', 'bench.a', '2026-12-01T00:00:00.000Z'),     // after this month: ignored
    ];
    const digest = buildChanges({ runs, month: '2026-11', truncated: false });
    assert.deepStrictEqual(digest.totals, { this: 6, prev: 5, read: 13, truncated: false, prevCovered: true, malformedRows: 0 });
    assert.strictEqual(digest.readFrom, '2026-09-30T00:00:00.000Z');
    assert.deepStrictEqual(digest.newModels.map((m) => m.model), ['new-one']);
    assert.strictEqual(digest.gainers[0].model, 'riser');
    assert.strictEqual(digest.gainers[0].delta, 2);
    assert.strictEqual(digest.quieter[0].model, 'faller');
    assert.strictEqual(digest.mostActive[0].model, 'riser');
    assert.deepStrictEqual(digest.newBenchmarks.map((b) => b.benchmark), [], 'bench.a and bench.b both ran last month');
    assert.strictEqual(digest.prevMonth, '2026-10');
    assert.strictEqual(digest.nextMonth, '2026-12');

    html = views.changesPage({ month: '2026-11', prevMonth: '2026-10', nextMonth: '2026-12', digest, fellBack: false, stale: null, unavailable: false });
    assert.match(html, /What changed in November 2026/);
    assert.match(html, /Active this month, nothing last month in this read/);
    assert.ok(!html.includes('New this month'), 'a two-month read never labels a returning model new');
    assert.match(html, /new-one/);
    assert.match(html, /6 public runs in November 2026 against 5 in October 2026/);

    const trunc = buildChanges({ runs, month: '2026-11', truncated: true });
    html = views.changesPage({ month: '2026-11', prevMonth: '2026-10', nextMonth: '2026-12', digest: trunc, fellBack: false, stale: null, unavailable: false });
    assert.match(html, /before reaching October 2026's start/, 'a truncated read says how far it reached');

    html = views.changesPage({ month: '2026-11', prevMonth: '2026-10', nextMonth: '2026-12', digest: null, fellBack: true, stale: '2026-11-15T10:00:00.000Z', unavailable: true });
    assert.match(html, /could not be read just now/);
    assert.match(html, /was not understood; showing this month/);

    // ── changes() paging: stops when the read passes last month's start ──
    const pageOf = (n, at) => Array.from({ length: n }, () => run('m', 'bench.a', at));
    const paged = createAi({
        bench: fakeBench({ runPages: [pageOf(100, '2026-11-10T00:00:00.000Z'), pageOf(100, '2026-10-20T00:00:00.000Z'), pageOf(3, '2026-10-01T00:00:00.000Z')] }),
        now: NOW, log: { warn() {} },
    });
    const c = await paged.changes({ month: '2026-11' });
    assert.strictEqual(c.unavailable, false);
    assert.strictEqual(c.digest.totals.read, 203);
    assert.strictEqual(c.digest.totals.truncated, false);
    assert.strictEqual(c.digest.totals.this, 100);
    assert.strictEqual(c.digest.totals.prev, 103);

    // The 500-run cap with nothing older: truncated, and still answered.
    const endless = createAi({
        bench: { runs: async () => ({ data: { runs: pageOf(100, '2026-11-10T00:00:00.000Z') }, at: '2026-11-15T11:00:00.000Z', stale: false }), daily: async () => null, isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t },
        now: NOW, log: { warn() {} },
    });
    const capped = await endless.changes({ month: '2026-11' });
    assert.strictEqual(capped.digest.totals.read, 500);
    assert.strictEqual(capped.digest.totals.truncated, true);
    assert.strictEqual(capped.digest.totals.prevCovered, false, 'a capped read does not cover last month: nothing is provably new');

    // FIX Compare#252 regressions: overlapping pages do not double-count; a malformed page is not zero.
    const runId = (id, model, at) => ({ id, model, benchmark_id: 'bench.a', created_at: at });
    const overlap = createAi({
        bench: { runs: async ({ before }) => ({ data: { runs: before == null
            ? Array.from({ length: 100 }, (_, i) => runId(`r${i}`, 'm', '2026-11-10T00:00:00.000Z'))
            : [runId('r99', 'm', '2026-11-10T00:00:00.000Z'), runId('r100', 'm', '2026-10-05T00:00:00.000Z')] }, at: '2026-11-15T11:00:00.000Z', stale: false }),
            daily: async () => null, isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t },
        now: NOW, log: { warn() {} },
    });
    const ov = await overlap.changes({ month: '2026-11' });
    assert.strictEqual(ov.digest.totals.read, 101, 'the run served on both pages is counted once');
    assert.strictEqual(ov.digest.totals.this, 100);

    const malformedFirst = createAi({
        bench: { runs: async () => ({ data: { nope: true }, at: '2026-11-15T11:00:00.000Z', stale: false }), daily: async () => null, isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t },
        now: NOW, log: { warn() {} },
    });
    const mf = await malformedFirst.changes({ month: '2026-11' });
    assert.strictEqual(mf.unavailable, true, 'a malformed first page is unavailable, never an empty month');
    assert.strictEqual(mf.digest, null);

    const malformedSecond = createAi({
        bench: { runs: async ({ before }) => before == null
            ? { data: { runs: pageOf(100, '2026-11-10T00:00:00.000Z') }, at: '2026-11-15T11:00:00.000Z', stale: false }
            : { data: { nope: true }, at: '2026-11-15T11:00:00.000Z', stale: false },
            daily: async () => null, isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t },
        now: NOW, log: { warn() {} },
    });
    const ms = await malformedSecond.changes({ month: '2026-11' });
    assert.strictEqual(ms.digest.totals.truncated, true);
    assert.strictEqual(ms.digest.totals.malformed, true);
    assert.strictEqual(ms.digest.totals.this, 100, 'the good first page still counts; the bad page adds no fake zeros');

    // Benchmark rows link to the benchmark page, never to a model page; uncovered prev month renames "new".
    html = views.changesPage({ month: '2026-11', prevMonth: '2026-10', nextMonth: '2026-12', digest: trunc, fellBack: false, stale: null, unavailable: false });
    assert.match(html, /Active this month, nothing last month in this read/, 'uncovered last month: no "new" claim');
    assert.ok(!html.includes('href="/ai/models/bench.'), 'benchmarks never link to model pages');
    assert.match(html, /href="\/ai\/bench\.a"/, 'benchmark links open the benchmark page');


    // FIX round 2: malformed rows are counted and skipped, never zeroed or fatal; a null tail row
    // in a page does not crash the paging loop.
    const mixed = buildChanges({ runs: [null, 'junk', { created_at: 'not-a-date' }, { model: 'no-date' }, run('ok', 'bench.a', '2026-11-05T00:00:00.000Z')], month: '2026-11', truncated: false });
    assert.strictEqual(mixed.totals.malformedRows, 4);
    assert.strictEqual(mixed.totals.this, 1);

    const nullTail = createAi({
        bench: { runs: async ({ before }) => before == null
            ? { data: { runs: [...pageOf(99, '2026-11-10T00:00:00.000Z'), null] }, at: '2026-11-15T11:00:00.000Z', stale: false }
            : { data: { runs: [run('old', 'bench.a', '2026-10-05T00:00:00.000Z')] }, at: '2026-11-15T11:00:00.000Z', stale: false },
            daily: async () => null, isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t },
        now: NOW, log: { warn() {} },
    });
    const nt = await nullTail.changes({ month: '2026-11' });
    assert.strictEqual(nt.unavailable, false, 'a null row in a page is skipped, not fatal');
    assert.strictEqual(nt.digest.totals.malformedRows, 1);
    assert.strictEqual(nt.digest.totals.this, 99);
    assert.strictEqual(nt.digest.totals.prev, 1, 'cursor paging reached the older page past the null');

    // Bench never read: unavailable, not an empty digest.
    const downAi = createAi({ bench: fakeBench({ runPages: [] }), now: NOW, log: { warn() {} } });
    const none = await downAi.changes({ month: 'nope' });
    assert.strictEqual(none.unavailable, true);
    assert.strictEqual(none.digest, null);
    assert.strictEqual(none.month, '2026-11', 'bad month falls back to the clock month');

    console.log('ai-daily-changes: daily prompts and answers (sandboxed, named, errored counted), monthly digest paging and truncation, fallbacks flagged, hub links');
})().catch((e) => { console.error(e); process.exit(1); });
