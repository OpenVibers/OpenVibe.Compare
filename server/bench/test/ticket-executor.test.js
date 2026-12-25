'use strict';

// The local ticket executor's report (plan card 71, CMP-02): the model OpenVibe disclosed on the agent's replies
// (`x_openvibe.resolved_model`) is reported as `resolved_model`, and an agent that timed out, could not start or left no result reports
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

// What the real OpenVibe.Codes harness yields (harness/events.js init/result): the requested name only, never a
// resolution. The fake events below keep to that shape.
const init = (model = 'deepseek-flash') => ({ type: 'system', subtype: 'init', session_id: 's1', agent: 'deepseek', model });
const success = (turns = 1, extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'done', model: 'deepseek-flash', num_turns: turns, ...extra });
const flash = { ...input, model: 'deepseek-flash' };

/** A receipted OpenVibe reply for call `n` that discloses `resolved` (left out when undefined). */
function reply(n, resolved, { receipt = true, offer = 'deepseek/deepseek-flash' } = {}) {
    const x_openvibe = { run_id: `r${n}`, receipt_id: `receipt-r${n}`, provider: 'deepseek', fallback_used: false, synthetic: false, cost_usd: 0.001 };
    if (resolved !== undefined) x_openvibe.resolved_model = resolved;
    const headers = receipt ? { 'x-openvibe-receipt': JSON.stringify({ id: `receipt-r${n}`, run_id: `r${n}`, offer, price: { in: 0, out: 0 } }) } : {};
    return Response.json({ model: 'deepseek-flash', choices: [{}], x_openvibe }, { headers });
}
/** A fetch that answers call i with replies[i](i). */
const replies = (...makers) => { let i = 0; return async () => { const n = i++; return makers[Math.min(n, makers.length - 1)](n); }; };

check('resolved-from-replies: the model OpenVibe disclosed on the replies is reported, not the requested alias', async () => {
    const pinned = 'deepseek-ai/deepseek-flash@rev1';
    const dir = fakeCodes({ calls: 2, events: [init(), success(2, { usage: { input_tokens: 100, output_tokens: 20 } })] });
    const agent = await withCodes(dir, () => executor.runAgent(flash, dir, { fetch: replies((n) => reply(n, pinned)) }));
    assert.strictEqual(agent.failed, false);
    assert.strictEqual(agent.resolved_model, pinned, 'the replies\' x_openvibe.resolved_model');
    assert.strictEqual(agent.tokens, 120);
    const line = executor.report(flash, agent, { passed: true, check_output: 'ok' }, { ms: 1500, workspace: dir });
    assert.deepStrictEqual([line.model, line.resolved_model, line.failed, line.ms], ['deepseek-flash', pinned, false, 1500]);

    // The harness's events are not evidence: a label on them is ignored, and replies that disclose nothing stay unknown.
    const invented = fakeCodes({ calls: 1, events: [{ ...init(), resolved_model: 'acme/m1@rev1' }, success(1, { resolved_model: 'acme/m3@rev3' })] });
    assert.strictEqual((await withCodes(invented, () => executor.runAgent(flash, invented, { fetch: replies((n) => reply(n)) }))).resolved_model, null,
        'an event label is not what answered');
    const unsaid = fakeCodes({ calls: 1, events: [init(), success()] });
    assert.strictEqual((await withCodes(unsaid, () => executor.runAgent(flash, unsaid, { fetch: replies((n) => reply(n)) }))).resolved_model, null, 'a requested name is not a resolution');
    const noCalls = fakeCodes({ events: [init(), success()] });
    assert.strictEqual((await withCodes(noCalls, () => executor.runAgent(flash, noCalls))).resolved_model, null, 'no reply, nothing disclosed');
});

check('resolved-needs-agreement: a disclosure without a receipt, against its offer, or differing between calls is unknown', async () => {
    const pinned = 'deepseek-ai/deepseek-flash@rev1';
    const cases = [
        ['no receipt', [(n) => reply(n, pinned, { receipt: false })]],
        ['a disclosure the offer does not carry', [(n) => reply(n, 'acme/other@rev1')]],
        ['an alias disclosed', [(n) => reply(n, 'openvibe/auto')]],
        ['two calls, two models', [(n) => reply(n, pinned), (n) => reply(n, 'deepseek-ai/deepseek-flash@rev2')]],
        ['two calls, the second says nothing', [(n) => reply(n, pinned), (n) => reply(n)]],
    ];
    for (const [name, makers] of cases) {
        const dir = fakeCodes({ calls: 2, events: [init(), success(2)] });
        const agent = await withCodes(dir, () => executor.runAgent(flash, dir, { fetch: replies(...makers) }));
        assert.strictEqual(agent.resolved_model, null, name);
        assert.strictEqual(executor.report(flash, agent, { passed: true }, { ms: 5, workspace: dir }).resolved_model, null, `${name}: the printed line`);
    }
    // A failed call answered nothing, so it does not unsettle the calls that did.
    const dir = fakeCodes({ calls: 2, events: [init(), success(2)] });
    const fetch = replies((n) => Response.json({ error: 'busy' }, { status: 503 }), (n) => reply(n, pinned));
    assert.strictEqual((await withCodes(dir, () => executor.runAgent(flash, dir, { fetch }))).resolved_model, pinned);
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
        const dir = fakeCodes({ events: [init(), result] });
        const agent = await withCodes(dir, () => executor.runAgent(input, dir));
        assert.deepStrictEqual([agent.failed, agent.ok, agent.cost_usd, agent.cost_usd_atoms, agent.tokens, agent.turns], [true, false, null, null, null, null], JSON.stringify(result));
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
    const measured = () => Response.json({ model: 'deepseek-flash', choices: [{}], x_openvibe: { run_id: 'r1', receipt_id: 'receipt-r1', provider: 'deepseek', fallback_used: false, synthetic: false, cost_usd: 0.002 } },
        { headers: { 'x-openvibe-receipt': JSON.stringify({ id: 'receipt-r1', run_id: 'r1', offer: 'deepseek/deepseek-flash', price: { in: 0, out: 0 } }) } });
    const dir = fakeCodes({ calls: 1, events: [{ type: 'result', subtype: 'error', is_error: true, result: 'stopped', num_turns: 1 }] });
    const agent = await withCodes(dir, () => executor.runAgent({ ...input, model: 'deepseek-flash' }, dir, { fetch: async () => measured() }));
    assert.deepStrictEqual([agent.failed, agent.cost_usd, agent.cost_usd_atoms == null, agent.tokens, agent.turns], [true, 0.002, false, null, null]);
    assert.strictEqual(agent.resolved_model, null, 'a reply that disclosed nothing names nothing');
    const disclosed = fakeCodes({ calls: 1, events: [init(), { type: 'result', subtype: 'error', is_error: true, result: 'stopped', model: 'deepseek-flash', num_turns: 1 }] });
    const named = await withCodes(disclosed, () => executor.runAgent(flash, disclosed, { fetch: replies((n) => reply(n, 'deepseek-ai/deepseek-flash@rev1')) }));
    assert.deepStrictEqual([named.failed, named.resolved_model], [true, 'deepseek-ai/deepseek-flash@rev1'], 'what ran is still reported when the attempt errs');
    const line = executor.report(input, agent, { passed: false }, { ms: 1200, workspace: dir });
    assert.deepStrictEqual([line.failed, line.cost_usd, line.ms], [true, 0.002, null]);
});

check('invalid-resolution-type: a disclosed model that is not a string is unknown, never an object string', async () => {
    for (const bad of [{ id: 'deepseek-flash' }, ['deepseek-flash'], 42, true]) {
        const dir = fakeCodes({ calls: 1, events: [init(), success()] });
        const agent = await withCodes(dir, () => executor.runAgent(flash, dir, { fetch: replies((n) => reply(n, bad)) }));
        assert.strictEqual(agent.resolved_model, null, JSON.stringify(bad));
        assert.strictEqual(executor.report(flash, { ...agent, resolved_model: bad }, { passed: true }, { ms: 5, workspace: dir }).resolved_model, null, 'the printed line too');
    }
});

check('blank-resolution-is-unknown: a blank or control-character disclosure names nothing', async () => {
    for (const blank of ['', '   ', '\t\n', 'deepseek-ai/\u0000deepseek-flash']) {
        const dir = fakeCodes({ calls: 1, events: [init(), success()] });
        assert.strictEqual((await withCodes(dir, () => executor.runAgent(flash, dir, { fetch: replies((n) => reply(n, blank)) }))).resolved_model, null, JSON.stringify(blank));
    }
    const padded = fakeCodes({ calls: 1, events: [init(), success()] });
    assert.strictEqual((await withCodes(padded, () => executor.runAgent(flash, padded, { fetch: replies((n) => reply(n, '  deepseek-ai/deepseek-flash@rev3 ')) }))).resolved_model, 'deepseek-ai/deepseek-flash@rev3');
});

check('a disclosed model survives the end of the stream, a crash and the deadline', async () => {
    const pinned = 'deepseek-ai/deepseek-flash@rev1';
    const cases = [
        ['success', { events: [init(), success()] }, {}, false],
        ['the stream ends without a result', { events: [init()] }, {}, true],
        ['the harness crashes mid-stream', { events: [init()], fail: true }, {}, true],
        ['the deadline passes', { events: [init()], hang: true }, { deadlineMs: 50 }, true],
    ];
    for (const [name, spec, options, failed] of cases) {
        const dir = fakeCodes({ ...spec, calls: 1 });
        const agent = await withCodes(dir, () => executor.runAgent(flash, dir, { ...options, fetch: replies((n) => reply(n, pinned)) }));
        assert.strictEqual(agent.failed, failed, name);
        assert.strictEqual(agent.resolved_model, pinned, name);
        const line = executor.report(flash, agent, { passed: false }, { ms: 10, workspace: dir });
        assert.strictEqual(line.resolved_model, pinned, `${name}: the printed line`);
        if (failed) assert.deepStrictEqual([line.ms, line.tokens, line.turns], [null, null, null], name);
    }
    const none = fakeCodes({ events: [init()], fail: true });
    assert.strictEqual((await withCodes(none, () => executor.runAgent(flash, none))).resolved_model, null);
});
