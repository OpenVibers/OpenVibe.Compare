'use strict';
/**
 * Private eval runs with an explicit spending cap (plan item 280): a run's max_usd, the owner's free daily allowance
 * (BENCH_EVAL_FREE_USD_PER_DAY) and the worker that stops before a task that could pass the cap.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    // Each task costs $0.004 and the day's free allowance is $0.01.
    const t = await boot({ env: { BENCH_EVALS_PER_DAY: '10', BENCH_EVAL_FREE_USD_PER_DAY: '0.01' }, aiOptions: { costUsd: 0.004 } });
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const suite = [1, 2, 3, 4, 5].map((n) => ({ prompt: `What is ${n} + ${n}?` }));
    const generated = () => t.ai.requests.filter((r) => r.path === '/api/v1/generate').length;
    const newEval = async (who) => {
        const r = await t.get('/api/v1/evals', { as: who, json: { kind_id: 'vision.answer', name: 'Capped suite', test_suite: suite } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().eval.id;
    };
    const runOf = async (who, evalId, runId) => (await t.get(`/api/v1/evals/${evalId}/results`, { as: who })).json().runs.find((x) => x.id === runId);

    let evalId;
    let firstRun;

    await check('a cap that is not a positive number of dollars is refused', async () => {
        evalId = await newEval(alice);
        for (const max_usd of ['abc', 0, -1, 1001, '', true]) {
            const r = await t.get(`/api/v1/evals/${evalId}/run`, { as: alice, json: { max_usd } });
            assert.strictEqual(r.status, 422, `${JSON.stringify(max_usd)}: ${r.text}`);
            assert.strictEqual(r.json().code, 'bench.eval_cap_invalid');
        }
    });

    await check('a run carries its cap, held to what is left of the free allowance', async () => {
        const r = await t.get(`/api/v1/evals/${evalId}/run`, { as: alice, json: { max_usd: 5 } });
        assert.strictEqual(r.status, 202, r.text);
        firstRun = r.json().run;
        assert.strictEqual(firstRun.max_usd, 0.01);
        assert.strictEqual(firstRun.spent_usd, null);
    });

    await check('a queued run holds its whole cap: a second run is refused while it waits', async () => {
        const r = await t.get(`/api/v1/evals/${evalId}/run`, { as: alice, json: {} });
        assert.strictEqual(r.status, 429, r.text);
        assert.strictEqual(r.json().code, 'bench.eval_spend_limit');
    });

    await check('the worker stops before a task that could pass the cap and says why', async () => {
        const before = generated();
        await t.tick();
        const run = await runOf(alice, evalId, firstRun.id);
        assert.strictEqual(run.status, 'ready');
        // $0.004 + $0.004 = $0.008; a third task could reach $0.012, past the $0.01 cap.
        assert.strictEqual(generated() - before, 2);
        assert.strictEqual(run.spent_usd, 0.008);
        assert.deepStrictEqual(run.results.map((x) => x.skipped || 'ran'), ['ran', 'ran', 'spending_cap', 'spending_cap', 'spending_cap']);
        assert.ok(run.results.filter((x) => x.skipped).every((x) => x.payload === undefined && x.cost_usd === undefined));
    });

    await check('the next run gets only what is left, and the day ends when the allowance is gone', async () => {
        const r = await t.get(`/api/v1/evals/${evalId}/run`, { as: alice, json: { max_usd: 1 } });
        assert.strictEqual(r.status, 202, r.text);
        assert.strictEqual(r.json().run.max_usd, 0.002);
        const before = generated();
        await t.tick();
        assert.strictEqual(generated() - before, 1, 'a run starts one task at most before it knows what a task costs');
        const again = await t.get(`/api/v1/evals/${evalId}/run`, { as: alice, json: {} });
        assert.strictEqual(again.status, 429, again.text);
        assert.strictEqual(again.json().code, 'bench.eval_spend_limit');
    });

    await check('a task whose cost is not reported ends a capped run and its spend stays unknown', async () => {
        const bobEval = await newEval(bob);
        t.ai.state.costUsd = null;
        try {
            const r = await t.get(`/api/v1/evals/${bobEval}/run`, { as: bob, json: { max_usd: 0.01 } });
            assert.strictEqual(r.status, 202, r.text);
            const before = generated();
            await t.tick();
            assert.strictEqual(generated() - before, 1);
            const run = await runOf(bob, bobEval, r.json().run.id);
            assert.strictEqual(run.spent_usd, null);
            assert.strictEqual(run.results[0].cost_usd, null);
            assert.deepStrictEqual(run.results.slice(1).map((x) => x.skipped), ['cost_unknown', 'cost_unknown', 'cost_unknown', 'cost_unknown']);
        } finally { t.ai.state.costUsd = 0.004; }
        // Its unknown spend counts as its whole cap against the allowance.
        const again = await t.get(`/api/v1/evals/${bobEval}/run`, { as: bob, json: {} });
        assert.strictEqual(again.status, 429, again.text);
    });

    await check('stop', async () => { await t.close(); });

    done();
})();
