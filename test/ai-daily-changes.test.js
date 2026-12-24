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
const { createApp } = require('../server/app');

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
    assert.match(html, /2 answers today; 1 answer could not be made\./);
    assert.ok(!/Answered by 2 models/.test(html), 'two names are not claimed as two models');
    // Bench sent no model proof (rounds before receipts): nothing is confirmed, and the page says so.
    assert.strictEqual(d.day.kinds[0].panel, null);
    assert.match(html, /Confirmed models: <b>0<\/b>\. <b>Not proven to be different models<\/b>: OpenVibe\.AI did not confirm which model wrote them\./);
    assert.match(html, /a model counts as confirmed only when OpenVibe\.AI reports which model answered/);
    assert.match(html, /No answers today: the day&#39;s budget was spent/);
    assert.match(html, /No round ran for this prompt today/);
    assert.match(html, /href="\/ai\/daily\?date=2026-10-31"/);
    assert.match(html, /href="\/ai\/daily\?date=2026-11-02"/);
    assert.ok(!html.includes('SECRET-PAYLOAD'), 'entry payloads never reach the page');

    // ── the round's model proof (plan 275): the confirmed count, and "not proven" under two ──
    const withPanel = async (panel) => {
        const one = { ...day, kinds: [{ ...day.kinds[0], panel }] };
        const r = await createAi({ bench: fakeBench({ dailyRead: { data: one, at: '2026-11-15T11:00:00.000Z', stale: false } }), now: NOW, log: { warn() {} } }).daily({ date: '2026-11-01' });
        return { kind: r.day.kinds[0], html: views.dailyPage(r) };
    };
    let p = await withPanel({ answers: 2, models_verified: 2, unverified: 0, substituted: 0, verified_plural: true });
    assert.deepStrictEqual(p.kind.panel, { models_verified: 2, unverified: 0, substituted: 0, verified_plural: true });
    assert.match(p.html, /Confirmed models: <b>2<\/b>\.<\/p>/);
    assert.ok(!p.html.includes('Not proven'), 'two confirmed models need no warning');
    p = await withPanel({ answers: 2, models_verified: 1, unverified: 0, substituted: 1, verified_plural: true });
    assert.strictEqual(p.kind.panel.verified_plural, false, "Bench's flag is not taken on trust: one model is one model");
    assert.match(p.html, /Confirmed models: <b>1<\/b>\. <b>Not proven to be different models<\/b>: OpenVibe\.AI says one model wrote every answer\. 1 answer came from another model than the one asked for\./);
    p = await withPanel({ answers: 2, models_verified: 1, unverified: 1, substituted: 0 });
    assert.match(p.html, /Confirmed models: <b>1<\/b>\. <b>Not proven to be different models<\/b>: OpenVibe\.AI did not confirm which model wrote one of them\./);
    // A panel that does not add up proves nothing: it is about other answers than the two shown (Bench counted one
    // Compare left out), counts more models or swaps than confirmed answers, or leaves a count out or not a number.
    const full = { answers: 2, models_verified: 2, unverified: 0, substituted: 0 };
    for (const junk of [
        { models_verified: '2' }, { models_verified: 1.5 }, { models_verified: -1 }, [2], 'two', 7,
        { models_verified: 9, unverified: 0 }, { ...full, models_verified: 9 }, { ...full, answers: 3 }, { ...full, answers: undefined },
        { ...full, unverified: 2 }, { ...full, unverified: 3, models_verified: 0 }, { ...full, models_verified: 0, unverified: 0 },
        { ...full, models_verified: 0, unverified: 2, substituted: 2 },
        { answers: 2, models_verified: 1 }, { answers: 2, models_verified: 1, unverified: '1', substituted: 0 }, { answers: 2, models_verified: 1, unverified: 0 },
    ]) {
        p = await withPanel(junk);
        assert.strictEqual(p.kind.panel, null, `a malformed panel proves nothing: ${JSON.stringify(junk)}`);
        assert.match(p.html, /Confirmed models: <b>0<\/b>\. <b>Not proven to be different models<\/b>: OpenVibe\.AI did not confirm which model wrote them\.<\/p>/);
    }
    // Three answers, two confirmed by one model and one unconfirmed: a whole panel that adds up.
    const three = { ...day, kinds: [{ ...day.kinds[0], errored: 0, entries: [...day.kinds[0].entries, { ...day.kinds[0].entries[0], id: 'ent_3' }], panel: { answers: 3, models_verified: 1, unverified: 1, substituted: 0 } }] };
    const r3 = await createAi({ bench: fakeBench({ dailyRead: { data: three, at: '2026-11-15T11:00:00.000Z', stale: false } }), now: NOW, log: { warn() {} } }).daily({ date: '2026-11-01' });
    assert.deepStrictEqual(r3.day.kinds[0].panel, { models_verified: 1, unverified: 1, substituted: 0, verified_plural: false });
    assert.match(views.dailyPage(r3), /3 answers today\. Confirmed models: <b>1<\/b>\. <b>Not proven to be different models<\/b>: OpenVibe\.AI did not confirm which model wrote one of them\./);
    const solo = await createAi({ bench: fakeBench({ dailyRead: { data: { ...day, kinds: [{ ...day.kinds[0], errored: 0, entries: [day.kinds[0].entries[0]], panel: { answers: 1, models_verified: 1, unverified: 0, substituted: 0 } }] }, at: '2026-11-15T11:00:00.000Z', stale: false } }), now: NOW, log: { warn() {} } }).daily({ date: '2026-11-01' });
    html = views.dailyPage(solo);
    assert.match(html, /1 answer today\. Confirmed models: <b>1<\/b>\.<\/p>/, 'one answer makes no claim about different models');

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

    // ── FIX round 3 (review of 34cf7571) ──
    // The copy never calls a model new when a two-month read cannot tell first-seen from returning.
    html = views.changesPage({ month: '2026-11', prevMonth: '2026-10', nextMonth: '2026-12', digest, fellBack: false, stale: null, unavailable: false });
    assert.ok(!/first appear/.test(html), 'the lede does not say models first appear');
    assert.ok(!/new models/i.test(html), 'the description does not say new models');
    assert.match(html, /first seen or returning/);
    const benchDigest = buildChanges({ runs: [run('x', 'bench.z', '2026-11-03T00:00:00.000Z'), run('x', 'bench.a', '2026-10-03T00:00:00.000Z')], month: '2026-11' });
    html = views.changesPage({ month: '2026-11', prevMonth: '2026-10', nextMonth: '2026-12', digest: benchDigest, fellBack: false, stale: null, unavailable: false });
    assert.ok(!/First run this month/.test(html), 'a benchmark back after a quiet month is not called a first run');
    assert.match(html, /Active this month with no runs last month \(in the runs read\): bench\.z/);

    // Rows read but none of them a run: unavailable, never a month of zero runs.
    const junkOnly = createAi({
        bench: { runs: async () => ({ data: { runs: [null, 'junk', { created_at: 'not-a-date', model: 'm' }] }, at: '2026-11-15T11:00:00.000Z', stale: false }), daily: async () => null, isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t },
        now: NOW, log: { warn() {} },
    });
    const jo = await junkOnly.changes({ month: '2026-11' });
    assert.strictEqual(jo.unavailable, true, 'malformed-only rows are a failed read');
    assert.strictEqual(jo.digest, null);
    html = views.changesPage(jo);
    assert.match(html, /could not be read just now/);
    assert.ok(!/0 public runs/.test(html), 'no real-looking zero');
    // A full page of junk (the paging stops on it) is no different.
    const junkPage = createAi({
        bench: { runs: async () => ({ data: { runs: Array.from({ length: 100 }, () => ({ created_at: 'nope' })) }, at: '2026-11-15T11:00:00.000Z', stale: false }), daily: async () => null, isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t },
        now: NOW, log: { warn() {} },
    });
    assert.strictEqual((await junkPage.changes({ month: '2026-11' })).unavailable, true);
    // Some rows unreadable: the counts are shown as a floor, and a page that failed later is said.
    html = views.changesPage({ month: '2026-11', prevMonth: '2026-10', nextMonth: '2026-12', digest: mixed, fellBack: false, stale: null, unavailable: false });
    assert.match(html, /4 rows read could not be understood and are not counted, so these counts are a floor/);
    html = views.changesPage(ms);
    assert.match(html, /A later page of runs could not be read/);
    // A truly empty read is Bench saying there are none: a real zero.
    const emptyRead = createAi({
        bench: { runs: async () => ({ data: { runs: [] }, at: '2026-11-15T11:00:00.000Z', stale: false }), daily: async () => null, isKindId: () => true, isBenchmarkId: () => true, isModelName: () => true, normaliseTab: (t) => t },
        now: NOW, log: { warn() {} },
    });
    assert.strictEqual((await emptyRead.changes({ month: '2026-11' })).unavailable, false);

    // Malformed daily kinds are dropped and counted, never a 503; a read with no usable kind is unavailable.
    const junkDay = {
        date: '2026-11-01',
        kinds: [
            null, 'junk', 7, [], { prompt: 'no kind id' }, { kind_id: { x: 1 } },
            { kind_id: 'design.ui', prompt: { not: 'text' }, status: 'weird', reason: '<b>internal</b>', errored: 'lots', entries: [null, 'x', { model: { a: 1 }, provider: 3, ms: 'slow', cost_usd: 'NaN', tokens: true, render_url: 'javascript:alert(1)' }] },
            day.kinds[0],
        ],
    };
    const junkDayAi = createAi({ bench: fakeBench({ dailyRead: { data: junkDay, at: '2026-11-15T11:00:00.000Z', stale: false } }), now: NOW, log: { warn() {} } });
    const jd = await junkDayAi.daily({ date: '2026-11-01' });
    assert.strictEqual(jd.unavailable, false);
    assert.deepStrictEqual(jd.day.kinds.map((k) => k.kind_id), ['design.ui', 'design.page']);
    assert.strictEqual(jd.day.unreadable, 6);
    const ui = jd.day.kinds[0];
    assert.deepStrictEqual([ui.prompt, ui.status, ui.reason, ui.errored, ui.entries.length], [null, null, null, 0, 1]);
    assert.deepStrictEqual(ui.entries[0], { id: null, provider: null, model: null, ms: null, cost_usd: null, tokens: null, render_url: null });
    html = views.dailyPage(jd);
    assert.match(html, /6 of the day's prompts could not be read and are left out/);
    assert.match(html, /The prompt could not be read\./);
    assert.match(html, /This prompt's round could not be read\./, 'an unknown status is not dressed up as "no round ran"');
    assert.ok(!html.includes('javascript:') && !html.includes('&lt;b&gt;internal'), 'junk never reaches the page');
    const allJunk = createAi({ bench: fakeBench({ dailyRead: { data: { date: '2026-11-01', kinds: [null, { kind_id: '' }] }, at: '2026-11-15T11:00:00.000Z', stale: false } }), now: NOW, log: { warn() {} } });
    const aj = await allJunk.daily({ date: '2026-11-01' });
    assert.strictEqual(aj.unavailable, true, 'no usable kind is a failed read, not an empty day');
    assert.strictEqual(aj.day, null);

    // Through the app: the daily page answers 200 on junk kinds, and /llms.txt never calls a returning model new.
    const app = createApp({
        getData: async () => [],
        getCompute: async () => ({ checked_at: null, offers: [], unavailable: 'none' }),
        ai: { ...junkDayAi, comparison: async () => ({ rows: [], tasks: [], updated_at: '2026-11-15T12:00:00.000Z' }) },
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const pageRes = await fetch(base + '/ai/daily?date=2026-11-01');
        assert.strictEqual(pageRes.status, 200, 'malformed daily kinds never give a 503');
        assert.match(await pageRes.text(), /A landing page for a fictional seed library\./);
        const llms = await (await fetch(base + '/llms.txt')).text();
        assert.match(llms, /\[What changed\]\(https:\/\/openvibe\.compare\/ai\/changes\): [^\n]*first seen or returning/);
        assert.ok(!/ai\/changes\)[^\n]*new models/.test(llms), 'llms.txt does not call returning models new');
    } finally { await new Promise((r) => server.close(r)); }

    console.log('ai-daily-changes: daily prompts and answers (sandboxed, named, errored counted), monthly digest paging and truncation, fallbacks flagged, hub links');
})().catch((e) => { console.error(e); process.exit(1); });
