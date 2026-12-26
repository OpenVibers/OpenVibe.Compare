'use strict';
/**
 * Private eval runs with an explicit spending cap (plan item 280). Three groups, as the review named them:
 *
 *   cap-before-every-task   every task, the first included, is admitted only when its ceiling (the pinned offer's
 *                           published price times an upper bound of its tokens) fits what is left of the cap
 *   typed-late-receipt      a cost is known (a true 0 too) or not (missing, malformed, ambiguous, a lost answer);
 *                           a failed call's reported cost counts; a late receipt is settled once
 *   recovery-rollover       a lost answer, a restart, a stopped worker, the allowance switched on or off, midnight
 *                           and an exact remainder: the same run, a durable hold and whole nano-dollars
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createBenchJobs } = require('../server/bench/jobs');
const money = require('../server/bench/eval-money');

const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const PRICE = { in: 1, out: 1 }; // US dollars per million tokens
const OFFER = { provider: 'acme', model: 'alpha-1' };
const UNPRICED = { provider: 'beta', model: 'beta-2' };
const DAY = 86_400_000;

(async () => {
    let clock = Date.parse('2026-12-22T12:00:00.000Z');
    const t = await boot({
        now: () => clock,
        env: { BENCH_EVALS_PER_DAY: '100' },
        aiOptions: {
            costUsd: 0.000001,
            market: { offers: [
                { provider: 'acme', provider_model: 'alpha-1', model: 'alpha-1', price: PRICE },
                { provider: 'beta', provider_model: 'beta-2', model: 'beta-2' },
            ] },
        },
    });
    const st = t.ai.state;
    const defaults = { costUsd: 0.000001, shape: null, refuse: null, pollStatus: null, replayKeys: false, runPatch: null };
    // Each check starts from the fake AI's defaults with the allowance off, whatever a failed check before it left.
    const reset = () => { Object.assign(st, defaults); t.config.bench.evalFreeUsdPerDay = 0; };
    const db = t.ctx.s.db;
    const entry = (await t.ctx.bench.getKind('vision.answer')).entry;
    const system = t.ctx.ai.systemPrompt(entry);
    const maxTokens = t.ctx.ai.maxTokensFor(entry);
    const ceilingOf = (prompt) => money.ceilingNano({ inputTokens: money.inputTokenBound(system, prompt), outputTokens: maxTokens, price: PRICE });
    const usd = (nano) => Number(`${nano}e-9`);
    const generated = () => t.ai.requests.filter((r) => r.path === '/api/v1/generate').length;
    let users = 0;
    const person = () => t.network.addUser(`p${++users}`);
    const newEval = async (who, prompts) => {
        const r = await t.get('/api/v1/evals', { as: who, json: { kind_id: 'vision.answer', name: 'Capped suite', test_suite: prompts.map((prompt) => ({ prompt })) } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().eval.id;
    };
    const start = (who, evalId, json = {}, headers = {}) => t.get(`/api/v1/evals/${evalId}/run`, { as: who, json, headers });
    const runOf = async (who, evalId, runId) => (await t.get(`/api/v1/evals/${evalId}/results`, { as: who })).json().runs.find((x) => x.id === runId);
    const started = async (who, prompts, json) => {
        const evalId = await newEval(who, prompts);
        const r = await start(who, evalId, json);
        assert.strictEqual(r.status, 202, r.text);
        return { evalId, run: r.json().run };
    };
    const setFree = (v) => { t.config.bench.evalFreeUsdPerDay = v; };
    const P3 = ['What is 1 + 1?', 'What is 2 + 2?', 'What is 3 + 3?'];

    // ── cap-before-every-task ──────────────────────────────
    await check('cap-before-every-task: a first task whose ceiling exceeds the cap is never started', async () => {
        reset();
        st.costUsd = 5; // the synthetic actual cost would be far past the cap: it must never be incurred
        const who = person();
        const cap = ceilingOf(P3[0]) - 1;
        const { evalId, run } = await started(who, P3.slice(0, 2), { offers: [OFFER], max_usd: usd(cap) });
        assert.strictEqual(run.max_usd, usd(cap));
        const before = generated();
        await t.tick();
        assert.strictEqual(generated() - before, 0, 'no call was made');
        const done1 = await runOf(who, evalId, run.id);
        assert.strictEqual(done1.status, 'ready');
        assert.deepStrictEqual(done1.results.map((x) => x.skipped), ['spending_cap', 'spending_cap']);
        assert.strictEqual(done1.spent_usd, 0);
        assert.strictEqual(done1.cost, 'known');
    });

    await check('cap-before-every-task: a variable ceiling is checked before each task against what is left', async () => {
        reset();
        const who = person();
        const prompts = ['Short one?', 'x'.repeat(30_000), 'Short two?'];
        const cap = 1000 + Math.max(ceilingOf(prompts[0]), ceilingOf(prompts[2]));
        assert.ok(1000 + ceilingOf(prompts[1]) > cap);
        const { evalId, run } = await started(who, prompts, { offers: [OFFER], max_usd: usd(cap) });
        const before = generated();
        await t.tick();
        assert.strictEqual(generated() - before, 2);
        const r = await runOf(who, evalId, run.id);
        assert.deepStrictEqual(r.results.map((x) => x.skipped || x.state), ['done', 'spending_cap', 'done']);
        let spent = 0;
        for (const x of r.results) {
            if (x.state !== 'done') continue;
            assert.ok(spent + x.ceiling_nano <= cap, 'every started task fitted its ceiling within the cap');
            spent += x.cost_nano;
        }
        assert.strictEqual(r.spent_usd, 0.000002);
        assert.strictEqual(r.held_usd, 0);
    });

    await check('cap-before-every-task: an offer with no published price is not started under a cap', async () => {
        reset();
        const who = person();
        for (const offers of [[UNPRICED], []]) {
            const { evalId, run } = await started(who, P3.slice(0, 1), { offers, max_usd: 1 });
            const before = generated();
            await t.tick();
            assert.strictEqual(generated() - before, 0, JSON.stringify(offers));
            assert.deepStrictEqual((await runOf(who, evalId, run.id)).results.map((x) => x.skipped), ['price_unknown']);
        }
    });

    await check('cap-before-every-task: a task that costs more than its ceiling ends the run', async () => {
        reset();
        st.costUsd = 1;
        const who = person();
        const { evalId, run } = await started(who, P3, { offers: [OFFER], max_usd: 5 });
        const before = generated();
        await t.tick();
        assert.strictEqual(generated() - before, 1);
        const r = await runOf(who, evalId, run.id);
        assert.strictEqual(r.results[0].cost_usd, 1);
        assert.strictEqual(r.results[0].ends_run, 'ceiling_exceeded');
        assert.deepStrictEqual(r.results.slice(1).map((x) => x.skipped), ['ceiling_exceeded', 'ceiling_exceeded']);
        assert.strictEqual(r.spent_usd, 1);
    });

    // ── typed-late-receipt ─────────────────────────────────
    const oneTask = async (json = {}) => {
        const who = person();
        const { evalId, run } = await started(who, P3.slice(0, 1), json);
        await t.tick();
        return { who, evalId, run: await runOf(who, evalId, run.id) };
    };

    await check('typed-late-receipt: a malformed or missing cost is unknown, never a guessed number', async () => {
        for (const [value, reason] of [['abc', 'malformed'], [true, 'malformed'], [{ usd: 1 }, 'malformed'], [-1, 'malformed'], ['1e999', 'malformed'], [[], 'malformed'], [null, 'not_reported']]) {
            reset();
            st.costUsd = value;
            const { run } = await oneTask();
            assert.strictEqual(run.cost, 'unknown', JSON.stringify(value));
            assert.strictEqual(run.spent_usd, null, JSON.stringify(value));
            assert.strictEqual(run.results[0].cost, 'unknown');
            assert.strictEqual(run.results[0].cost_usd, null);
            assert.strictEqual(run.results[0].cost_reason, reason, JSON.stringify(value));
        }
    });

    await check('typed-late-receipt: a true zero is a known 0, and two fields that disagree are unknown', async () => {
        reset();
        st.costUsd = 0;
        const zero = (await oneTask()).run;
        assert.strictEqual(zero.cost, 'known');
        assert.strictEqual(zero.spent_usd, 0);
        assert.strictEqual(zero.results[0].cost_usd, 0);
        reset();
        st.costUsd = 0.001;
        st.shape = (run) => ({ ...run, cost_usd: 0.002 });
        const ambiguous = (await oneTask()).run;
        assert.strictEqual(ambiguous.results[0].cost_reason, 'ambiguous');
        assert.strictEqual(ambiguous.spent_usd, null);
    });

    await check('typed-late-receipt: an unknown cost ends a capped run', async () => {
        reset();
        st.costUsd = 'abc';
        const who = person();
        const { evalId, run } = await started(who, P3, { offers: [OFFER], max_usd: 1 });
        const before = generated();
        await t.tick();
        assert.strictEqual(generated() - before, 1);
        const r = await runOf(who, evalId, run.id);
        assert.deepStrictEqual(r.results.slice(1).map((x) => x.skipped), ['cost_unknown', 'cost_unknown']);
        assert.strictEqual(r.spent_usd, null);
    });

    await check('typed-late-receipt: a failed call counts the cost it reports; a refusal costs a known 0', async () => {
        reset();
        st.costUsd = 0.0005;
        st.shape = (run) => ({ ...run, status: 'failed', output: null, error: { code: 'provider.error', detail: 'upstream 500' } });
        const failed = (await oneTask()).run;
        assert.strictEqual(failed.results[0].state, 'error');
        assert.strictEqual(failed.results[0].cost, 'known');
        assert.strictEqual(failed.spent_usd, 0.0005);
        reset();
        st.shape = (run) => ({ ...run, status: 'failed', output: null, usage: { tokens_in: 1 } });
        assert.strictEqual((await oneTask()).run.spent_usd, null, 'a failed run with no cost is not known');
        reset();
        st.refuse = () => ({ status: 422, body: { code: 'input.invalid', detail: 'refused before any provider' } });
        const refused = (await oneTask()).run;
        assert.strictEqual(refused.results[0].state, 'error');
        assert.strictEqual(refused.results[0].cost, 'known');
        assert.strictEqual(refused.spent_usd, 0);
    });

    await check('typed-late-receipt: a lost answer is reconciled from the late receipt exactly once', async () => {
        reset();
        st.shape = (run) => ({ ...run, status: 'running', output: null, usage: {} });
        st.pollStatus = 500;
        const { who, evalId, run } = await oneTask();
        assert.strictEqual(run.cost, 'unknown');
        assert.strictEqual(run.results[0].cost_reason, 'no_answer');
        const aiRun = run.results[0].ai_run_id;
        assert.match(aiRun, /^run_/);
        // AI finishes the run later and reports what it cost.
        st.pollStatus = null;
        Object.assign(st.runs.get(aiRun), { status: 'succeeded', output: { text: '4' }, usage: { cost_usd: 0.0007 } });
        const settled = await Promise.all([t.ctx.jobs.reconcileEvalRuns(), t.ctx.jobs.reconcileEvalRuns()]);
        assert.strictEqual(settled[0] + settled[1], 1, 'settled once');
        await t.tick();
        assert.strictEqual(await t.ctx.jobs.reconcileEvalRuns(), 0);
        const after = await runOf(who, evalId, run.id);
        assert.strictEqual(after.cost, 'known');
        assert.strictEqual(after.spent_usd, 0.0007);
        assert.strictEqual(after.results[0].reconciled, 'late_receipt');
    });

    await check('typed-late-receipt: a late run that ends with no usable cost stays unknown and is not asked again', async () => {
        reset();
        st.shape = (run) => ({ ...run, status: 'running', output: null, usage: {} });
        st.pollStatus = 500;
        const { who, evalId, run } = await oneTask();
        st.pollStatus = null;
        Object.assign(st.runs.get(run.results[0].ai_run_id), { status: 'succeeded', output: { text: '4' }, usage: { cost_usd: 'n/a' } });
        assert.strictEqual(await t.ctx.jobs.reconcileEvalRuns(), 0);
        const after = await runOf(who, evalId, run.id);
        assert.strictEqual(after.spent_usd, null);
        assert.strictEqual(after.results[0].reconciled, 'final_unknown');
    });

    await check('typed-late-receipt: a capped run keeps what it cost and which model answered apart', async () => {
        // The cost receipt a cap reads and the model receipt (what was asked for, what OpenVibe.AI says answered) are
        // two things: an answer's model receipt never hides its cost, and its cost never stands in for its model.
        reset();
        let n = 0;
        st.runPatch = (body, pick) => (n++ === 1 ? { provenance: { provider: 'other', model: pick.model } } : {});
        const who = person();
        const { evalId, run } = await started(who, P3.slice(0, 2), { offers: [OFFER], max_usd: 1 });
        await t.tick();
        const r = await runOf(who, evalId, run.id);
        assert.deepStrictEqual(r.results.map((x) => [x.state, x.cost, x.cost_nano]), [['done', 'known', 1000], ['done', 'known', 1000]]);
        assert.strictEqual(r.spent_usd, 0.000002);
        assert.strictEqual(r.cost, 'known');
        assert.deepStrictEqual(r.results.map((x) => x.receipt), ['matched', 'substituted']);
        assert.deepStrictEqual(r.results.map((x) => x.requested), [OFFER, OFFER]);
        assert.deepStrictEqual(r.results.map((x) => [x.ran.provider, x.provider]), [['acme', 'acme'], ['other', 'other']]);
        reset();
        st.costUsd = 0.0005;
        st.shape = (one) => ({ ...one, status: 'failed', output: null, error: { code: 'provider.error', detail: 'upstream 500' } });
        const failed = (await oneTask({ offers: [OFFER] })).run.results[0];
        assert.deepStrictEqual([failed.state, failed.cost, failed.cost_usd], ['error', 'known', 0.0005]);
        assert.deepStrictEqual([failed.receipt, failed.ran, failed.requested], ['no_answer', null, OFFER]);
    });

    // ── recovery-rollover ──────────────────────────────────
    await check('recovery-rollover: a retried start under one Idempotency-Key is the same run', async () => {
        reset();
        const who = person();
        const evalId = await newEval(who, P3);
        const a = await start(who, evalId, { offers: [OFFER], max_usd: 1 }, { 'Idempotency-Key': 'start-1' });
        const b = await start(who, evalId, { offers: [OFFER], max_usd: 1 }, { 'Idempotency-Key': 'start-1' });
        assert.strictEqual(a.status, 202, a.text);
        assert.strictEqual(b.status, 202, b.text);
        assert.strictEqual(b.json().run.id, a.json().run.id);
        assert.strictEqual(b.headers.get('idempotent-replayed'), 'true');
        assert.strictEqual(await db.value('SELECT count(*)::int FROM bench_eval_runs WHERE eval_id = $1', [evalId]), 1);
        const other = await start(who, evalId, { offers: [OFFER], max_usd: 2 }, { 'Idempotency-Key': 'start-1' });
        assert.strictEqual(other.status, 409, other.text);
        assert.strictEqual(other.json().code, 'bench.idempotency_conflict');
        const bad = await start(who, evalId, {}, { 'Idempotency-Key': 'x'.repeat(201) });
        assert.strictEqual(bad.status, 422, bad.text);
        await t.tick();
    });

    await check('recovery-rollover: the MCP tool checks before it creates, and replays under its key', async () => {
        reset();
        const who = person();
        const evals = () => db.value('SELECT count(*)::int FROM bench_evals WHERE owner = $1', [who.subject]);
        const call = (args, id) => t.get('/mcp', { as: who, json: rpc('tools/call', { name: 'bench.run_eval', arguments: { kind: 'vision.answer', test_suite: [{ prompt: 'x' }], ...args } }, id) });
        for (const max_usd of ['abc', 0, 1001, true]) {
            const r = await call({ max_usd }, 1);
            assert.strictEqual(r.json().result.isError, true, r.text);
        }
        assert.strictEqual(await evals(), 0, 'a refused call leaves no eval behind');
        const first = await call({ max_usd: 1, offers: [OFFER], idempotency_key: 'mcp-1' }, 2);
        const again = await call({ max_usd: 1, offers: [OFFER], idempotency_key: 'mcp-1' }, 3);
        assert.strictEqual(first.json().result.isError, false, first.text);
        assert.strictEqual(again.json().result.structuredContent.run.id, first.json().result.structuredContent.run.id);
        assert.strictEqual(again.json().result.structuredContent.replayed, true);
        assert.strictEqual(await evals(), 1);
        await t.tick();
    });

    await check('recovery-rollover: a restart resumes the task in flight under its hold, charged once', async () => {
        reset();
        st.replayKeys = true;
        st.costUsd = 0.000003;
        const who = person();
        const { evalId, run } = await started(who, P3, { offers: [OFFER], max_usd: 1 });
        // The first worker gets AI's answer for task 0 and dies before it writes the receipt down.
        let reached;
        let release;
        const atAi = new Promise((r) => { reached = r; });
        const gate = new Promise((r) => { release = r; });
        const ai = { ...t.ctx.ai, generate: async (args) => { const out = await t.ctx.ai.generate(args); reached(); await gate; return out; } };
        const crashed = createBenchJobs({ s: t.ctx.s, bench: t.ctx.bench, ai, config: t.config, log: { warn() {}, info() {}, log() {} } });
        const stale = crashed.tickEval();
        await atAi;
        const row = await db.maybe('SELECT status, held_nano, results FROM bench_eval_runs WHERE id = $1', [run.id]);
        assert.strictEqual(row.status, 'running');
        assert.strictEqual(Number(row.held_nano), ceilingOf(P3[0]), 'the hold was written before the call');
        assert.strictEqual(row.results[0].state, 'started');
        const runsBefore = st.runCount;
        await t.tick();
        let r = await runOf(who, evalId, run.id);
        assert.strictEqual(r.status, 'running', 'the lease is still held');
        clock += 11 * 60_000;
        await t.tick();
        r = await runOf(who, evalId, run.id);
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(st.runCount - runsBefore, 2, 'task 0 was replayed by its key, not run again');
        assert.strictEqual(st.replays, 1);
        assert.strictEqual(r.spent_usd, 0.000009);
        // The worker that lost its lease wakes up: its writes are refused.
        release();
        assert.strictEqual(await stale, null);
        assert.strictEqual((await runOf(who, evalId, run.id)).spent_usd, 0.000009);
    });

    await check('recovery-rollover: a stopped worker leaves the run for the next one, done tasks kept', async () => {
        reset();
        const who = person();
        const { evalId, run } = await started(who, P3, { offers: [OFFER], max_usd: 1 });
        let jobs;
        const ai = { ...t.ctx.ai, generate: async (args) => { const out = await t.ctx.ai.generate(args); jobs.stop(); return out; } };
        jobs = createBenchJobs({ s: t.ctx.s, bench: t.ctx.bench, ai, config: t.config, log: { warn() {}, info() {}, log() {} } });
        const before = generated();
        assert.strictEqual(await jobs.tickEval(), null);
        let r = await runOf(who, evalId, run.id);
        assert.strictEqual(r.status, 'running');
        assert.strictEqual(r.results.length, 1);
        assert.strictEqual(r.held_usd, 0);
        await t.tick();
        r = await runOf(who, evalId, run.id);
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(generated() - before, 3);
        assert.strictEqual(r.spent_usd, 0.000003);
    });

    await check('recovery-rollover: switching the allowance off keeps an admitted cap; on caps a queued run', async () => {
        reset();
        st.costUsd = 0.004;
        const who = person();
        setFree(0.01);
        const capped = await started(who, P3.slice(0, 2), { offers: [OFFER], max_usd: 5 });
        assert.strictEqual(capped.run.max_usd, 0.01);
        setFree(0);
        await t.tick();
        const a = await runOf(who, capped.evalId, capped.run.id);
        assert.strictEqual(a.max_usd, 0.01);
        assert.deepStrictEqual(a.results.map((x) => x.skipped || x.state), ['done', 'spending_cap']);

        const other = person();
        const one = await started(other, P3.slice(0, 2), { offers: [OFFER] });
        clock += 1000; // the worker claims the older run first
        const two = await started(other, P3.slice(0, 2), { offers: [OFFER] });
        assert.strictEqual(one.run.max_usd, null);
        setFree(0.01);
        const before = generated();
        await t.tick();
        await t.tick();
        const b1 = await runOf(other, one.evalId, one.run.id);
        const b2 = await runOf(other, two.evalId, two.run.id);
        assert.strictEqual(b1.max_usd, 0.01);
        assert.strictEqual(b1.spent_usd, 0.004);
        assert.strictEqual(b2.max_usd, 0.006, 'what was left, exactly');
        assert.deepStrictEqual(b2.results.map((x) => x.skipped), ['spending_cap', 'spending_cap']);
        assert.strictEqual(generated() - before, 1);
        setFree(0);
    });

    await check('recovery-rollover: a run admitted before midnight counts against its own day', async () => {
        reset();
        st.costUsd = 0.004;
        setFree(0.01);
        clock = Date.parse('2026-12-22T23:59:59.000Z');
        const who = person();
        const { evalId, run } = await started(who, P3.slice(0, 1), { offers: [OFFER] });
        assert.strictEqual(run.charge_day, '2026-12-22');
        clock = Date.parse('2026-12-23T00:00:30.000Z');
        await t.tick();
        const r = await runOf(who, evalId, run.id);
        assert.strictEqual(r.charge_day, '2026-12-22');
        assert.strictEqual(r.spent_usd, 0.004);
        assert.strictEqual(await t.ctx.bench.evalAllowanceUsed(who.subject, '2026-12-22'), 4_000_000);
        const next = await started(who, P3.slice(0, 1), { offers: [OFFER] });
        assert.strictEqual(next.run.max_usd, 0.01, 'the new day starts whole');
        assert.strictEqual(next.run.charge_day, '2026-12-23');
        await t.tick();
        setFree(0);
        clock += DAY;
    });

    await check('recovery-rollover: the remainder is exact in nano-dollars', async () => {
        reset();
        st.costUsd = 0.1;
        setFree(0.3);
        const who = person();
        for (const cap of [0.3, 0.2]) {
            const { run } = await started(who, P3.slice(0, 1), { offers: [OFFER] });
            assert.strictEqual(run.max_usd, cap);
            await t.tick();
        }
        const third = await started(who, P3.slice(0, 1), { offers: [OFFER] });
        assert.strictEqual(third.run.max_usd, 0.1, '0.3 - 0.1 - 0.1 is 0.1, not 0.099999');
        await t.tick();
        const evalId = await newEval(who, P3.slice(0, 1));
        const over = await start(who, evalId, { offers: [OFFER] });
        assert.strictEqual(over.status, 429, over.text);
        assert.strictEqual(over.json().code, 'bench.eval_spend_limit');
        setFree(0);
    });

    await check('recovery-rollover: the owner\'s account export carries their eval runs and what they cost', async () => {
        reset();
        const who = person();
        const { run } = await started(who, P3.slice(0, 1), { offers: [OFFER], max_usd: 1 });
        await t.tick();
        const part = await t.ctx.accountData.exportPart(who.subject);
        const file = part.files.find((f) => f.name === 'bench_eval_runs.json');
        assert.ok(file, 'the eval runs are exported');
        assert.deepStrictEqual(file.content.map((x) => x.id), [run.id]);
        assert.strictEqual(file.content[0].max_usd, 1);
        assert.strictEqual(file.content[0].spent_usd, 0.000001);
        assert.ok(Array.isArray(file.content[0].results) && file.content[0].results[0].cost === 'known');
    });

    // ── follow-ups of the review of 0565b316 ───────────────
    const quiet = { warn() {}, info() {}, log() {} };

    await check('recovery-rollover: a running run without a cap, resumed after the allowance is switched on, is capped', async () => {
        reset();
        st.costUsd = 0.004;
        setFree(0);
        const who = person();
        const { evalId, run } = await started(who, P3, { offers: [OFFER] });
        assert.strictEqual(run.max_usd, null);
        let jobs;
        const ai = { ...t.ctx.ai, generate: async (args) => { const out = await t.ctx.ai.generate(args); jobs.stop(); return out; } };
        jobs = createBenchJobs({ s: t.ctx.s, bench: t.ctx.bench, ai, config: t.config, log: quiet });
        assert.strictEqual(await jobs.tickEval(), null, 'the worker stopped after the first task');
        setFree(0.004); // the operator turns the allowance on and restarts
        const before = generated();
        await t.tick();
        const r = await runOf(who, evalId, run.id);
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(generated() - before, 0, 'nothing is spent past the allowance');
        assert.strictEqual(r.max_usd, 0.004);
        assert.deepStrictEqual(r.results.map((x) => x.skipped || x.state), ['done', 'spending_cap', 'spending_cap']);
        assert.strictEqual(r.spent_usd, 0.004);
        setFree(0);
    });

    await check('recovery-rollover: a run told the allowance is gone, stopped part-way, stays without a call when resumed', async () => {
        reset();
        const free = usd(ceilingOf(P3[0]));
        st.costUsd = free; // the first run spends the whole allowance
        setFree(free);
        const who = person();
        const first = await started(who, P3.slice(0, 1), { offers: [OFFER] });
        await t.tick();
        assert.strictEqual((await runOf(who, first.evalId, first.run.id)).spent_usd, free);
        setFree(0);
        const { evalId, run } = await started(who, P3, { offers: [OFFER] });
        setFree(free);
        // What a worker leaves when it is stopped after the first task was skipped for the allowance being gone.
        await db.exec(`UPDATE bench_eval_runs SET status = 'running', lease_token = 'stopped', lease_until = NULL, results = $2::jsonb WHERE id = $1`,
            [run.id, JSON.stringify([{ task: P3[0], offer: OFFER, state: 'skipped', skipped: 'spending_cap' }])]);
        const before = generated();
        await t.tick();
        const r = await runOf(who, evalId, run.id);
        assert.strictEqual(generated() - before, 0, 'the resumed run spends nothing');
        assert.strictEqual(r.status, 'ready');
        assert.deepStrictEqual(r.results.map((x) => x.skipped || x.state), ['spending_cap', 'spending_cap', 'spending_cap']);
        setFree(0);
    });

    await check('recovery-rollover: a run the previous release left running is not taken over and run again', async () => {
        reset();
        const who = person();
        const evalId = await newEval(who, P3);
        const id = t.ctx.s.newId('ber');
        // The previous release claimed it (no lease token: it knew none) and may still be working on it, without
        // idempotency keys: a takeover would send every task again as a new, charged run.
        await db.exec(`INSERT INTO bench_eval_runs (id, eval_id, offers, status, created_at) VALUES ($1, $2, $3::jsonb, 'running', $4::timestamptz)`,
            [id, evalId, JSON.stringify([OFFER]), new Date(clock - 60_000).toISOString()]);
        const before = generated();
        await t.tick();
        assert.strictEqual(generated() - before, 0);
        assert.strictEqual(await db.value('SELECT status FROM bench_eval_runs WHERE id = $1', [id]), 'running');
        await db.exec("UPDATE bench_eval_runs SET status = 'failed' WHERE id = $1", [id]);
    });

    await check('typed-late-receipt: a run finished before the spending cap shows its spend as unknown, not $0', async () => {
        reset();
        const who = person();
        const evalId = await newEval(who, P3.slice(0, 1));
        const id = t.ctx.s.newId('ber');
        await db.exec(`INSERT INTO bench_eval_runs (id, eval_id, offers, status, results, created_at, finished_at) VALUES ($1, $2, $3::jsonb, 'ready', $4::jsonb, $5::timestamptz, $5::timestamptz)`,
            [id, evalId, JSON.stringify([OFFER]), JSON.stringify([{ task: P3[0], offer: OFFER, provider: 'acme', model: 'alpha-1', cost_usd: 0.0012 }]), new Date(clock - DAY).toISOString()]);
        const r = await runOf(who, evalId, id);
        assert.strictEqual(r.spent_usd, null, 'its spend was never recorded');
        assert.strictEqual(r.cost, 'unknown');
        const part = await t.ctx.accountData.exportPart(who.subject);
        const row = part.files.find((f) => f.name === 'bench_eval_runs.json').content.find((x) => x.id === id);
        assert.strictEqual(row.spent_usd, null);
        assert.strictEqual(row.cost, 'unknown');
    });

    await check('typed-late-receipt: runs whose receipt cannot be read do not starve a newer late receipt', async () => {
        reset();
        const who = person();
        const evalId = await newEval(who, P3.slice(0, 1));
        for (let i = 0; i < 6; i++) {
            // AI no longer knows these runs (404): reading their receipt fails every time.
            await db.exec(`INSERT INTO bench_eval_runs (id, eval_id, offers, status, results, unknown_tasks, charge_day, created_at, finished_at)
                VALUES ($1, $2, $3::jsonb, 'ready', $4::jsonb, 1, '2020-01-01', $5::timestamptz, $5::timestamptz)`,
            [t.ctx.s.newId('ber'), evalId, JSON.stringify([OFFER]), JSON.stringify([{ task: 'x', offer: OFFER, state: 'error', cost: 'unknown', cost_usd: null, cost_reason: 'no_answer', ai_run_id: `run_gone${i}` }]),
                new Date(Date.parse('2020-01-01T00:00:00Z') + i * 1000).toISOString()]);
        }
        st.shape = (run) => ({ ...run, status: 'running', output: null, usage: {} });
        st.pollStatus = 500;
        const late = await oneTask();
        st.pollStatus = null;
        st.shape = null;
        Object.assign(st.runs.get(late.run.results[0].ai_run_id), { status: 'succeeded', output: { text: '4' }, usage: { cost_usd: 0.0003 } });
        let settled = 0;
        for (let pass = 0; pass < 3; pass++) settled += await t.ctx.jobs.reconcileEvalRuns();
        assert.strictEqual(settled, 1);
        assert.strictEqual((await runOf(late.who, late.evalId, late.run.id)).spent_usd, 0.0003);
        await db.exec("UPDATE bench_eval_runs SET unknown_tasks = 0 WHERE eval_id = $1", [evalId]);
    });

    await check('recovery-rollover: a resent task that AI refuses is a cost not known, not a known 0', async () => {
        reset();
        st.costUsd = 0.000003;
        const who = person();
        const { evalId, run } = await started(who, P3, { offers: [OFFER], max_usd: 1 });
        // The first worker's task 0 reached AI, which ran and charged it; the worker dies before writing it down.
        let reached;
        let release;
        const atAi = new Promise((r) => { reached = r; });
        const gate = new Promise((r) => { release = r; });
        const ai = { ...t.ctx.ai, generate: async (args) => { const out = await t.ctx.ai.generate(args); reached(); await gate; return out; } };
        const crashed = createBenchJobs({ s: t.ctx.s, bench: t.ctx.bench, ai, config: t.config, log: quiet });
        const stale = crashed.tickEval();
        await atAi;
        // The resend under the same key is refused (here: AI sees a different request under it after an upgrade).
        st.refuse = (body) => (body.idempotency_key === `${run.id}_0` ? { status: 409, body: { code: 'idempotency.conflict', detail: 'this idempotency_key was used with a different input' } } : null);
        clock += 11 * 60_000;
        const before = generated();
        await t.tick();
        const r = await runOf(who, evalId, run.id);
        assert.strictEqual(generated() - before, 1, 'only the resend went out');
        assert.strictEqual(r.results[0].cost, 'unknown', 'the first send may have been charged');
        assert.strictEqual(r.spent_usd, null);
        assert.deepStrictEqual(r.results.slice(1).map((x) => x.skipped), ['cost_unknown', 'cost_unknown']);
        release();
        assert.strictEqual(await stale, null);
    });

    // ── a task in flight when the worker died, from a run that had no cap then ──
    // What a worker leaves when it dies after writing task 0 down as started and before its call reached AI: the run
    // had no cap, so the task has no ceiling and no hold.
    const diedInFlight = async (run) => {
        await db.exec(`UPDATE bench_eval_runs SET status = 'running', lease_token = 'dead', lease_until = $3::timestamptz, results = $2::jsonb WHERE id = $1`,
            [run.id, JSON.stringify([{ task: P3[0], offer: OFFER, state: 'started', key: `${run.id}_0`, ceiling_nano: null, ceiling_usd: null }]), new Date(clock - 1000).toISOString()]);
    };

    await check('recovery-rollover: a task in flight without a ceiling is not resent once the allowance is gone', async () => {
        reset();
        const free = usd(ceilingOf(P3[0]));
        st.costUsd = free; // the first run spends the whole allowance
        setFree(free);
        const who = person();
        const first = await started(who, P3.slice(0, 1), { offers: [OFFER] });
        await t.tick();
        assert.strictEqual((await runOf(who, first.evalId, first.run.id)).spent_usd, free);
        setFree(0);
        const { evalId, run } = await started(who, P3, { offers: [OFFER] });
        await diedInFlight(run);
        setFree(free); // the operator turns the allowance on and restarts
        const before = generated();
        await t.tick();
        const r = await runOf(who, evalId, run.id);
        assert.strictEqual(generated() - before, 0, 'a run told the allowance is gone makes no call');
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(r.results[0].cost, 'unknown', 'the first send may have reached AI');
        assert.strictEqual(r.results[0].cost_reason, 'not_resent');
        assert.strictEqual(r.spent_usd, null);
        assert.deepStrictEqual(r.results.map((x) => x.skipped || x.state), ['spending_cap', 'spending_cap', 'spending_cap']);
        setFree(0);
    });

    await check('recovery-rollover: a task in flight without a ceiling is not resent under a new cap it does not fit', async () => {
        reset();
        st.costUsd = 5; // what the task would cost if it reached AI now
        const who = person();
        const { evalId, run } = await started(who, P3, { offers: [OFFER] });
        assert.strictEqual(run.max_usd, null);
        await diedInFlight(run);
        const free = usd(ceilingOf(P3[0]) - 1);
        setFree(free);
        const before = generated();
        await t.tick();
        const r = await runOf(who, evalId, run.id);
        assert.strictEqual(generated() - before, 0, 'nothing is spent past the allowance');
        assert.strictEqual(r.max_usd, free);
        assert.strictEqual(r.results[0].cost, 'unknown');
        assert.strictEqual(r.results[0].cost_reason, 'not_resent');
        assert.deepStrictEqual(r.results.map((x) => x.skipped || x.state), ['spending_cap', 'cost_unknown', 'cost_unknown']);
        assert.strictEqual(r.spent_usd, null);
        setFree(0);
    });

    await check('recovery-rollover: a task in flight without a ceiling is resent, held to its ceiling, when it fits the new cap', async () => {
        reset();
        const who = person();
        const { evalId, run } = await started(who, P3, { offers: [OFFER] });
        await diedInFlight(run);
        setFree(1);
        const seen = [];
        const ai = { ...t.ctx.ai, generate: async (args) => { seen.push([args.idempotencyKey, Number(await db.value('SELECT held_nano FROM bench_eval_runs WHERE id = $1', [run.id]))]); return t.ctx.ai.generate(args); } };
        const jobs = createBenchJobs({ s: t.ctx.s, bench: t.ctx.bench, ai, config: t.config, log: quiet });
        await jobs.tickEval();
        const r = await runOf(who, evalId, run.id);
        assert.deepStrictEqual(seen[0], [`${run.id}_0`, ceilingOf(P3[0])], 'the resend carries its key and its ceiling is held first');
        assert.strictEqual(seen.length, 3);
        assert.strictEqual(r.max_usd, 1);
        assert.strictEqual(r.results[0].ceiling_nano, ceilingOf(P3[0]));
        assert.deepStrictEqual(r.results.map((x) => x.state), ['done', 'done', 'done']);
        assert.strictEqual(r.spent_usd, 0.000003);
        setFree(0);
    });

    await check('stop', async () => { await t.close(); });

    done();
})();
