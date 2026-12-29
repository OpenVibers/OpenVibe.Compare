'use strict';

const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot({ env: { BENCH_ROUNDS_PER_DAY: '100', BENCH_ROUNDS_DAILY: '1000' } });
    const alice = t.network.addUser('alice');
    const entrySvc = t.network.serviceToken({ sub: 'svc:room', audience: 'openvibe.bench', cap: ['bench.entry.create'] });
    const judgeSvc = t.network.serviceToken({ sub: 'svc:judge', audience: 'openvibe.bench', cap: ['bench.judgement.cast'] });

    let roundId;
    let leftId;
    let rightId;

    await check('elo, pareto and cost boards render for a seeded kind', async () => {
        const task = await t.get('/api/v1/kinds/design.page/tasks', { as: alice, json: { prompt: 'A page for a robot.', public: true } });
        const rr = await t.get(`/api/v1/tasks/${task.json().task.id}/rounds`, { as: alice, json: {} });
        roundId = rr.json().round.id;
        const e1 = await t.get(`/api/v1/rounds/${roundId}/entries`, { bearer: entrySvc, json: { provider: 'acme', model: 'alpha-1', payload: { html: '<h1>One</h1>' } } });
        const e2 = await t.get(`/api/v1/rounds/${roundId}/entries`, { bearer: entrySvc, json: { provider: 'beta', model: 'beta-2', payload: { html: '<h1>Two</h1>' } } });
        assert.strictEqual(e1.status, 201, e1.text);
        assert.strictEqual(e2.status, 201, e2.text);
        leftId = e1.json().entry.id;
        rightId = e2.json().entry.id;
        for (const type of ['elo', 'pareto', 'cost']) {
            const r = await t.get(`/api/v1/boards/design.page?type=${type}`);
            assert.strictEqual(r.status, 200, `${type}: ${r.text}`);
            assert.strictEqual(r.json().board.type, type);
            assert.ok(Array.isArray(r.json().board.rows));
        }
    });

    await check('a board marks models with under 10 games as provisional', async () => {
        let board = await t.get('/api/v1/boards/design.page?type=elo');
        const subjects = board.json().board.rows;
        assert.ok(subjects.length >= 2, 'expected at least two subjects');
        for (const row of subjects) assert.strictEqual(row.provisional, true, `${row.subject} should be provisional with ${row.games} games`);
        await t.get(`/api/v1/rounds/${roundId}/judgements`, { bearer: judgeSvc, json: { judge: 'game_outcome', pair: { left: leftId, right: rightId }, outcome: 'left' } });
        board = await t.get('/api/v1/boards/design.page?type=elo');
        const after = board.json().board.rows;
        assert.ok(after.some((row) => row.games === 1 && row.provisional === true), 'one game is still provisional');
    });

    await check('every elo board carries 95% rank intervals from the bootstrap', async () => {
        const board = (await t.get('/api/v1/boards/design.page?type=elo')).json().board;
        assert.ok(board.rows.length >= 2);
        for (const row of board.rows) {
            if (row.games >= 20) {
                assert.ok(Number.isInteger(row.rank) && row.rank >= 1 && row.rank <= board.rows.length, `${row.subject} rank`);
                assert.ok(Number.isInteger(row.rank_lo) && row.rank_lo >= 1, `${row.subject} rank_lo`);
                assert.ok(Number.isInteger(row.rank_hi) && row.rank_hi <= board.rows.length, `${row.subject} rank_hi`);
                assert.ok(row.rank_lo <= row.rank_hi, `${row.subject} interval is ordered`);
            } else {
                assert.strictEqual(row.rank, null, `${row.subject} carries no fitted rank below twenty eligible games`);
                assert.strictEqual(row.rank_lo, null, `${row.subject} rank_lo`);
                assert.strictEqual(row.rank_hi, null, `${row.subject} rank_hi`);
            }
            assert.ok(row.ci_lower != null && row.ci_upper != null, `${row.subject} rating interval`);
        }
        const exported = (await t.get('/api/v1/datasets/design.page.jsonl')).text.trim().split('\n').map(JSON.parse);
        for (const row of board.rows) {
            const saved = exported.find((entry) => entry.type === 'rating' && entry.category === 'all' && entry.subject === row.subject);
            for (const field of ['elo', 'games', 'ci_lower', 'ci_upper', 'rank', 'rank_lo', 'rank_hi']) {
                assert.strictEqual(saved[field], row[field], `dataset ${row.subject} ${field} matches the board`);
            }
        }
        assert.ok(board.index.rows.every((row) => row.index === null), 'a rating alone is never an Index');
        assert.strictEqual(board.holdout.available, false, 'this kind has no held-out tasks');
        assert.deepStrictEqual(board.holdout.rows, []);
    });

    // A category board: a task class with at least 30 games earns one; 29 does not.
    async function roundForCategory(category) {
        const task = await t.get('/api/v1/kinds/design.page/tasks', { as: alice, json: { prompt: 'A ' + category + ' page.', public: true, task_class: category } });
        const rr = await t.get(`/api/v1/tasks/${task.json().task.id}/rounds`, { as: alice, json: {} });
        const id = rr.json().round.id;
        const a = await t.get(`/api/v1/rounds/${id}/entries`, { bearer: entrySvc, json: { provider: 'acme', model: 'alpha-1', payload: { html: '<h1>a</h1>' } } });
        const b = await t.get(`/api/v1/rounds/${id}/entries`, { bearer: entrySvc, json: { provider: 'beta', model: 'beta-2', payload: { html: '<h1>b</h1>' } } });
        return { roundId: id, left: a.json().entry.id, right: b.json().entry.id };
    }

    async function seedGames(round, count, offset = 0) {
        for (let i = offset; i < offset + count; i++) {
            await t.ctx.s.db.exec(
                `INSERT INTO bench_judgements (id, round_id, kind_id, judge, method, pair, outcome, subject, voter_kind)
                 VALUES ($1, $2, 'design.page', 'human_pairwise', 'human_pairwise', $3::jsonb, $4, $5, 'person')`,
                [t.store.newId('bju'), round.roundId, JSON.stringify({ left: round.left, right: round.right }), i % 2 ? 'left' : 'right', 'usr_seed_' + i],
            );
        }
    }

    await check('shared ratings withhold nineteen games and agree with the fitted board at twenty', async () => {
        const before = await t.get('/api/v1/ratings/design.page');
        assert.strictEqual(before.status, 200, before.text);
        assert.deepStrictEqual(before.json().board.rows, []);
        assert.strictEqual(before.json().board.minimum_samples, 20);
        assert.strictEqual(before.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(before.headers.get('cache-control'), 'public, max-age=60');
        const round = await roundForCategory('ratings-floor');
        await seedGames(round, 19);
        assert.deepStrictEqual((await t.get('/api/v1/ratings/design.page?category=ratings-floor')).json().board.rows, []);
        await seedGames(round, 1, 19);
        const result = await t.get('/api/v1/ratings/design.page?category=ratings-floor');
        const rows = result.json().board.rows;
        assert.strictEqual(rows.length, 2);
        assert.ok(rows.every((row) => row.games === 20));
        const board = (await t.get('/api/v1/boards/design.page?category=ratings-floor')).json().board;
        for (const row of rows) {
            const fitted = board.rows.find((x) => x.subject === row.subject);
            for (const field of ['elo', 'games', 'ci_lower', 'ci_upper', 'rank', 'rank_lo', 'rank_hi']) assert.strictEqual(row[field], fitted[field], field);
        }
        assert.ok(!result.text.includes('usr_') && !result.text.includes('prompt') && !result.text.includes('html'));
        const all = (await t.get('/api/v1/ratings/design.page')).json().board.rows;
        const model = (await t.get('/api/v1/models/alpha-1')).json();
        assert.deepStrictEqual(model.ratings.find((row) => row.kind_id === 'design.page'), all.find((row) => row.subject === 'alpha-1'));
        assert.strictEqual(model.ratings_minimum_samples, 20);
        assert.strictEqual((await t.get('/api/v1/ratings/chat.willing')).status, 404);
        assert.strictEqual((await t.get('/api/v1/ratings/design.page?category=a&category=b')).status, 400);
        assert.strictEqual((await t.get('/api/v1/ratings/design.page?category=a%20b')).status, 422);
        const options = await t.get('/api/v1/ratings/design.page', { method: 'OPTIONS', headers: { Origin: 'https://example.test', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'traceparent,x-openvibe-request-id,content-type' } });
        assert.strictEqual(options.status, 204);
        const allowed = options.headers.get('access-control-allow-headers').toLowerCase().split(/,\s*/);
        for (const header of ['traceparent', 'x-openvibe-request-id', 'content-type']) assert(allowed.includes(header), header);
        const doc = (await t.get('/openapi.json')).json();
        assert.ok(doc.paths['/api/v1/ratings/{kindId}'].get);
    });

    await check('a category board appears at 30 games and not at 29', async () => {
        const arcade = await roundForCategory('arcade');
        const writing = await roundForCategory('writing');
        await seedGames(writing, 29);
        const selfOnly = await roundForCategory('self-only');
        await seedGames(selfOnly, 30);
        await t.ctx.s.db.exec('UPDATE bench_entries SET model = $1 WHERE id = $2', ['alpha-1', selfOnly.right]);
        let board = (await t.get('/api/v1/boards/design.page?type=elo')).json().board;
        assert.strictEqual(board.categories.length, 0, '29 games is below the floor: ' + JSON.stringify(board.categories));
        await seedGames(arcade, 30);
        board = (await t.get('/api/v1/boards/design.page?type=elo')).json().board;
        const category = board.categories.find((c) => c.category === 'arcade');
        assert.ok(category, 'the 30-game category has a board');
        assert.strictEqual(category.games, 30);
        assert.ok(category.rows.every((row) => row.games > 0), 'only models that played are listed');
        assert.ok(category.rows.every((row) => Number.isInteger(row.rank_lo) && row.rank_lo <= row.rank_hi), 'the category board has rank intervals');
        assert.strictEqual(board.categories.find((c) => c.category === 'writing'), undefined, '29 games is still out');
        // The filtered board answers for one category alone.
        const one = (await t.get('/api/v1/boards/design.page?category=arcade')).json().board;
        assert.strictEqual(one.category, 'arcade');
        assert.strictEqual(one.rows.reduce((n, row) => n + row.games, 0), 60, '30 games are 60 model-games');
    });

    await check('the OpenVibe Index needs two components and publishes its weights', async () => {
        const definition = {
            title: 'Design pages', description: 'The B3 index fixture.', kind: 'design.page', tags: [], visibility: 'public',
            tasks: [
                { id: 't1', prompt: 'A public page.', files: [], expected: null, holdout: false },
                { id: 't2', prompt: 'A held-out page.', files: [], expected: null, holdout: true },
            ],
            judges: [{ type: 'human_pairwise', version: '1.0', config: {} }],
            scoring: { method: 'mean', scale: { min: 0, max: 100 } },
            limits: { ms: 10000, tokens: 10000, usd: 1 },
            matrix: { models: ['alpha-1'], harnesses: ['fixture'] },
        };
        const writer = t.network.serviceToken({ sub: 'svc:fixture', audience: 'openvibe.bench', cap: ['bench.benchmark.write', 'bench.run.publish'] });
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: definition });
        assert.strictEqual(created.status, 201, created.text);
        const benchmarkId = created.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${benchmarkId}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        const run = await t.get('/api/v1/runs', {
            bearer: writer,
            json: {
                benchmark: `${benchmarkId}@1`, model: 'alpha-1', route: { provider: 'acme' }, provider: 'acme',
                harness: { name: 'fixture', version: '1' }, settings: {}, executor: { kind: 'codes', id: 'fixture' },
                tasks: [
                    { task_id: 't1', score: 90, cost_usd: 0.01, ms: 100, tokens: 10, artifacts: [] },
                    { task_id: 't2', score: 60, cost_usd: 0.01, ms: 100, tokens: 10, artifacts: [] },
                ],
                score: 75, cost_usd: 0.02, ms: 200, tokens: 20,
            },
        });
        assert.strictEqual(run.status, 201, run.text);

        const board = (await t.get('/api/v1/boards/design.page?type=elo')).json().board;
        assert.deepStrictEqual(board.index.weights, { rating: 0.5, benchmarks: 0.5 });
        assert.strictEqual(board.index.benchmark_count, 1);
        assert.strictEqual(board.index.benchmarks[0].weight, 0.5);
        const alpha = board.index.rows.find((row) => row.subject === 'alpha-1');
        const beta = board.index.rows.find((row) => row.subject === 'beta-2');
        assert.ok(alpha, 'the rated model is in the index');
        assert.strictEqual(alpha.n_components, 2, 'rating + one benchmark: ' + JSON.stringify(alpha.components));
        assert.ok(typeof alpha.index === 'number' && alpha.index >= 0 && alpha.index <= 100, 'the index is 0-100');
        assert.ok(alpha.components.some((c) => c.kind === 'rating') && alpha.components.some((c) => c.kind === 'benchmark'), 'both kinds of component are named');
        assert.strictEqual(beta.index, null, 'a single component is never an index');
        assert.strictEqual(beta.n_components, 1);

        assert.strictEqual(board.holdout.available, true);
        const gap = board.holdout.rows.find((row) => row.subject === 'alpha-1');
        assert.deepStrictEqual(gap, { subject: 'alpha-1', public_n: 1, public_score: 90, holdout_n: 1, holdout_score: 60, gap: 30 });

        const dataset = (await t.get('/api/v1/datasets/design.page.jsonl')).text.trim().split('\n').map((line) => JSON.parse(line));
        assert.ok(dataset.some((line) => line.type === 'index' && line.weights.rating === 0.5), 'the dataset carries the index');
        assert.ok(dataset.some((line) => line.type === 'holdout' && line.rows.some((row) => row.gap === 30)), 'the dataset carries the holdout gap');
        assert.ok(dataset.some((line) => line.type === 'category' && line.category === 'arcade'), 'the dataset carries the category board');
        assert.ok(dataset.some((line) => line.type === 'rating' && line.rank_lo !== null), 'the dataset carries the rank interval');
    });


    await check('a model page aggregates across kinds', async () => {
        const task = await t.get('/api/v1/kinds/games.match/tasks', { as: alice, json: { prompt: 'A match.', public: true } });
        const rr = await t.get(`/api/v1/tasks/${task.json().task.id}/rounds`, { as: alice, json: {} });
        const rid = rr.json().round.id;
        await t.get(`/api/v1/rounds/${rid}/entries`, { bearer: entrySvc, json: { provider: 'acme', model: 'alpha-1', payload: { result: { winner: 'left' } } } });
        await t.get(`/api/v1/rounds/${rid}/entries`, { bearer: entrySvc, json: { provider: 'beta', model: 'beta-2', payload: { result: { winner: 'right' } } } });
        const r = await t.get('/api/v1/models/alpha-1');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().model, 'alpha-1');
        assert.ok(Array.isArray(r.json().entries));
        assert.ok(r.json().entries.some((e) => e.kind_id === 'design.page'));
        assert.ok(r.json().entries.some((e) => e.kind_id === 'games.match'));
        assert.ok(Array.isArray(r.json().ratings));
    });

    await check('the open dataset has no voter id or person id', async () => {
        const r = await t.get('/api/v1/datasets/design.page.jsonl');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.text.includes('usr_'), false, 'dataset contains a person id');
        for (const line of r.text.trim().split('\n').map((l) => JSON.parse(l))) {
            assert.strictEqual(line.created_by, undefined, 'task or round leaked a person id');
            if (line.type === 'judgement') assert.strictEqual(line.subject, undefined, 'judgement leaked a voter id');
        }
    });

    await check('a model opted out of the boards disappears from elo and cost boards (item 73)', async () => {
        const optSvc = t.network.serviceToken({ sub: 'svc:optout', audience: 'openvibe.bench', cap: ['bench.model.optout'] });
        for (const [id, other] of [['mtch_a', 'beta-2'], ['mtch_b', 'gamma-9']]) {
            await t.store.db.exec(
                `INSERT INTO bench_matches (id, source, task_kind, category, prompt_hash, recorded_by, body, at, created_at, updated_at)
                 VALUES ($1, 'test', 'chat', NULL, 'h', 'tester', $2::jsonb, now(), now(), now())`,
                [id, JSON.stringify({ slots: [{ slot: 'a', entrant: 'alpha-1', receipts: { length_chars: 10 } }, { slot: 'b', entrant: other, receipts: { length_chars: 10 } }], judgements: [{ winner: 'a' }] })]);
        }
        const factorsBefore = await t.get('/api/v1/factors?task_kind=chat');
        assert.strictEqual(factorsBefore.json().games, 2, 'both seeded matches count before the opt-out');
        const badBody = await t.get('/api/v1/models/beta-2/opt-out', { bearer: t.network.serviceToken({ sub: 'svc:optout', audience: 'openvibe.bench', cap: ['bench.model.optout'] }), json: {} });
        assert.strictEqual(badBody.status, 400, badBody.text);
        // FOLLOWUP (Contracts#552 r3): extra keys are rejected too — Bench matches the closed
        // bench.model-optout-request@1 schema (additionalProperties: false).
        const extraKeys = await t.get('/api/v1/models/beta-2/opt-out', { bearer: t.network.serviceToken({ sub: 'svc:optout', audience: 'openvibe.bench', cap: ['bench.model.optout'] }), json: { opt_out: true, ranking: 1 } });
        assert.strictEqual(extraKeys.status, 400, extraKeys.text);
        const denied = await t.get('/api/v1/models/beta-2/opt-out', { as: alice, json: { opt_out: true } });
        assert.strictEqual(denied.status, 403, denied.text);
        const on = await t.get('/api/v1/models/beta-2/opt-out', { bearer: optSvc, json: { opt_out: true } });
        assert.strictEqual(on.status, 200, on.text);
        assert.deepStrictEqual(on.json(), { model: 'beta-2', opt_out: true });
        const elo = await t.get('/api/v1/boards/design.page?type=elo');
        assert.ok(!elo.json().board.rows.some((r) => r.subject === 'beta-2'), 'the elo board respects the opt-out');
        const cost = await t.get('/api/v1/boards/design.page?type=cost');
        assert.ok(!cost.json().board.rows.some((r) => r.subject === 'beta-2'), 'the cost board respects the opt-out');
        const summary = await t.get('/api/v1/models/beta-2');
        assert.deepStrictEqual(summary.json().ratings, [], 'no ratings are listed for an opted-out model');
        const votes = await require('../server/rating/board').loadVotes(t.ctx.s.db);
        assert.ok(!votes.some((v) => v.a.model === 'beta-2' || v.b.model === 'beta-2'), 'bootstrap votes touching the model are dropped');
        const factorsAfter = await t.get('/api/v1/factors?task_kind=chat');
        assert.strictEqual(factorsAfter.json().games, 1, 'the opted-out match game is dropped and the factor cache busts');
        const off = await t.get('/api/v1/models/beta-2/opt-out', { bearer: optSvc, json: { opt_out: false } });
        assert.strictEqual(off.status, 200, off.text);
        const back = await t.get('/api/v1/boards/design.page?type=elo');
        const backRow = back.json().board.rows.find((r) => r.subject === 'beta-2');
        assert.ok(backRow, 'opting back in restores the board rows');
        assert.ok(back.json().board.rows.every((row) => row.rank === null || row.games >= 20), 'no fitted rank without twenty eligible games (review #258 (3))');
        const costBack = await t.get('/api/v1/boards/design.page?type=cost');
        const costRow = costBack.json().board.rows.find((r) => r.subject === 'beta-2');
        if (costRow) {
            const dbSum = await t.store.db.value("SELECT SUM(cost_usd)::numeric AS n FROM bench_entries WHERE model = 'beta-2'");
            assert.strictEqual(costRow.total_cost_usd, dbSum == null ? null : Number(dbSum), 'unknown cost stays null and measured $0 stays $0 (review #258 (4))');
        }
    });

    // ── Review #258 round 3 ──────────────────────────────
    const optSvc3 = t.network.serviceToken({ sub: 'svc:optout', audience: 'openvibe.bench', cap: ['bench.model.optout'] });
    const optOut = async (model, on) => {
        const r = await t.get(`/api/v1/models/${encodeURIComponent(model)}/opt-out`, { bearer: optSvc3, json: { opt_out: on } });
        assert.strictEqual(r.status, 200, r.text);
    };

    await check('Factors drops canonical model and agent entrants of an opted-out model, and only their games (review #258 (1))', async () => {
        const slot = (letter, entrant) => ({ slot: letter, entrant, receipts: { length_chars: 10 } });
        const matches = [
            ['mtch_c1', [slot('a', 'model:alpha-1'), slot('b', 'model:beta-2')], [{ winner: 'a' }]],
            ['mtch_c2', [slot('a', 'agent:codex+beta-2#abcdef12'), slot('b', 'model:alpha-1')], [{ winner: 'a' }]],
            // Three sides scored: three games, and only alpha-1 v gamma-9 is unrelated to beta-2.
            ['mtch_c3', [slot('a', 'model:alpha-1'), slot('b', 'model:gamma-9'), slot('c', 'model:beta-2')], [{ scores: { a: 3, b: 2, c: 1 } }]],
        ];
        for (const [id, slots, judgements] of matches) {
            await t.store.db.exec(
                `INSERT INTO bench_matches (id, source, task_kind, category, prompt_hash, recorded_by, body, at, created_at, updated_at)
                 VALUES ($1, 'test', 'code', NULL, 'h', 'tester', $2::jsonb, now(), now(), now())`,
                [id, JSON.stringify({ slots, judgements })]);
        }
        const before = (await t.get('/api/v1/factors?task_kind=code')).json();
        assert.strictEqual(before.games, 5, 'five games before the opt-out');
        assert.strictEqual(before.min_games, 20, 'the factor board carries the k>=20 floor');
        assert.deepStrictEqual(before.models, [], 'no model has twenty eligible games yet, so none is listed');
        await optOut('beta-2', true);
        try {
            const after = (await t.get('/api/v1/factors?task_kind=code')).json();
            assert.strictEqual(after.games, 1, 'model:beta-2 and agent:codex+beta-2 leave; alpha-1 v gamma-9 stays');
            assert.strictEqual(after.matches, 1, 'only the three-sided match still has two sides');
        } finally { await optOut('beta-2', false); }
    });

    await check('a 19-game model above the field displaces no eligible rank on the board or the export (review #258 (3))', async () => {
        const task = await t.get('/api/v1/kinds/design.page/tasks', { as: alice, json: { prompt: 'A rank-floor page.', public: true, task_class: 'rank-floor' } });
        const roundWith = async (left, right) => {
            const rr = await t.get(`/api/v1/tasks/${task.json().task.id}/rounds`, { as: alice, json: {} });
            const id = rr.json().round.id;
            const a = await t.get(`/api/v1/rounds/${id}/entries`, { bearer: entrySvc, json: { provider: 'acme', model: left, payload: { html: '<h1>l</h1>' } } });
            const b = await t.get(`/api/v1/rounds/${id}/entries`, { bearer: entrySvc, json: { provider: 'other', model: right, payload: { html: '<h1>r</h1>' } } });
            return { roundId: id, left: a.json().entry.id, right: b.json().entry.id };
        };
        const ab = await roundWith('alpha-1', 'beta-2');
        const ga = await roundWith('gamma-3', 'alpha-1');
        const seed = async (round, count, outcomeOf, tag) => {
            for (let i = 0; i < count; i++) {
                await t.ctx.s.db.exec(
                    `INSERT INTO bench_judgements (id, round_id, kind_id, judge, method, pair, outcome, subject, voter_kind)
                     VALUES ($1, $2, 'design.page', 'human_pairwise', 'human_pairwise', $3::jsonb, $4, $5, 'person')`,
                    [t.store.newId('bju'), round.roundId, JSON.stringify({ left: round.left, right: round.right }), outcomeOf(i), `usr_${tag}_${i}`]);
            }
        };
        await seed(ab, 20, (i) => (i % 2 ? 'left' : 'right'), 'rf_ab');
        await seed(ga, 19, () => 'left', 'rf_ga');
        const board = (await t.get('/api/v1/boards/design.page?category=rank-floor')).json().board;
        const gamma = board.rows.find((r) => r.subject === 'gamma-3');
        assert.ok(gamma && gamma.games === 19 && gamma.rank === null, 'gamma-3 has 19 games and no rank');
        assert.strictEqual(board.rows[0].subject, 'gamma-3', 'gamma-3 is rated above the eligible models');
        const eligible = board.rows.filter((r) => r.games >= 20);
        assert.strictEqual(eligible.length, 2);
        assert.deepStrictEqual(eligible.map((r) => r.rank).sort(), [1, 2], 'the eligible models hold places 1 and 2');
        for (const r of eligible) assert.ok(r.rank_lo >= 1 && r.rank_hi <= eligible.length, `${r.subject} rank interval among the eligible`);
        const exported = (await t.get('/api/v1/datasets/design.page.jsonl')).text.trim().split('\n').map(JSON.parse)
            .filter((x) => x.type === 'rating' && x.category === 'rank-floor');
        for (const r of board.rows) {
            const saved = exported.find((x) => x.subject === r.subject);
            if (saved) assert.strictEqual(saved.rank, r.rank, `the export ranks ${r.subject} as the board does`);
        }
        const shared = (await t.get('/api/v1/ratings/design.page?category=rank-floor')).json().board.rows;
        assert.deepStrictEqual(shared.map((r) => r.rank).sort(), [1, 2], 'the shared ratings rank only the eligible');
    });

    await check('an abliteration pair leaves the 18+ board when either of its models opted out (review #258 (1))', async () => {
        const before = (await t.get('/api/v1/boards/chat.willing')).json().board;
        assert.strictEqual(before.abliteration.pairs.length, 1);
        const base = before.abliteration.pairs[0].base.model;
        await optOut(base, true);
        try {
            const after = (await t.get('/api/v1/boards/chat.willing')).json().board;
            assert.deepStrictEqual(after.abliteration.pairs, [], 'the pair naming the opted-out base model is gone');
            assert.strictEqual(after.rows.length, before.rows.length, 'the unrelated willingness rows stay');
        } finally { await optOut(base, false); }
    });

    await check('stop', async () => { await t.close(); });

    done();
})();
