'use strict';

/**
 * The board policy (item 73): opt-outs respected and k>=20 on the bootstrap board, and result-view
 * columns suppressed when wholly empty. Pure checks (no boot): fake db for loadVotes, exported views.
 */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const board = require('../server/rating/board');
const results = require('../server/views/results');

(async () => {
    await check('loadVotes drops every vote touching an opted-out model', async () => {
        const row = (id, l, r) => ({
            id, at: '2026-01-01T00:00:00Z', kind_id: 'k', round_id: 'r1', outcome: 'left',
            subject: 'usr_x', question: null, answer: null,
            left_model: l, left_length: 1, left_markup: 0, left_payload: {},
            right_model: r, right_length: 1, right_markup: 0, right_payload: {},
        });
        const db = {
            many: async (sql) => (String(sql).includes('bench_model_optouts')
                ? [{ model: 'beta' }]
                : [row('v1', 'alpha', 'beta'), row('v2', 'alpha', 'gamma')]),
        };
        const votes = await board.loadVotes(db);
        assert.deepStrictEqual(votes.map((v) => v.id), ['v2']);
        assert.strictEqual(board.MIN_GAMES, 20);
    });

    await check('wholly empty cost/time columns are suppressed in result views', async () => {
        const noCost = String(results.promptLeaderboard([{ model: 'a', score: 1, band: '1', runs: 1, cost_per_solved: null }]));
        assert.ok(!noCost.includes('Cost / solved task'), 'prompt leaderboard hides an all-empty cost column');
        const withCost = String(results.promptLeaderboard([{ model: 'a', score: 1, band: '1', runs: 1, cost_per_solved: 0.5 }]));
        assert.ok(withCost.includes('Cost / solved task'), 'one cost value earns the column back');
        const page = String(results.modelPage({
            model: 'm',
            summary: { runs: 1, benchmarks: [{ benchmark_id: 'b1', title: 'B', kind: 'k', score: 1, worst: 1, best: 1, runs: 1, cost_usd: null, ms: null }] },
        }));
        assert.ok(!page.includes('>Cost / run<') && !page.includes('>Time<'), 'model page hides all-empty cost/time columns');
    });

    await check('registry modelSummary is empty for an opted-out model (review #258)', async () => {
        const { createRegistry } = require('../server/bench/registry');
        const calls = [];
        const db = {
            many: async (sql) => { calls.push(String(sql)); return String(sql).includes('bench_model_optouts') ? [{ model: 'beta' }] : []; },
            exec: async () => {},
        };
        const s = { db, now: () => Date.now(), iso: () => new Date().toISOString(), newId: (p) => `${p}_1`, tx: async (fn) => fn(s) };
        const registry = createRegistry(s, { log: { warn() {}, error() {} } });
        assert.deepStrictEqual(await registry.modelSummary('beta'), { model: 'beta', runs: 0, benchmarks: [] });
        assert.ok(!calls.some((sql) => sql.includes('FROM bench_runs')), 'no runs are read for an opted-out model');
        assert.deepStrictEqual(await registry.modelSummary('alpha'), { model: 'alpha', runs: 0, benchmarks: [] });
    });

    await check('ai-views suppress wholly empty cost/speed columns (review #258)', async () => {
        const views = require('../../ai-views');
        const entry = (cost) => ({ model: 'a', score: 1, runs: 1, max_score: 1, min_score: 1, cost_usd: cost, ms: cost, cost_per_solved: cost, last_run: '2026-01-01T00:00:00Z' });
        const run = (cost) => ({ model: 'a', score: 1, cost_usd: cost, ms: cost, created_at: '2026-01-01T00:00:00Z', provenance: 'verified' });
        const data = (cost) => ({
            benchmark: { data: { benchmark: { id: 'b1', title: 'B One' }, definition: { tasks: [] }, version: { version: 1 } } },
            rankings: { data: { rankings: { entries: [entry(cost)] } } },
            runs: { data: { runs: [run(cost)] } },
        });
        const bare = String(views.benchmarkPage(data(null)));
        assert.ok(!bare.includes('Cost/run') && !bare.includes('Speed/run') && !bare.includes('Cost per solved'), 'all-empty cost/speed columns are suppressed');
        const priced = String(views.benchmarkPage(data(0.5)));
        assert.ok(priced.includes('Cost/run'), 'a cost value earns the column back');
    });

    await check('only eligible games qualify a model for the k>=20 gate (review #258 (3))', async () => {
        const style = require('../server/rating/style');
        const games = [];
        for (let i = 0; i < 19; i++) games.push({ id: 'ab' + i, a: 'alpha', b: 'beta', outcome: 'a', fa: { length: 1, markup: 0 }, fb: { length: 1, markup: 0 } });
        for (let i = 0; i < 4; i++) games.push({ id: 'bb' + i, a: 'alpha', b: 'beta', outcome: 'both_bad', fa: { length: 1, markup: 0 }, fb: { length: 1, markup: 0 } });
        for (let i = 0; i < 21; i++) games.push({ id: 'ag' + i, a: 'alpha', b: 'gamma', outcome: 'a', fa: { length: 1, markup: 0 }, fb: { length: 1, markup: 0 } });
        const gated = style.fitRatings(games, { bootstrap: 0, minGames: 20 });
        assert.deepStrictEqual(gated.models.map((m) => m.model), ['alpha', 'gamma'], 'beta has 19 eligible games; its both_bad games do not qualify it');
    });

    await check('pareto treats unknown cost as worst, never as measured zero (review #258 (4))', async () => {
        const { pareto } = require('../server/rating/lib');
        const rows = pareto([{ subject: 'a', quality: 0.9, cost: null }, { subject: 'b', quality: 0.8, cost: 0.01 }], { x: 'quality', y: 'cost' });
        assert.strictEqual(rows.find((r) => r.subject === 'a').frontier, false, 'an unmeasured cost cannot sit on the frontier');
        assert.strictEqual(rows.find((r) => r.subject === 'b').frontier, true);
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
