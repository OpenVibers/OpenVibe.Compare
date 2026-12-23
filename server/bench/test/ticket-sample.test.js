'use strict';

/**
 * CMP-02: the gate's minimum-sample warning. One lucky result is not a qualification sample: a row with a failed
 * attempt, or with fewer than three measured cold or warm times, is marked as not enough data beside its verdict,
 * and the CLI says so. The warning never changes the verdict or `ok`.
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
const suiteOf = (ids) => ({ format: tickets.FORMAT, suite: 'sample-suite', title: 'Sample suite', models: ['deepseek-flash'], trials: 3, tickets: ids.map(ticketDoc) });
const bar = { min_pass_at_1: 0.5 };
const ok = ({ trial }) => ({ passed: true, cost_usd: 0.001, ms: trial === 1 ? 9000 : 1000 + trial, tokens: 10, model_evidence });
const run = (ids, execute) => runner.runSuite({ suite: suiteOf(ids), run: true, trials: 3, models: ['deepseek-flash'], execute });

test('a full, clean sample is enough data and prints no warning', async () => {
    const out = await run(['alpha', 'beta', 'gamma'], ok);
    const gate = tickets.evaluateGate(out.table, bar);
    assert.equal(gate.ok, true);
    assert.equal(gate.enough_data, true);
    assert.deepEqual(gate.verdicts[0].sample, { enough: true, warnings: [] });
    const lines = cli.gateLines(gate);
    assert.ok(!lines.some((l) => /not enough data|NOT ENOUGH DATA/.test(l)), lines.join('\n'));
    assert.equal(lines.at(-1), 'gate: PASS');
});

test('a passing row with a failed attempt is marked as not enough data, without changing the verdict', async () => {
    const out = await run(['alpha', 'beta', 'gamma'], (t) => (t.ticket.id === 'beta' && t.trial === 2 ? { passed: true, failed: true, model_evidence } : ok(t)));
    const gate = tickets.evaluateGate(out.table, bar);
    assert.equal(gate.verdicts[0].verdict, 'pass', gate.verdicts[0].reasons.join('; '));
    assert.equal(gate.ok, true, 'the warning does not fail the gate');
    assert.equal(gate.enough_data, false);
    assert.equal(gate.verdicts[0].sample.enough, false);
    assert.ok(gate.verdicts[0].sample.warnings.includes('1 failed attempt'), gate.verdicts[0].sample.warnings.join('; '));
    const lines = cli.gateLines(gate);
    assert.match(lines[0], / · pass · not enough data \(1 failed attempt\)$/);
    assert.deepEqual(lines.slice(-2), ['gate sample: NOT ENOUGH DATA', 'gate: PASS']);
});

test('too few measured times is not enough data: one ticket has one cold time, unknown times count as none', async () => {
    const one = tickets.evaluateGate((await run(['alpha'], ok)).table, bar);
    assert.equal(one.verdicts[0].verdict, 'pass');
    assert.deepEqual(one.verdicts[0].sample.warnings, ['cold time measured 1 time, need at least 3', 'warm time measured 2 times, need at least 3']);
    const untimed = tickets.evaluateGate((await run(['alpha', 'beta', 'gamma'], (t) => ({ ...ok(t), ms: null }))).table, bar);
    assert.deepEqual(untimed.verdicts[0].sample.warnings, ['cold time measured 0 times, need at least 3', 'warm time measured 0 times, need at least 3']);
    assert.equal(untimed.enough_data, false);
});

test('a row without the time split, or no rows at all, is never enough data', () => {
    const row = { model: 'local', effort: null, k: 3, pass_at_1: 1, pass_at_k: 1, cost_per_solved: 0, insufficient_trials: false, failed_attempts: null };
    const gate = tickets.evaluateGate([row], bar);
    assert.equal(gate.verdicts[0].verdict, 'pass');
    assert.deepEqual(gate.verdicts[0].sample, { enough: false, warnings: ['failed attempts not recorded', 'times not recorded'] });
    assert.equal(tickets.evaluateGate([], bar).enough_data, false);
    assert.ok(!cli.gateLines(tickets.evaluateGate([], bar)).includes('gate sample: NOT ENOUGH DATA'), 'no rows already fails the gate');
});

// Stored runs read back through scoreRuns (GET /api/v1/rankings?metric=tickets): 3 tickets x 3 trials, every try timed.
const storedRows = (mark) => {
    const runs = [0, 1, 2].map((i) => ({ id: `r${i}`, model: 'deepseek-flash', cost_usd: 0.009, ms: 3000, created_at: `2026-12-2${i}T00:00:00Z` }));
    const tasks = new Map(runs.map((r, i) => [r.id, ['alpha', 'beta', 'gamma'].map((id, j) => {
        const failed = mark(i, j);
        return { task_id: id, score: 100, cost_usd: 0.003, ms: 1000 + i, ...(failed === undefined ? {} : { failed }) };
    })]));
    return tickets.scoreRuns(runs, tasks).entries;
};

test('an unknown failed count is not zero: runs stored without the mark are not enough data', () => {
    const unmarked = storedRows(() => undefined);
    assert.equal(unmarked[0].failed_attempts, null);
    assert.equal(unmarked[0].failed_n, 0);
    const gate = tickets.evaluateGate(unmarked, bar);
    assert.equal(gate.verdicts[0].verdict, 'pass');
    assert.deepEqual(gate.verdicts[0].sample, { enough: false, warnings: ['failed attempts not recorded'] });
    assert.equal(gate.enough_data, false);
    assert.match(cli.gateLines(gate)[0], / · pass · not enough data \(failed attempts not recorded\)$/);
});

test('a partly marked row says on how many tries the mark was recorded; a fully marked one is enough', () => {
    const part = storedRows((i, j) => (i === 0 ? false : undefined));
    assert.deepEqual([part[0].failed_attempts, part[0].failed_n, part[0].task_trials], [0, 3, 9]);
    assert.deepEqual(tickets.sampleCheck(part[0]), { enough: false, warnings: ['failed mark recorded on only 3 of 9 tries'] });
    const full = storedRows(() => false);
    assert.deepEqual([full[0].failed_attempts, full[0].failed_n], [0, 9]);
    assert.deepEqual(tickets.sampleCheck(full[0]), { enough: true, warnings: [] });
    assert.equal(tickets.evaluateGate(full, bar).enough_data, true);
});

test('a bad count from the wire reads as unknown, never as none', () => {
    for (const bad of [-1, 1.5, '2', NaN, Infinity, {}]) {
        const s = tickets.sampleCheck({ failed_attempts: bad, failed_n: 9, task_trials: 9, latency: { cold: { n: 3, median: 1 }, warm: { n: 6, median: 1 } } });
        assert.deepEqual(s.warnings, ['failed attempts not recorded'], String(bad));
    }
});

test('the check reads the rows and never changes them, so a second gate over the same table says the same', async () => {
    const out = await run(['alpha', 'beta', 'gamma'], (t) => (t.trial === 2 && t.ticket.id === 'alpha' ? { failed: true } : ok(t)));
    const before = JSON.stringify(out.table);
    const first = tickets.evaluateGate(out.table, bar), second = tickets.evaluateGate(out.table, bar);
    assert.equal(JSON.stringify(out.table), before);
    assert.deepEqual(second, first);
    assert.equal(first.enough_data, false);
});
