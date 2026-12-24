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

/**
 * A Codes directory whose harness makes `calls` chat completion requests through the fetch it is given, yields
 * `events`, then never ends when `hang` (until cancelled).
 */
function fakeCodes({ events = [], hang = false, calls = 0, fail = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-fake-codes-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'harness.js'), `'use strict';
const events = ${JSON.stringify(events)};
exports.cancelled = 0;
exports.createHarness = ({ fetch }) => ({
    run() {
        let keep = null;
        const it = (async function* () {
            for (let i = 0; i < ${calls}; i++) await fetch('https://fixture.invalid/v1/chat/completions', { method: 'POST' });
            for (const e of events) yield e;
            if (${fail}) throw new Error('the harness crashed');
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

check('terminal-error-is-failed: an agent that ends in an error is failed, with unknown time and no invented spend', async () => {
    // The harness's own error shape (is_error with subtype error), and an error subtype alone: no measured spend.
    for (const result of [
        { type: 'result', subtype: 'error', is_error: true, result: 'the provider refused', num_turns: 1, usage: { input_tokens: 40, output_tokens: 2 } },
        { type: 'result', subtype: 'error', result: 'the provider refused', num_turns: 1, usage: { input_tokens: 40, output_tokens: 2 } },
        { type: 'result', subtype: 'error_max_turns', is_error: false, result: 'out of turns', num_turns: 3 },
    ]) {
        const dir = fakeCodes({ events: [{ type: 'system', subtype: 'init', resolved_model: 'acme/m1@rev1' }, result] });
        const agent = await withCodes(dir, () => executor.runAgent(input, dir));
        assert.deepStrictEqual([agent.failed, agent.ok, agent.cost_usd, agent.cost_usd_atoms, agent.tokens, agent.turns], [true, false, null, null, null, null], JSON.stringify(result));
        assert.strictEqual(agent.resolved_model, 'acme/m1@rev1', 'what ran is still reported');
        assert.notStrictEqual(agent.model_evidence.status, 'verified');
        const line = executor.report(input, agent, { passed: true, check_output: 'ok' }, { ms: 1500, workspace: dir });
        assert.deepStrictEqual([line.failed, line.cost_usd, line.ms, line.tokens, line.turns, line.agent_ok], [true, null, null, null, null, false], 'not a comparable attempt');
    }
    // A dummy agent that is not ok, or that does not say it finished, is failed in the printed line too.
    for (const agent of [{ ok: false, text: 'error', cost_usd: null, tokens: 7, turns: 1 }, { ok: true, text: 'done', cost_usd: null, tokens: 7, turns: 1 }, { failed: false, ok: false, text: 'x', cost_usd: null, tokens: 7, turns: 1 }]) {
        const line = executor.report(input, agent, { passed: false }, { ms: 900, workspace: '/w' });
        assert.deepStrictEqual([line.failed, line.cost_usd, line.ms, line.tokens, line.turns], [true, null, null, null, null], JSON.stringify(agent));
    }
});

check('a terminal error keeps a fully measured spend: a failed attempt is never shown as free', async () => {
    const reply = () => Response.json({ model: 'deepseek-flash', choices: [{}], x_openvibe: { run_id: 'r1', receipt_id: 'receipt-r1', provider: 'deepseek', fallback_used: false, synthetic: false, cost_usd: 0.002 } },
        { headers: { 'x-openvibe-receipt': JSON.stringify({ id: 'receipt-r1', run_id: 'r1', offer: 'deepseek/deepseek-flash', price: { in: 0, out: 0 } }) } });
    const dir = fakeCodes({ calls: 1, events: [{ type: 'result', subtype: 'error', is_error: true, result: 'stopped', num_turns: 1 }] });
    const agent = await withCodes(dir, () => executor.runAgent({ ...input, model: 'deepseek-flash' }, dir, { fetch: async () => reply() }));
    assert.deepStrictEqual([agent.failed, agent.cost_usd, agent.cost_usd_atoms == null, agent.tokens, agent.turns], [true, 0.002, false, null, null]);
    const line = executor.report(input, agent, { passed: false }, { ms: 1200, workspace: dir });
    assert.deepStrictEqual([line.failed, line.cost_usd, line.ms], [true, 0.002, null]);
});

check('invalid-resolution-type: a resolved model that is not a string is unknown, never an object string', async () => {
    for (const bad of [{ id: 'acme/m1' }, ['acme/m1'], 42, true]) {
        const dir = fakeCodes({ events: [{ type: 'result', is_error: false, result: 'done', resolved_model: bad, num_turns: 1 }] });
        const agent = await withCodes(dir, () => executor.runAgent(input, dir));
        assert.strictEqual(agent.resolved_model, null, JSON.stringify(bad));
        assert.strictEqual(executor.report(input, { ...agent, resolved_model: bad }, { passed: true }, { ms: 5, workspace: dir }).resolved_model, null, 'the printed line too');
    }
    const fromInit = fakeCodes({ events: [{ type: 'system', subtype: 'init', resolved_model: 'acme/m1@rev1' }, { type: 'result', is_error: false, result: 'done', resolved_model: { name: 'x' }, num_turns: 1 }] });
    assert.strictEqual((await withCodes(fromInit, () => executor.runAgent(input, fromInit))).resolved_model, 'acme/m1@rev1', 'an invalid label falls back to valid evidence');
});

check('blank-resolution-does-not-override: a blank label keeps the known one, or stays unknown', async () => {
    for (const blank of ['', '   ', '\t\n', 'acme/\u0000m1']) {
        const kept = fakeCodes({ events: [{ type: 'system', subtype: 'init', resolved_model: 'acme/m1@rev1' }, { type: 'result', is_error: false, result: 'done', resolved_model: blank, num_turns: 1 }] });
        assert.strictEqual((await withCodes(kept, () => executor.runAgent(input, kept))).resolved_model, 'acme/m1@rev1', JSON.stringify(blank));
        const none = fakeCodes({ events: [{ type: 'system', subtype: 'init', resolved_model: blank }, { type: 'result', is_error: false, result: 'done', resolved_model: blank, num_turns: 1 }] });
        assert.strictEqual((await withCodes(none, () => executor.runAgent(input, none))).resolved_model, null, JSON.stringify(blank));
    }
    const padded = fakeCodes({ events: [{ type: 'result', is_error: false, result: 'done', resolved_model: '  acme/m3@rev3 ', num_turns: 1 }] });
    assert.strictEqual((await withCodes(padded, () => executor.runAgent(input, padded))).resolved_model, 'acme/m3@rev3');
});

check('a disclosed model survives a later init without one, the end of the stream, a crash and the deadline', async () => {
    const init = { type: 'system', subtype: 'init', model: 'openvibe/auto', resolved_model: 'sample/rev1' };
    const bare = { type: 'system', subtype: 'init', model: 'openvibe/auto' };
    const ok = { type: 'result', is_error: false, result: 'done', num_turns: 1 };
    const cases = [
        ['a second init without a label, then success', { events: [init, bare, ok] }, {}, false],
        ['a second init with a blank label, then success', { events: [init, { ...bare, resolved_model: '  ' }, ok] }, {}, false],
        ['the stream ends after the init', { events: [init] }, {}, true],
        ['the stream ends after a bare second init', { events: [init, bare] }, {}, true],
        ['the harness crashes mid-stream', { events: [init], fail: true }, {}, true],
        ['the deadline passes', { events: [init], hang: true }, { deadlineMs: 50 }, true],
        ['the deadline passes after a bare second init', { events: [init, bare], hang: true }, { deadlineMs: 50 }, true],
    ];
    for (const [name, spec, options, failed] of cases) {
        const dir = fakeCodes(spec);
        const agent = await withCodes(dir, () => executor.runAgent(input, dir, options));
        assert.strictEqual(agent.failed, failed, name);
        assert.strictEqual(agent.resolved_model, 'sample/rev1', name);
        const line = executor.report(input, agent, { passed: false }, { ms: 10, workspace: dir });
        assert.strictEqual(line.resolved_model, 'sample/rev1', `${name}: the printed line`);
        if (failed) assert.deepStrictEqual([line.cost_usd, line.ms, line.tokens, line.turns], [null, null, null, null], name);
    }
    // A later result's own valid label still wins; an attempt that disclosed nothing stays unknown.
    const later = fakeCodes({ events: [init, { ...ok, resolved_model: 'sample/rev2' }] });
    assert.strictEqual((await withCodes(later, () => executor.runAgent(input, later))).resolved_model, 'sample/rev2');
    const none = fakeCodes({ events: [bare], fail: true });
    assert.strictEqual((await withCodes(none, () => executor.runAgent(input, none))).resolved_model, null);
});

check('a trial that could not run at all prints failed with null cost and time', () => {
    const line = executor.failure(new Error('clone failed'));
    assert.deepStrictEqual([line.passed, line.failed, line.cost_usd, line.ms, line.tokens], [false, true, null, null, null]);
    assert.match(line.check_output, /clone failed/);
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
