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
    assert.deepEqual(gate.verdicts[0].sample, { enough: false, warnings: ['times not recorded'] });
    assert.equal(tickets.evaluateGate([], bar).enough_data, false);
    assert.ok(!cli.gateLines(tickets.evaluateGate([], bar)).includes('gate sample: NOT ENOUGH DATA'), 'no rows already fails the gate');
});
