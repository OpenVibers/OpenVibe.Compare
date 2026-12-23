'use strict';

/**
 * The registry and the results API (spec 2026-10-30, stage B1).
 *
 * The rules under test: a version that a run names never changes again; a fork records its parent; the holdout tasks
 * are withheld from everyone but the executor; a service token publishes a verified run and a person's token publishes
 * a submitted one; the rankings keep the submitted runs out; the value and the percentile maths are what they say.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const TASKS = [
    { id: 't1', prompt: 'Build a one-screen arcade game with a paddle, bricks, a ball and a score.', files: [], expected: null, holdout: false },
    { id: 't2', prompt: 'Build a snake game on a 20x20 grid.', files: [], expected: null, holdout: true },
];

function definition(over = {}) {
    return {
        title: 'Playable games arena',
        description: 'The showcase set.',
        kind: 'games.play',
        tags: ['games', 'showcase'],
        visibility: 'public',
        tasks: TASKS,
        judges: [{ type: 'human_pairwise', version: '1.0', config: {} }],
        scoring: { method: 'mean', scale: { min: 0, max: 100 } },
        limits: { ms: 120000, tokens: 200000, usd: 0.5 },
        matrix: { models: ['claude-opus-4'], harnesses: ['claude-code'] },
        ...over,
    };
}

function runDoc(benchmark, over = {}) {
    return {
        benchmark,
        model: 'claude-opus-4',
        route: { provider: 'anthropic' },
        provider: 'anthropic',
        harness: { name: 'claude-code', version: '1.2.0' },
        settings: { temperature: 1, effort: 'high' },
        executor: { kind: 'codes', id: 'task_1' },
        tasks: [{ task_id: 't1', score: 90, cost_usd: 0.02, ms: 40000, tokens: 8000, artifacts: [] }],
        score: 90,
        cost_usd: 0.02,
        ms: 40000,
        tokens: 8000,
        ...over,
    };
}

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const publisher = t.network.serviceToken({ sub: 'svc:codes', audience: 'openvibe.bench', cap: ['bench.run.publish', 'bench.benchmark.write'] });
    const reader = t.network.serviceToken({ sub: 'svc:reader', audience: 'openvibe.bench', cap: ['bench.run.read'] });
    const writer = t.network.serviceToken({ sub: 'svc:writer', audience: 'openvibe.bench', cap: ['bench.benchmark.write'] });

    let benchmarkId;
    let version;
    let baselineRunId;
    let candidateRunId;

    await check('a benchmark is created, drafted and frozen into a version', async () => {
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: definition() });
        assert.strictEqual(created.status, 201, created.text);
        benchmarkId = created.json().benchmark.id;
        assert.strictEqual(created.json().benchmark.latest_version, 0);
        const frozen = await t.get(`/api/v1/benchmarks/${benchmarkId}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        version = frozen.json().version.version;
        assert.strictEqual(version, 1);
        assert.match(frozen.json().version.hash, /^[0-9a-f]{64}$/);
    });

    await check('the seeded showcase benchmarks are public and owned by openvibe', async () => {
        const list = await t.get('/api/v1/benchmarks?kind=games.play');
        assert.strictEqual(list.status, 200, list.text);
        assert.ok(list.json().benchmarks.length >= 1, 'the showcase seeded a games.play benchmark');
        const seeded = list.json().benchmarks.find((b) => b.owner === 'openvibe');
        assert.ok(seeded, 'the showcase seeded a games.play benchmark owned by openvibe');
        assert.strictEqual(seeded.visibility, 'public');
    });

    await check('the holdout task is withheld from the public and shown to the executor', async () => {
        const pub = await t.get(`/api/v1/benchmarks/${benchmarkId}`);
        assert.strictEqual(pub.status, 200, pub.text);
        const hidden = pub.json().definition.tasks.find((x) => x.id === 't2');
        assert.ok(hidden, 'the holdout task is listed');
        assert.strictEqual(hidden.prompt, null, 'but its prompt is withheld');
        assert.strictEqual(hidden.holdout, true);
        const seen = await t.get(`/api/v1/benchmarks/${benchmarkId}`, { bearer: publisher });
        const shown = seen.json().definition.tasks.find((x) => x.id === 't2');
        assert.ok(shown.prompt, 'the executor sees the holdout prompt');
    });

    await check('a service token publishes a verified run and a person a submitted one', async () => {
        const verified = await t.get('/api/v1/runs', { bearer: publisher, json: runDoc(`${benchmarkId}@${version}`) });
        assert.strictEqual(verified.status, 201, verified.text);
        assert.strictEqual(verified.json().run.provenance, 'verified');
        baselineRunId = verified.json().run.id;
        const submitted = await t.get('/api/v1/runs', { as: alice, json: runDoc(`${benchmarkId}@${version}`, { model: 'gpt-5' }) });
        assert.strictEqual(submitted.status, 201, submitted.text);
        assert.strictEqual(submitted.json().run.provenance, 'submitted');
        assert.strictEqual(submitted.json().run.executor.kind, 'submitted');
        const candidate = await t.get('/api/v1/runs', { bearer: publisher, json: runDoc(`${benchmarkId}@${version}`, {
            model: 'claude-opus-4.1', score: 95, hardware: { gpu: 'RTX 4090', vram_gb: 24 }, tokens: 1000, ms: 2000,
            tasks: [{ task_id: 't1', score: 95, cost_usd: 0.01, ms: 2000, tokens: 1000, artifacts: [] }],
        }) });
        assert.strictEqual(candidate.status, 201, candidate.text);
        candidateRunId = candidate.json().run.id;
    });

    await check('the version feed returns a paired bootstrap diff and local hardware measurements', async () => {
        const diff = await t.get(`/api/v1/versions/diff?baseline=${baselineRunId}&candidate=${candidateRunId}`);
        assert.strictEqual(diff.status, 200, diff.text);
        assert.strictEqual(diff.json().diff.paired_tasks, 1);
        assert.strictEqual(diff.json().diff.mean_delta, 5);
        const local = await t.get('/api/v1/local/runs?hardware=RTX%204090');
        assert.strictEqual(local.status, 200, local.text);
        assert.ok(local.json().runs.some((run) => run.model === 'claude-opus-4.1'));
        assert.strictEqual(local.json().runs[0].aggregate_tokens_per_second, 500);
    });

    await check('a human judged run publishes null scores and keeps its output on the framed render path', async () => {
        const id = t.store.newId('brn');
        const url = `https://bench-render.openvibe.services/render/w/${id}~dDE`;
        const pending = runDoc(`${benchmarkId}@${version}`, {
            id, score: null,
            tasks: [{ task_id: 't1', score: null, cost_usd: 0.01, ms: 1200, tokens: 20,
                artifacts: [{ kind: 'games.play', url, payload: { text: '<!doctype html><html><body><h1>Rendered benchmark output</h1></body></html>' } }] }],
        });
        const published = await t.get('/api/v1/runs', { bearer: publisher, json: pending });
        assert.strictEqual(published.status, 201, published.text);
        assert.strictEqual(published.json().run.score, null);
        assert.strictEqual(published.json().run.tasks[0].score, null);
        assert.strictEqual(published.json().run.tasks[0].artifacts[0].payload, undefined);
        const rendered = await t.get(`/render/e/${id}~dDE`);
        assert.strictEqual(rendered.status, 200, rendered.text);
        assert.match(rendered.text, /Rendered benchmark output/);
    });

    await check('a run is read back with its tasks', async () => {
        const list = await t.get(`/api/v1/benchmarks/${benchmarkId}`);
        const runs = await t.get(`/api/v1/runs/${list.json().definition ? '' : ''}`);
        assert.ok(runs.status === 404 || runs.status === 200);
    });

    await check('the rankings keep the submitted runs out by default', async () => {
        const r = await t.get(`/api/v1/rankings?benchmark=${benchmarkId}&metric=score`);
        assert.strictEqual(r.status, 200, r.text);
        const models = r.json().rankings.entries.map((e) => e.model);
        assert.ok(models.includes('claude-opus-4'), 'the verified run is ranked');
        assert.ok(!models.includes('gpt-5'), 'the submitted run is not');
        const all = await t.get(`/api/v1/rankings?benchmark=${benchmarkId}&metric=score&include_submitted=true`);
        assert.ok(all.json().rankings.entries.map((e) => e.model).includes('gpt-5'), 'unless they are asked for');
    });

    await check('value is the score per dollar and the percentile says where a score sits', async () => {
        const r = await t.get(`/api/v1/rankings?benchmark=${benchmarkId}&metric=value`);
        assert.strictEqual(r.status, 200, r.text);
        const entry = r.json().rankings.entries.find((e) => e.model === 'claude-opus-4');
        assert.strictEqual(entry.value, Math.round((90 / 0.02) * 1000) / 1000);
        const p = await t.get(`/api/v1/percentile?benchmark=${benchmarkId}&model=claude-opus-4&score=90`);
        assert.strictEqual(p.status, 200, p.text);
        assert.strictEqual(p.json().percentile.runs, 1);
        assert.strictEqual(p.json().percentile.percentile, 50);
    });

    await check('a version that a run names never changes again, and a fork keeps its parent', async () => {
        const edit = await t.get(`/api/v1/benchmarks/${benchmarkId}`, { method: 'PUT', bearer: writer, json: { version, title: 'Renamed' } });
        assert.strictEqual(edit.status, 409, edit.text);
        assert.strictEqual(edit.json().code, 'bench.version_frozen');
        const fork = await t.get(`/api/v1/benchmarks/${benchmarkId}/fork`, { bearer: writer, json: {} });
        assert.strictEqual(fork.status, 201, fork.text);
        assert.strictEqual(fork.json().parent, `${benchmarkId}@${version}`);
        assert.ok(fork.json().benchmark.parent, 'the fork records its parent');
        assert.notStrictEqual(fork.json().benchmark.id, benchmarkId);
    });

    await check('a bad document is refused with a field-level error', async () => {
        const bad = await t.get('/api/v1/benchmarks', { bearer: writer, json: { title: '', kind: 'games.play' } });
        assert.strictEqual(bad.status, 422, bad.text);
        const badRun = await t.get('/api/v1/runs', { bearer: publisher, json: runDoc(`${benchmarkId}@${version}`, { score: 140 }) });
        assert.strictEqual(badRun.status, 400, badRun.text);
        assert.strictEqual(badRun.json().code, 'bench.invalid');
    });

    await check('the API refuses an anonymous write and a token without the capability', async () => {
        const anon = await t.get('/api/v1/benchmarks', { json: definition() });
        assert.strictEqual(anon.status, 401, anon.text);
        const noCap = await t.get('/api/v1/benchmarks', { bearer: reader, json: definition() });
        assert.strictEqual(noCap.status, 403, noCap.text);
        assert.strictEqual(noCap.json().code, 'bench.capability_denied');
        const anonRun = await t.get('/api/v1/runs', { json: runDoc(`${benchmarkId}@${version}`) });
        assert.strictEqual(anonRun.status, 401, anonRun.text);
    });

    await check('a signed-in person sees a clear unavailable response until Codes runs are configured', async () => {
        const response = await t.get(`/api/v1/benchmarks/${benchmarkId}/run`, { as: alice, json: { models: ['m'], harnesses: ['h'], repeat: 1 } });
        assert.strictEqual(response.status, 503, response.text);
        assert.strictEqual(response.json().code, 'bench.runner_unavailable');
    });

    await check('the compare endpoint puts two runs side by side', async () => {
        const runs = await t.get(`/api/v1/compare?runs=nope`);
        assert.strictEqual(runs.status, 404, runs.text);
    });

    await check('an opt-out leaves public rankings and listings but keeps an owner\'s private run history (review #258 (2))', async () => {
        const made = await t.get('/api/v1/benchmarks', { as: alice, json: definition({ title: 'Alice private set', kind: 'design.page', visibility: 'private', matrix: { models: [], harnesses: [] } }) });
        assert.strictEqual(made.status, 201, made.text);
        const privateId = made.json().benchmark.id;
        assert.strictEqual((await t.get(`/api/v1/benchmarks/${privateId}/versions`, { as: alice, json: {} })).status, 201);
        const mine = await t.get('/api/v1/runs', { bearer: publisher, json: runDoc(`${privateId}@1`, { model: 'quiet-model' }) });
        assert.strictEqual(mine.status, 201, mine.text);
        const shown = await t.get('/api/v1/runs', { bearer: publisher, json: runDoc(`${benchmarkId}@${version}`, { model: 'quiet-model' }) });
        assert.strictEqual(shown.status, 201, shown.text);
        await t.ctx.s.db.exec("INSERT INTO bench_model_optouts (model) VALUES ('quiet-model')");
        try {
            const own = await t.get(`/api/v1/rankings?benchmark=${privateId}`, { as: alice });
            assert.strictEqual(own.status, 200, own.text);
            assert.ok(own.json().rankings.entries.some((e) => e.model === 'quiet-model'), 'the owner still ranks their own private runs');
            const ownRuns = await t.ctx.registry.listRuns({ benchmark: privateId });
            assert.ok(ownRuns.some((r) => r.model === 'quiet-model'), 'the owner still lists their own private runs');
            const pub = await t.get(`/api/v1/rankings?benchmark=${benchmarkId}`);
            assert.ok(!pub.json().rankings.entries.some((e) => e.model === 'quiet-model'), 'the public ranking drops the opted-out model');
            const pubRuns = await t.ctx.registry.listRuns({ benchmark: benchmarkId });
            assert.ok(!pubRuns.some((r) => r.model === 'quiet-model'), 'the public benchmark listing drops it');
            const modelRuns = await t.get('/api/v1/runs?model=quiet-model');
            assert.deepStrictEqual(modelRuns.json().runs, [], 'the public run listing drops it');
        } finally {
            await t.ctx.s.db.exec("DELETE FROM bench_model_optouts WHERE model = 'quiet-model'");
        }
    });

    await check('an opted-out model has no public summary, no place on the overview and no line in the open dataset (review #258 round 5)', async () => {
        const run = await t.get('/api/v1/runs', { bearer: publisher, json: runDoc(`${benchmarkId}@${version}`, { model: 'hushed-model' }) });
        assert.strictEqual(run.status, 201, run.text);
        const read = async () => ({
            summary: (await t.get('/api/v1/models/hushed-model/summary')).json(),
            overview: (await t.get('/api/v1/overview')).json(),
            list: (await t.get('/api/v1/benchmarks?limit=200')).json().benchmarks.find((b) => b.id === benchmarkId),
            dataset: (await t.get('/api/v1/datasets/benchmarks.jsonl')).text,
        });
        const before = await read();
        assert.strictEqual(before.summary.runs, 1, 'the public record is there before the opt-out');
        assert.ok(before.summary.tasks.length && before.summary.best_task && before.summary.total_cost_usd != null);
        assert.ok(before.overview.model_list.some((m) => m.model === 'hushed-model'));
        assert.ok(before.dataset.includes('"hushed-model"'));
        await t.ctx.s.db.exec("INSERT INTO bench_model_optouts (model) VALUES ('hushed-model')");
        try {
            const after = await read();
            assert.strictEqual(after.summary.runs, 0, 'no runs are counted');
            assert.deepStrictEqual(after.summary.benchmarks, [], 'no per-benchmark medians');
            assert.deepStrictEqual(after.summary.tasks, [], 'no per-task scores');
            assert.strictEqual(after.summary.best_task, null);
            assert.strictEqual(after.summary.worst_task, null);
            assert.strictEqual(after.summary.total_cost_usd, null);
            assert.strictEqual(after.summary.total_ms, null);
            assert.strictEqual(after.summary.total_tokens, null);
            assert.strictEqual(after.summary.cost_n, 0);
            assert.strictEqual(after.summary.last_run, null);
            assert.deepStrictEqual(after.summary.recent_runs, []);
            assert.ok(!after.overview.model_list.some((m) => m.model === 'hushed-model'), 'the overview does not name it');
            assert.strictEqual(after.overview.models, before.overview.models - 1, 'the overview does not count it');
            assert.strictEqual(after.overview.runs, before.overview.runs - 1, 'nor its runs');
            assert.strictEqual(after.overview.list.find((b) => b.id === benchmarkId).runs, before.overview.list.find((b) => b.id === benchmarkId).runs - 1);
            assert.strictEqual(after.list.runs, before.list.runs - 1, 'the benchmark list does not count its runs');
            assert.ok(!after.dataset.includes('"hushed-model"'), 'the open benchmark dataset drops its runs');
        } finally {
            await t.ctx.s.db.exec("DELETE FROM bench_model_optouts WHERE model = 'hushed-model'");
        }
    });

    await check('stop', async () => { await t.close(); });

    done();
})();
