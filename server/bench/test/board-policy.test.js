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
    await check('the opt-out and unknown-cost migrations are numbered after main\'s ticket, receipt and spending-cap migrations, each number once (review #258 round 4)', () => {
        // The runner refuses two files with one number, and a migration numbered below one production already applied
        // (main's 0020_ticket_cost_precision to 0025_eval_spending_cap): this branch's two follow them in order.
        const fs = require('fs');
        const path = require('path');
        const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => f.endsWith('.sql')).sort();
        const numbers = files.map((f) => f.split('_')[0]);
        assert.strictEqual(new Set(numbers).size, numbers.length, 'every migration number is used once: ' + files.join(', '));
        const at = (name) => files.indexOf(name);
        for (const f of ['0020_ticket_cost_precision.sql', '0021_ticket_failed_attempts.sql', '0022_benchmark_version_launched.sql', '0023_run_caps.sql', '0024_entry_receipts.sql', '0025_eval_spending_cap.sql']) assert.ok(at(f) >= 0, `main's ${f} is present`);
        assert.ok(at('0026_model_optouts.sql') > at('0025_eval_spending_cap.sql'), 'the opt-outs table follows main\'s 0025');
        assert.ok(at('0027_entry_unknown_cost.sql') > at('0026_model_optouts.sql'), 'unknown cost follows the opt-outs');
    });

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

    // ── Review #258 round 3 ──────────────────────────────
    const flat = { length: 1, markup: 0 };
    const thinAbove = () => {
        // alpha and beta play twenty games each; gamma beats alpha in all of its 19 and would sit on top.
        const games = [];
        for (let i = 0; i < 20; i++) games.push({ id: 'ab' + i, a: 'alpha', b: 'beta', outcome: i % 2 ? 'a' : 'b', fa: flat, fb: flat });
        for (let i = 0; i < 19; i++) games.push({ id: 'ga' + i, a: 'gamma', b: 'alpha', outcome: 'a', fa: flat, fb: flat });
        return games;
    };

    await check('a 19-game model takes no rank from the eligible models on the stored board fit (review #258 (3))', async () => {
        const { bradleyTerry } = require('../server/rating/lib');
        const fit = bradleyTerry(thinAbove(), { bootstrap: 40, seed: 1, minGames: 20 });
        const by = new Map(fit.map((r) => [r.subject, r]));
        assert.strictEqual(fit[0].subject, 'gamma', 'the thin model is rated on top');
        assert.strictEqual(by.get('gamma').rank, null, 'it carries no rank below twenty games');
        assert.strictEqual(by.get('gamma').rank_lo, null);
        assert.deepStrictEqual([by.get('alpha').rank, by.get('beta').rank].sort(), [1, 2], 'the eligible models hold places 1 and 2');
        for (const m of ['alpha', 'beta']) assert.ok(by.get(m).rank_hi <= 2 && by.get(m).rank_lo >= 1, `${m} rank interval is among the eligible`);
        const open = bradleyTerry(thinAbove(), { bootstrap: 0, seed: 1 });
        assert.strictEqual(open.find((r) => r.subject === 'gamma').rank, 1, 'without a floor every subject is ranked as before');
    });

    await check('a thin model takes no rank from eligible ones on the bootstrap board (review #258 (3))', async () => {
        const style = require('../server/rating/style');
        const fit = style.fitRatings(thinAbove(), { bootstrap: 30, minGames: 20 });
        assert.deepStrictEqual(fit.models.map((m) => m.model).sort(), ['alpha', 'beta']);
        for (const m of fit.models) {
            for (const side of ['raw', 'controlled']) {
                assert.ok(m[side].rank >= 1 && m[side].rank <= 2, `${m.model} ${side} rank ${m[side].rank}`);
                assert.ok(m[side].rank_hi <= 2, `${m.model} ${side} rank_hi ${m[side].rank_hi}`);
            }
        }
    });

    await check('self-games and zero-weight votes do not qualify a model for the bootstrap gate (review #258 (3))', async () => {
        const style = require('../server/rating/style');
        const games = [];
        for (let i = 0; i < 19; i++) games.push({ id: 'ab' + i, a: 'alpha', b: 'beta', outcome: i % 2 ? 'a' : 'b', fa: flat, fb: flat });
        for (let i = 0; i < 3; i++) games.push({ id: 'bb' + i, a: 'beta', b: 'beta', outcome: 'a', fa: flat, fb: flat });
        for (let i = 0; i < 3; i++) games.push({ id: 'bz' + i, a: 'beta', b: 'gamma', outcome: 'a', fa: flat, fb: flat, weight: 0 });
        for (let i = 0; i < 21; i++) games.push({ id: 'ag' + i, a: 'alpha', b: 'gamma', outcome: i % 3 ? 'a' : 'b', fa: flat, fb: flat });
        const fit = style.fitRatings(games, { bootstrap: 0, minGames: 20 });
        assert.ok(!fit.models.some((m) => m.model === 'beta'), 'beta has 19 eligible games: self-games and weightless votes do not count');
        assert.ok(fit.models.some((m) => m.model === 'alpha'));
    });

    await check('Factors lists a model, harness or agent only with twenty eligible games (review #258 (3))', async () => {
        const { fitFactors } = require('../server/rating/factors');
        const games = [];
        for (let i = 0; i < 20; i++) games.push({ a: 'model:alpha', b: 'model:beta', outcome: i % 2 ? 'a' : 'b' });
        for (let i = 0; i < 19; i++) games.push({ a: 'agent:codex+gamma#abcdef12', b: 'model:alpha', outcome: 'a' });
        for (let i = 0; i < 5; i++) games.push({ a: 'model:beta', b: 'model:beta', outcome: 'a' });
        const fit = fitFactors(games, { bootstrap: 0, minGames: 20 });
        assert.strictEqual(fit.min_games, 20);
        assert.deepStrictEqual(fit.models.map((m) => m.model).sort(), ['alpha', 'beta'], 'gamma (19 games) is not listed');
        assert.strictEqual(fit.models.find((m) => m.model === 'beta').games, 20, 'self-games are not eligible games');
        assert.deepStrictEqual(fit.agents, [], 'a 19-game agent is not listed');
        assert.deepStrictEqual(fit.harnesses, [], 'a 19-game harness is not listed');
        const open = fitFactors(games, { bootstrap: 0 });
        assert.strictEqual(open.min_games, 0);
        assert.strictEqual(open.agents.length, 1, 'without a floor the agent is listed, with its games');
        assert.strictEqual(open.agents[0].games, 19);
    });

    await check('an opt-out matches canonical model and agent entrants, never a harness (review #258 (1))', async () => {
        const { entrantOptedOut } = require('../server/rating/match-games');
        const out = new Set(['beta-2']);
        assert.strictEqual(entrantOptedOut('beta-2', out), true);
        assert.strictEqual(entrantOptedOut('model:beta-2', out), true);
        assert.strictEqual(entrantOptedOut('agent:codex+beta-2#abcdef12', out), true);
        assert.strictEqual(entrantOptedOut('model:beta-20', out), false);
        assert.strictEqual(entrantOptedOut('harness:codex@1.0', out), false);
        assert.strictEqual(entrantOptedOut('model:alpha-1', out), false);
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
