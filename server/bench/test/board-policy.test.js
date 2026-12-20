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

    done();
})().catch((e) => { console.error(e); process.exit(1); });
