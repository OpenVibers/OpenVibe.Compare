'use strict';

/**
 * CMP-02: what a completed ticket cost and took, measured honestly over repeated trials. An executor that crashes or
 * reports nothing leaves cost and time unknown (null), never 0; a failed attempt is counted apart; the model that
 * actually ran is recorded only when the executor says so; and time is split into a cold first trial and warm
 * repeats with a median and IQR that need at least three measured trials.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const tickets = require('../server/bench/tickets');
const runner = require('../server/bench/ticket-runner');
const cli = require('../scripts/ticket-suite');

function ticketDoc(id) {
    return {
        id, goal: 'The example test passes.', check: { kind: 'command', value: `node test/${id}.test.js` },
        fixture: { repo: 'https://github.com/OpenVibers/OpenVibe.Bench', ref: '0'.repeat(40), check_patch: 'diff --git a/test/x b/test/x\n' },
        source: { repository: 'OpenVibers/OpenVibe.Bench', pull_request: 1, merge_commit: '0'.repeat(40) },
    };
}

const model_evidence = { status: 'verified', actual_models: ['deepseek-ai/deepseek-flash'] };
const suite = { format: tickets.FORMAT, suite: 'measure-suite', title: 'Measure suite', models: ['deepseek-flash'], trials: 3, tickets: ['alpha', 'beta', 'gamma'].map(ticketDoc) };

test('a crashed or silent attempt is a failed attempt with unknown cost and time, never 0', async () => {
    const out = await runner.runSuite({
        suite, run: true, trials: 3, models: ['deepseek-flash'],
        execute: ({ ticket, trial }) => {
            if (ticket.id === 'beta' && trial === 2) throw new Error('the harness died');
            if (ticket.id === 'gamma' && trial === 3) return { passed: true, failed: true, model_evidence };
            return { passed: true, cost_usd: 0.002, ms: trial === 1 ? 9000 : 1000 + trial * 100, tokens: 50, model_evidence };
        },
    });
    assert.equal(out.ok, true);
    const crashed = out.runs[1].tasks.find((t) => t.task_id === 'beta');
    assert.equal(crashed.score, 0, 'a crash is not a solve');
    assert.equal(crashed.cost_usd, null, 'unknown cost is null');
    assert.equal(crashed.ms, null, 'unknown time is null');
    assert.equal(crashed.tokens, null, 'unknown tokens are null');
    assert.equal(out.runs[1].cost_usd, null, 'a trial with an unknown part has no total cost');
    assert.equal(out.runs[2].tasks.find((t) => t.task_id === 'gamma').score, 0, 'an attempt marked failed never passes');
    assert.equal(out.runs[0].cost_usd, 0.006, 'a fully measured trial keeps its total');

    const row = out.table[0];
    assert.equal(row.failed_attempts, 2);
    assert.equal(row.cost_usd, null, 'no spurious total over unknown costs');
    assert.equal(row.cost_per_solved, null, 'no spurious cost per solved');
    assert.equal(row.cost_n, 1, 'one of three trials has a known cost');
    assert.match(cli.tableLines(out.table)[0], /failed attempts 2/);
    assert.equal(JSON.parse(JSON.stringify(out.runs[1].tasks[1])).failed, undefined, 'local failure marker does not expand the publication schema');
});

test('route.ran keeps main’s verified attribution, not a bare model label', async () => {
    const said = await runner.runSuite({ suite, run: true, models: ['deepseek-flash'], execute: () => ({ passed: true, cost_usd: 0, ms: 5, tokens: 1, model_evidence }) });
    assert.equal(said.runs[0].route.requested, 'deepseek-flash');
    assert.equal(said.runs[0].route.models_verified, true);
    assert.equal(said.runs[0].route.ran, 'deepseek-ai/deepseek-flash');
    assert.equal(said.runs[0].cost_usd, 0, 'a measured 0 stays 0');
    const silent = await runner.runSuite({ suite, run: true, models: ['deepseek-flash'], execute: () => ({ passed: true, cost_usd: 0, ms: 5, tokens: 1, resolved_model: 'deepseek-ai/deepseek-flash' }) });
    assert.equal(silent.runs[0].route.ran, null, 'the requested alias is not assumed to be what ran');
    const mixed = await runner.runSuite({ suite, run: true, models: ['deepseek-flash'], execute: ({ ticket }) => ({ passed: true, ms: 5, model_evidence: { status: 'verified', actual_models: [ticket.id === 'alpha' ? 'deepseek-ai/deepseek-flash' : 'fixture-other'] } }) });
    assert.equal(mixed.runs[0].route.ran, null, 'two different models in one trial is not one model');
    assert.equal(mixed.runs[0].route.models_verified, false, 'mixed model evidence never proves the requested model');
    assert.equal(silent.table[0].failed_attempts, 0, 'every attempt recorded and none failed');
});

test('cold and warm times have their own median and IQR, and need three measured trials', async () => {
    const out = await runner.runSuite({
        suite, run: true, trials: 3, models: ['deepseek-flash'],
        execute: ({ ticket, trial }) => ({ passed: true, cost_usd: 0.001, tokens: 10, ms: trial === 1 ? { alpha: 9000, beta: 10000, gamma: 12000 }[ticket.id] : { alpha: 1000, beta: 1200, gamma: 1400 }[ticket.id] + (trial - 2) * 100 }),
    });
    const { cold, warm } = out.table[0].latency;
    assert.deepEqual(cold, { n: 3, unmeasured: 0, median: 10000, q1: 9500, q3: 11000, iqr: 1500 });
    assert.equal(warm.n, 6);
    assert.equal(warm.median, 1250);
    assert.equal(warm.iqr, warm.q3 - warm.q1);
    assert.ok(warm.median < cold.median, 'the cold start is not hidden in one average');

    const two = tickets.timeSpread([800, null, 900]);
    assert.deepEqual(two, { n: 2, unmeasured: 1, median: null, q1: null, q3: null, iqr: null }, 'two times are not a sample');
});

test('runs read back without an attempt mark give no failed-attempt count, not 0', () => {
    const runs = [1, 2, 3].map((i) => ({ id: `r${i}`, model: 'local', settings: { effort: 'high' }, cost_usd: 0.001, ms: 10, tokens: 1, created_at: `2026-12-2${i}T00:00:00Z` }));
    const tasksByRun = new Map(runs.map((r) => [r.id, [{ task_id: 'alpha', score: 100, cost_usd: 0.001, ms: r.id === 'r1' ? 50 : 10, tokens: 1 }]]));
    const row = tickets.scoreRuns([...runs].reverse(), tasksByRun).entries[0];
    assert.equal(row.failed_attempts, null);
    assert.equal(row.latency.cold.n, 1, 'the oldest run is the cold trial, whatever order the rows came in');
    assert.equal(row.latency.cold.median, null);
    assert.equal(row.latency.warm.n, 2);
});

test('null and invalid times stay unknown; verified zero and measured failure are distinct', async () => {
    for (const v of [null, undefined, ' ', '', [], {}, false, NaN, Infinity, -1]) assert.equal(runner.measured(v), null);
    assert.equal(runner.measured(0), 0);
    assert.equal(runner.measured('0'), 0);
    const out = await runner.runSuite({
        suite, run: true, execute: ({ ticket }) => ticket.id === 'alpha'
            ? null
            : { failed: ticket.id === 'beta', passed: true, model_evidence, cost_usd: 0, ms: 0, tokens: 0 },
    });
    assert.equal(out.runs[0].tasks[0].ms, null);
    assert.equal(out.runs[0].tasks[1].ms, 0);
    assert.equal(out.runs[0].tasks[1].score, 0);
    assert.equal(out.runs[0].tasks[2].score, 100);
    assert.equal(out.runs[0].ms, null);
    assert.equal(out.table[0].failed_attempts, 6);
});

test('a decimal above the cap cannot round down to the cap when timings are unknown', () => {
    const spends = ['0.100000000000000005', '0', '0'];
    const runs = spends.map((cost, i) => ({ id: `j${i}`, model: 'deepseek-flash', cost_usd: Number(cost), cost_usd_exact: cost, ms: i ? 0 : null, created_at: `2026-12-2${i}T00:00:00Z` }));
    const tasks = new Map(runs.map((r) => [r.id, [{ task_id: 'alpha', score: 100, cost_usd: r.cost_usd, cost_usd_exact: r.cost_usd_exact, ms: r.ms }]]));
    const { entries } = tickets.scoreRuns([...runs].reverse(), tasks);
    assert.equal(entries[0].cost_usd, 0.1);
    assert.equal(entries[0].cost_usd_exact, spends[0]);
    assert.equal(entries[0].failed_attempts, null);
    assert.deepEqual(entries[0].latency.cold, { n: 0, unmeasured: 1, median: null, q1: null, q3: null, iqr: null });
    assert.equal(entries[0].latency.warm.n, 2);
    assert.equal(tickets.evaluateGate(entries, { max_cost_per_solved_exact: '0.1' }).verdicts[0].verdict, 'fail');
    assert.equal(tickets.evaluateGate(entries, { max_cost_per_solved_exact: spends[0] }).verdicts[0].verdict, 'pass');
});

test('multi-session-cold-warm: each stored session starts cold once per ticket', () => {
    // Three stored sessions, each [10000, 1000, 1000] ms, read back newest first as the results API rows are.
    const runs = [];
    for (const s of [1, 2, 3]) {
        for (const t of [1, 2, 3]) runs.push({ id: `s${s}t${t}`, model: 'deepseek-flash', settings: { effort: 'high' }, session: `ticket-measure-${s}`, cost_usd: 0.001, ms: t === 1 ? 10000 : 1000, tokens: 1, created_at: `2026-12-2${s}T00:00:0${t}Z` });
    }
    const tasksByRun = new Map(runs.map((r) => [r.id, [{ task_id: 'alpha', score: 100, cost_usd: 0.001, ms: r.ms, tokens: 1 }]]));
    const row = tickets.scoreRuns([...runs].reverse(), tasksByRun).entries[0];
    assert.deepEqual(row.latency.cold, { n: 3, unmeasured: 0, median: 10000, q1: 10000, q3: 10000, iqr: 0 });
    assert.deepEqual(row.latency.warm, { n: 6, unmeasured: 0, median: 1000, q1: 1000, q3: 1000, iqr: 0 });
    assert.equal(row.k, 9, 'the gate inputs still see every trial');

    // Sessions interleaved in time keep their own first trial.
    const mixed = runs.map((r, i) => ({ ...r, created_at: `2026-12-22T00:00:${String(10 + (i % 3) * 3 + Math.floor(i / 3)).padStart(2, '0')}Z` }));
    const again = tickets.scoreRuns(mixed, tasksByRun).entries[0];
    assert.equal(again.latency.cold.n, 3);
    assert.equal(again.latency.cold.median, 10000);
    assert.equal(again.latency.warm.median, 1000);
});

test('the tickets table says which model actually ran, and never guesses it for a run that did not say', () => {
    const run = (id, route, effort = 'high') => ({ id, model: 'deepseek-flash', route, settings: { effort }, created_at: `2026-12-2${id.slice(-1)}T00:00:00Z` });
    const runs = [
        run('r1', { requested: 'deepseek-flash', ran: 'deepseek-ai/deepseek-flash' }),
        run('r2', { requested: 'deepseek-flash', ran: 'deepseek-ai/deepseek-flash' }),
        run('r3', { requested: 'deepseek-flash', ran: 'other-maker/fallback' }),
        run('r4', { requested: 'deepseek-flash', ran: null }), // the executor did not say
        run('r5', {}), // stored before the runner recorded route.ran
        run('r6', { requested: 'deepseek-flash', ran: '   ' }),
        run('r7', { requested: 'deepseek-flash', ran: 'other-maker/low' }, 'low'),
    ];
    const tasks = new Map(runs.map((r) => [r.id, [{ task_id: 'alpha', score: 100, cost_usd: 0.001, ms: 10 }]]));
    const high = tickets.scoreRuns(runs, tasks, { effort: 'high' }).entries;
    assert.equal(high.length, 1);
    assert.deepEqual(high[0].ran_models, [{ model: 'deepseek-ai/deepseek-flash', runs: 2 }, { model: 'other-maker/fallback', runs: 1 }]);
    assert.equal(high[0].ran_n, 3, 'three of six runs said; the others are not counted as the requested model');
    assert.equal(high[0].runs, 6);

    const old = tickets.scoreRuns([run('r1', {}), run('r2', {}), run('r3', {})], tasks).entries[0];
    assert.deepEqual(old.ran_models, [], 'runs born before route.ran: no model claimed');
    assert.equal(old.ran_n, 0);
});

test('the runner’s own table carries the model the executor proved ran', async () => {
    const out = await runner.runSuite({ suite, run: true, trials: 3, models: ['deepseek-flash'], execute: () => ({ passed: true, cost_usd: 0.001, ms: 5, tokens: 1, model_evidence }) });
    assert.deepEqual(out.table[0].ran_models, [{ model: 'deepseek-ai/deepseek-flash', runs: 3 }]);
    assert.equal(out.table[0].ran_n, 3);
    assert.match(cli.tableLines(out.table)[0], /^deepseek-flash · ran deepseek-ai\/deepseek-flash · effort/, 'the CLI line names it too');
    assert.match(cli.tableLines([{ ...out.table[0], ran_models: [{ model: 'a/x', runs: 1 }, { model: 'b/y', runs: 1 }], ran_n: 2 }])[0], /ran a\/x ×1, b\/y ×1 \(on 2 of 3 runs\)/);
    assert.doesNotMatch(cli.tableLines([{ ...out.table[0], ran_models: [], ran_n: 0 }])[0], / ran /, 'no model is claimed when no run said');
});

test('a run whose tickets answered with different models names each of them, not "none said"', async () => {
    // One ticket fell back to another model: the runner stores route.ran null, but every ticket said which model answered.
    const out = await runner.runSuite({ suite, run: true, trials: 3, models: ['deepseek-flash'], execute: ({ ticket }) => (ticket.id === 'alpha'
        ? { passed: true, cost_usd: 0.001, ms: 5, tokens: 1, model_evidence: { status: 'fallback', actual_models: ['other-maker/fallback'] } }
        : { passed: true, cost_usd: 0.001, ms: 5, tokens: 1, model_evidence }) });
    assert.equal(out.runs[0].route.ran, null, 'the run itself has no single model');
    assert.deepEqual(out.table[0].ran_models, [{ model: 'deepseek-ai/deepseek-flash', runs: 3 }, { model: 'other-maker/fallback', runs: 3 }]);
    assert.equal(out.table[0].ran_n, 3, 'every run said, through its tickets');
    assert.match(cli.tableLines(out.table)[0], / · ran deepseek-ai\/deepseek-flash ×3, other-maker\/fallback ×3 · effort/);

    // Read back as stored (route from the database): a ticket that did not say leaves its run out; so does no evidence.
    const stored = (id, task_models) => ({ id, model: 'deepseek-flash', settings: { effort: 'high' }, created_at: '2026-12-22T00:00:00Z',
        route: { requested: 'deepseek-flash', ran: null, models_verified: false, task_models } });
    const runs = [
        stored('r1', [{ task_id: 'alpha', status: 'fallback', actual_models: ['other-maker/fallback'] }, { task_id: 'beta', status: 'verified', actual_models: ['deepseek-ai/deepseek-flash'] }]),
        stored('r2', [{ task_id: 'alpha', status: 'unknown', actual_models: [] }, { task_id: 'beta', status: 'fallback', actual_models: ['other-maker/fallback'] }]),
        stored('r3', []),
    ];
    const tasks = new Map(runs.map((r) => [r.id, [{ task_id: 'alpha', score: 0, ms: 10 }]]));
    const row = tickets.scoreRuns(runs, tasks).entries[0];
    assert.deepEqual(row.ran_models, [{ model: 'deepseek-ai/deepseek-flash', runs: 1 }, { model: 'other-maker/fallback', runs: 1 }]);
    assert.equal(row.ran_n, 1, 'only the run whose every ticket said is counted');
});
