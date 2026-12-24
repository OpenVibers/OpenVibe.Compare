'use strict';

/**
 * A run's tasks read back in the order they were published.
 *
 * The store reads a run's tasks ORDER BY created_at, id. Tasks saved in the same millisecond share created_at, so
 * the order rested on each id's random ULID tail and a run published as [alpha, beta] could read back as
 * [beta, alpha] (the tickets test's failed-attempt marks came back reversed on CI). The clock here stands still, so
 * every task shares one created_at and only the ids decide: twelve tasks in a random order would come back in the
 * published order about once in 479 million runs.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const tickets = require('../server/bench/tickets');

const NAMES = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu'];

/** One ticket in the committed shape, with a one-line check patch. */
function ticketDoc(id) {
    return {
        id,
        goal: 'The example test passes.',
        check: { kind: 'command', value: `node test/${id}.test.js` },
        budget: { tokens: 20000, turns: 10, active_minutes: 3 },
        no_progress_limit: 3,
        fixture: { repo: 'https://github.com/OpenVibers/OpenVibe.Bench', ref: '0'.repeat(40), check_patch: 'diff --git a/test/x b/test/x\n', check_timeout_ms: 60000 },
        source: { repository: 'OpenVibers/OpenVibe.Bench', pull_request: 1, merge_commit: '0'.repeat(40) },
    };
}

(async () => {
    const still = Date.parse('2026-12-22T12:00:00.000Z');
    const t = await boot({ now: () => still });
    const writer = t.network.serviceToken({ sub: 'svc:codes', audience: 'openvibe.bench', cap: ['bench.benchmark.write', 'bench.run.publish'] });

    await check('a run published in one millisecond reads back with its tasks and marks in the published order', async () => {
        const suite = { format: tickets.FORMAT, suite: 'order-suite', title: 'Order suite', kind: 'codes.ticket', models: ['deepseek-flash'], trials: 3, tickets: NAMES.map(ticketDoc) };
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: tickets.benchmarkDefinition(suite) });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        // Published in an order that is neither the definition's nor alphabetical, with alternating marks.
        const order = [...NAMES].reverse();
        const marks = order.map((_, i) => i % 2 === 1);
        const made = await t.get('/api/v1/runs', {
            bearer: writer,
            json: {
                benchmark: `${id}@${frozen.json().version.version}`, model: 'deepseek-flash', provider: 'deepseek',
                route: { requested: 'deepseek-flash', effort: 'high' }, harness: { name: 'openvibe-codes', version: '0.4.0' },
                settings: { effort: 'high' }, executor: { kind: 'codes', id: 'test' }, session: 'order-test',
                tasks: order.map((task_id, i) => ({ task_id, score: marks[i] ? 0 : 100, cost_usd: 0.001, ms: 100, tokens: 10, artifacts: [], failed: marks[i] })),
                score: 50, cost_usd: null, ms: null, tokens: null,
            },
        });
        assert.strictEqual(made.status, 201, made.text);
        assert.deepStrictEqual(made.json().run.tasks.map((x) => x.task_id), order, 'the publish answer keeps the order');
        const one = await t.get(`/api/v1/runs/${made.json().run.id}`, { bearer: writer });
        assert.strictEqual(one.status, 200, one.text);
        assert.deepStrictEqual(one.json().run.tasks.map((x) => x.task_id), order, 'the read-back keeps the published order');
        assert.deepStrictEqual(one.json().run.tasks.map((x) => x.failed), marks, 'each mark stays with its task');
    });

    await check('stop', async () => { await t.close(); });

    done();
})();
