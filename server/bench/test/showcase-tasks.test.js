'use strict';

/**
 * The forty showcase tasks (plan L10, item 278): every one of the nine showcase kinds has tasks, each prompt states the
 * sandbox rule, and GET /api/v1/showcase/tasks says how near each task is to a side-by-side vote.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { SHOWCASE_TASKS, seedShowcaseTasks } = require('../server/bench/seed-tasks');
const { SHOWCASE_KIND_IDS } = require('../server/kinds');

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const svc = t.network.serviceToken({ sub: 'svc:games', audience: 'openvibe.bench', cap: ['bench.entry.create'] });
    const db = t.ctx.s.db;
    const taskOf = async (kind, prompt) => (await db.maybe('SELECT id FROM bench_tasks WHERE kind_id = $1 AND prompt = $2 AND public = true', [kind, prompt])).id;
    const pairOn = async (taskId, outputs = 2) => {
        const rr = await t.get('/api/v1/tasks/' + taskId + '/rounds', { as: alice, json: {} });
        assert.strictEqual(rr.status, 201, rr.text);
        const id = rr.json().round.id;
        for (let i = 0; i < outputs; i++) {
            const e = await t.get('/api/v1/rounds/' + id + '/entries', { bearer: svc, json: { provider: 'p' + i, model: 'm-' + i, payload: { html: '<p>' + i + '</p>' } } });
            assert.strictEqual(e.status, 201, e.text);
        }
        return id;
    };
    const tasks = async () => { const r = await t.get('/api/v1/showcase/tasks'); assert.strictEqual(r.status, 200, r.text); return r.json(); };

    await check('forty tasks are seeded, four or more in each of the nine kinds, each stating the sandbox rule', async () => {
        assert.strictEqual(SHOWCASE_TASKS.length, 40);
        assert.strictEqual(new Set(SHOWCASE_TASKS.map((x) => x.prompt)).size, 40, 'no prompt twice');
        for (const x of SHOWCASE_TASKS) assert.match(x.prompt, /no network|external references/i, x.prompt);
        const rows = await db.many("SELECT kind_id, COUNT(*)::int AS n FROM bench_tasks WHERE public = true AND created_by = 'showcase:seed' GROUP BY kind_id");
        const by = new Map(rows.map((r) => [r.kind_id, r.n]));
        for (const id of SHOWCASE_KIND_IDS) assert.ok(by.get(id) >= 4, id + ' has ' + by.get(id));
        assert.strictEqual(rows.reduce((n, r) => n + r.n, 0), 40);
    });

    await check('seeding again makes no second copy and keeps the first ids', async () => {
        const before = await db.many("SELECT id FROM bench_tasks WHERE created_by = 'showcase:seed' ORDER BY id");
        await seedShowcaseTasks(t.ctx.s, t.ctx.bench);
        const after = await db.many("SELECT id FROM bench_tasks WHERE created_by = 'showcase:seed' ORDER BY id");
        assert.deepStrictEqual(after, before);
    });

    await check('two seeders at once (two boots) still make each task once', async () => {
        const kept = await db.many("SELECT id FROM bench_tasks WHERE created_by = 'showcase:seed' AND kind_id = 'design.shader'");
        await db.exec("DELETE FROM bench_tasks WHERE created_by = 'showcase:seed' AND kind_id = 'design.shader'");
        await Promise.all([seedShowcaseTasks(t.ctx.s, t.ctx.bench), seedShowcaseTasks(t.ctx.s, t.ctx.bench)]);
        const n = await db.value("SELECT COUNT(*)::int AS n FROM bench_tasks WHERE created_by = 'showcase:seed' AND kind_id = 'design.shader'");
        assert.strictEqual(n, kept.length, 'one row per shader prompt');
    });

    await check('the 3D model and shader kinds get their first benchmark, with the tasks\' real dates', async () => {
        for (const kind of ['design.model3d', 'design.shader']) {
            const list = await t.get('/api/v1/benchmarks?kind=' + kind);
            const b = list.json().benchmarks.find((x) => x.owner === 'openvibe');
            assert.ok(b, 'a seeded ' + kind + ' benchmark');
            const one = await t.get('/api/v1/benchmarks/' + b.id);
            assert.strictEqual(one.status, 200, one.text);
            assert.ok(one.json().task_meta.length >= 4, kind + ' tasks');
            for (const m of one.json().task_meta) assert.strictEqual(m.added_on, '2026-12-23', kind + ' ' + m.task_id);
        }
    });

    await check('before any pair, the list names all forty and none with pairs', async () => {
        const out = await tasks();
        assert.strictEqual(out.target, 40);
        assert.strictEqual(out.count, 40);
        assert.strictEqual(out.in_bench, 40);
        assert.strictEqual(out.with_pairs, 0);
        assert.deepStrictEqual(out.kinds.map((k) => k.kind_id), [...SHOWCASE_KIND_IDS]);
        for (const k of out.kinds) assert.ok(k.tasks >= 4, k.kind_id);
        assert.ok(out.tasks.every((x) => x.pairs === 0 && x.votes === 0 && x.newest_round_id === null));
    });

    const model3d = SHOWCASE_TASKS.find((x) => x.kind === 'design.model3d');
    const shader = SHOWCASE_TASKS.find((x) => x.kind === 'design.shader');
    let pairId;

    await check('a finished pair counts, with its votes; one good output or a daily round does not', async () => {
        const m3 = await taskOf(model3d.kind, model3d.prompt);
        await pairOn(m3, 1);
        const daily = await pairOn(m3, 2);
        await db.exec("INSERT INTO bench_daily_rounds (id, day, kind_id, task_id, round_id, status) VALUES ($1, '2026-12-23', $2, $3, $4, 'created')",
            [t.ctx.s.newId('bdr'), model3d.kind, m3, daily]);
        pairId = await pairOn(m3, 2);
        const vote = await t.get('/api/v1/showcase/rounds/' + pairId + '/vote', { as: bob, json: { outcome: 'A' } });
        assert.strictEqual(vote.status, 201, vote.text);
        const out = await tasks();
        const row = out.tasks.find((x) => x.prompt === model3d.prompt);
        assert.strictEqual(row.pairs, 1, 'only the votable pair');
        assert.strictEqual(row.votes, 1);
        assert.strictEqual(row.newest_round_id, pairId);
        assert.strictEqual(out.with_pairs, 1);
        assert.strictEqual(out.kinds.find((k) => k.kind_id === 'design.model3d').with_pairs, 1);
        const open = await t.get('/api/v1/showcase/rounds/' + row.newest_round_id, { as: bob });
        assert.strictEqual(open.status, 200, 'the newest pair opens side by side: ' + open.text);
        assert.strictEqual(open.json().round.ready, true);
    });

    await check('a task taken out of the public list says so instead of passing for one with no pairs', async () => {
        await db.exec('UPDATE bench_tasks SET public = false WHERE kind_id = $1 AND prompt = $2', [shader.kind, shader.prompt]);
        const out = await tasks();
        const row = out.tasks.find((x) => x.prompt === shader.prompt);
        assert.strictEqual(row.in_bench, false);
        assert.strictEqual(out.in_bench, 39);
        await db.exec('UPDATE bench_tasks SET public = true WHERE kind_id = $1 AND prompt = $2', [shader.kind, shader.prompt]);
    });

    await check('a private kind asked for by name is not in the gallery (the showcase pairs\' own rule)', async () => {
        const tk = t.ctx.s.newId('btk');
        const rd = t.ctx.s.newId('brd');
        await db.exec("INSERT INTO bench_tasks (id, kind_id, prompt, task_class, public, created_by, created_at) VALUES ($1, 'live.clip', 'A held-out stream.', 'clip', false, 'service:live', now())", [tk]);
        await db.exec("INSERT INTO bench_rounds (id, kind_id, task_id, status, created_by, created_at) VALUES ($1, 'live.clip', $2, 'finished', 'service:live', now())", [rd, tk]);
        for (const m of ['policy-a', 'policy-b']) {
            await db.exec("INSERT INTO bench_entries (id, round_id, provider, model, route, payload, cost_usd, ms, tokens, created_at) VALUES ($1, $2, 'live', $3, '{}'::jsonb, '{}'::jsonb, 0, 1, 1, now())", [t.ctx.s.newId('bte'), rd, m]);
        }
        const api = await t.get('/api/v1/gallery?kind=live.clip');
        assert.strictEqual(api.status, 200, api.text);
        assert.strictEqual(api.json().count, 0, 'no private round in the gallery API');
        const page = await t.get('/gallery?kind=live.clip');
        assert.ok(!page.text.includes('A held-out stream.'), 'nor on the gallery page');
        assert.strictEqual((await t.get('/api/v1/showcase/pairs?kind=live.clip')).json().count, 0);
    });

    await check('a failed read answers 500, never an empty list', async () => {
        const many = db.many;
        db.many = async (sql, args) => { if (/FROM bench_tasks WHERE public = true AND kind_id/.test(sql)) throw new Error('db down'); return many.call(db, sql, args); };
        const quiet = t.ctx.log.warn;
        t.ctx.log.warn = () => {};
        try {
            const r = await t.get('/api/v1/showcase/tasks');
            assert.strictEqual(r.status, 500, r.text);
            assert.ok(!('tasks' in (r.json() || {})), 'no list on a failed read');
        } finally { db.many = many; t.ctx.log.warn = quiet; }
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
