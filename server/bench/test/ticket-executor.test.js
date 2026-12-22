'use strict';

// The local ticket executor's report (plan card 71, CMP-02): the model the OpenVibe.Codes harness resolved is
// reported as `resolved_model`, and an agent that timed out, could not start or left no result reports
// `failed: true` with null cost, time, tokens and turns instead of 0. A fake harness stands in for Codes: no
// network, no provider, no spend.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test: check } = require('node:test');
const executor = require('../scripts/ticket-executor');

const ticket = { id: 'alpha', goal: 'The example test passes.', check: { kind: 'command', value: 'node test/alpha.test.js' }, budget: { turns: 3, active_minutes: 1 }, fixture: { ref: '0'.repeat(40) } };
const input = { ticket, model: 'local', effort: 'high', trial: 1 };
const dirs = [];

/** A Codes directory whose harness yields `events`, then never ends when `hang` (until cancelled). */
function fakeCodes({ events = [], hang = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-fake-codes-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'harness.js'), `'use strict';
const events = ${JSON.stringify(events)};
exports.cancelled = 0;
exports.createHarness = () => ({
    run() {
        let keep = null;
        const it = (async function* () {
            for (const e of events) yield e;
            // A run that never ends, the way a child holding its pipe does; cancel() lets the test process exit.
            if (${hang}) await new Promise(() => { keep = setInterval(() => {}, 1000); });
        })();
        it.cancel = () => { exports.cancelled++; clearInterval(keep); };
        return it;
    },
});
`);
    return dir;
}

async function withCodes(dir, fn) {
    const before = process.env.OPENVIBE_CODES_DIR;
    process.env.OPENVIBE_CODES_DIR = dir;
    try { return await fn(); } finally {
        if (before == null) delete process.env.OPENVIBE_CODES_DIR; else process.env.OPENVIBE_CODES_DIR = before;
    }
}

check('the model the harness resolved is reported, not the requested alias', async () => {
    const fromInit = fakeCodes({ events: [
        { type: 'system', subtype: 'init', model: 'openvibe/auto', resolved_model: 'acme/m1:q4_k_m@rev1' },
        { type: 'result', is_error: false, result: 'done', model: 'openvibe/auto', num_turns: 2, usage: { input_tokens: 100, output_tokens: 20 } },
    ] });
    const agent = await withCodes(fromInit, () => executor.runAgent(input, fromInit));
    assert.strictEqual(agent.failed, false);
    assert.strictEqual(agent.resolved_model, 'acme/m1:q4_k_m@rev1', 'the init event\'s resolution when the result has none');
    assert.strictEqual(agent.tokens, 120);
    const line = executor.report(input, agent, { passed: true, check_output: 'ok' }, { ms: 1500, workspace: fromInit });
    assert.deepStrictEqual([line.model, line.resolved_model, line.failed, line.ms], ['local', 'acme/m1:q4_k_m@rev1', false, 1500]);

    const fromResult = fakeCodes({ events: [
        { type: 'system', subtype: 'init', resolved_model: 'acme/m1@rev1' },
        { type: 'result', is_error: false, result: 'done', resolved_model: 'acme/m3@rev3', num_turns: 1 },
    ] });
    assert.strictEqual((await withCodes(fromResult, () => executor.runAgent(input, fromResult))).resolved_model, 'acme/m3@rev3', 'the result\'s own resolution wins');

    const unsaid = fakeCodes({ events: [{ type: 'result', is_error: false, result: 'done', model: 'deepseek-flash', num_turns: 1 }] });
    assert.strictEqual((await withCodes(unsaid, () => executor.runAgent(input, unsaid))).resolved_model, null, 'a reported name is not a resolution');
});

check('a timed-out agent is cancelled and reports failed with null cost and time', async () => {
    const dir = fakeCodes({ events: [{ type: 'system', subtype: 'init', model: 'local-model' }], hang: true });
    const agent = await withCodes(dir, () => executor.runAgent(input, dir, { deadlineMs: 50 }));
    assert.strictEqual(require(path.join(dir, 'harness')).cancelled, 1, 'the run is cancelled at the deadline');
    assert.deepStrictEqual([agent.failed, agent.cost_usd, agent.tokens, agent.turns, agent.resolved_model], [true, null, null, null, null]);
    assert.match(agent.text, /did not finish/);
    const line = executor.report(input, agent, { passed: false, check_output: 'no' }, { ms: 480000, workspace: dir });
    assert.deepStrictEqual([line.failed, line.cost_usd, line.cost_usd_atoms, line.ms, line.tokens, line.turns], [true, null, null, null, null, null],
        'a cut-off attempt is neither free nor timed');
});

check('an agent that cannot start, or ends without a result, is failed and not free', async () => {
    const missing = path.join(os.tmpdir(), `bench-no-codes-${process.pid}`);
    await withCodes(missing, () => assert.rejects(() => executor.runAgent(input, missing), /harness is not readable/));
    const line = executor.report(input, executor.failedAgent('the OpenVibe.Codes harness is not readable'), { passed: false }, { ms: 30, workspace: missing });
    assert.deepStrictEqual([line.failed, line.cost_usd, line.ms, line.tokens, line.turns], [true, null, null, null, null]);
    const silent = fakeCodes({ events: [] });
    const agent = await withCodes(silent, () => executor.runAgent(input, silent));
    assert.deepStrictEqual([agent.failed, agent.cost_usd, agent.tokens, agent.turns], [true, null, null, null]);
});

check('a trial that could not run at all prints failed with null cost and time', () => {
    const line = executor.failure(new Error('clone failed'));
    assert.deepStrictEqual([line.passed, line.failed, line.cost_usd, line.ms, line.tokens], [false, true, null, null, null]);
    assert.match(line.check_output, /clone failed/);
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
