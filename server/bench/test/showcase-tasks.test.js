'use strict';

/**
 * The forty showcase tasks (plan L10, item 278): every one of the nine showcase kinds has tasks, each prompt states the
 * sandbox rule, and GET /api/v1/showcase/tasks says how near each task is to a side-by-side vote.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { SHOWCASE_TASKS, seedShowcaseTasks } = require('../server/bench/seed-tasks');
const { seedBenchmarks } = require('../server/bench/seed-benchmarks');
const { SHOWCASE_KIND_IDS, kindById } = require('../server/kinds');

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const carol = t.network.addUser('carol');
    const svc = t.network.serviceToken({ sub: 'svc:games', audience: 'openvibe.bench', cap: ['bench.entry.create'] });
    const db = t.ctx.s.db;
    const taskOf = async (kind, prompt) => (await db.maybe('SELECT id FROM bench_tasks WHERE kind_id = $1 AND prompt = $2 AND public = true', [kind, prompt])).id;
    const pairOn = async (taskId, outputs = 2, models = null, as = alice) => {
        const rr = await t.get('/api/v1/tasks/' + taskId + '/rounds', { as, json: {} });
        assert.strictEqual(rr.status, 201, rr.text);
        const id = rr.json().round.id;
        for (let i = 0; i < outputs; i++) {
            const e = await t.get('/api/v1/rounds/' + id + '/entries', { bearer: svc, json: { provider: 'p' + i, model: models ? models[i] : 'm-' + i, payload: { html: '<p>' + i + '</p>' } } });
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
        assert.strictEqual(open.json().round.slots.length, 2, 'm-0 and m-1: two panes');
        // Compare's /ai/tasks links here: the vote page answers itself, never a 301 away (plan 278).
        const page = await t.get('/showcase/round/' + pairId);
        assert.strictEqual(page.status, 200, 'the vote page is not redirected');
        assert.ok(page.text.includes('data-vote-form="1"') || page.text.includes('data-vote-state='), 'it takes a vote');
        assert.ok(page.text.includes(model3d.prompt.replace(/&/g, '&amp;').slice(0, 40)), 'on the task it was listed for');
    });

    await check('same-model-newest: a newer round of one model twice is no pair, the older votable pair stays the link', async () => {
        const m3 = await taskOf(model3d.kind, model3d.prompt);
        const same = await pairOn(m3, 2, ['m-0', 'vendor/m-0'], carol);
        await db.exec("UPDATE bench_rounds SET created_at = now() + interval '1 hour' WHERE id = $1", [same]);
        const opened = await t.get('/api/v1/showcase/rounds/' + same, { as: bob });
        assert.strictEqual(opened.json().round.ready, false, 'its own page has no panes');
        const out = await tasks();
        const row = out.tasks.find((x) => x.prompt === model3d.prompt);
        assert.strictEqual(row.pairs, 1, 'not counted as a pair');
        assert.strictEqual(row.votes, 1);
        assert.strictEqual(row.newest_round_id, pairId, 'the link stays on the older votable pair');
        const open = await t.get('/api/v1/showcase/rounds/' + row.newest_round_id, { as: bob });
        assert.strictEqual(open.json().round.ready, true);
        assert.strictEqual(open.json().round.slots.length, 2);
        // A task whose only finished round is one model twice has no pair and no link.
        const sv = SHOWCASE_TASKS.find((x) => x.kind === 'design.svg');
        await pairOn(await taskOf(sv.kind, sv.prompt), 2, ['m-0', 'vendor/m-0'], carol);
        const lone = (await tasks()).tasks.find((x) => x.prompt === sv.prompt);
        assert.strictEqual(lone.pairs, 0);
        assert.strictEqual(lone.newest_round_id, null);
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
        const roundPage = await t.get('/showcase/round/' + rd);
        assert.strictEqual(roundPage.status, 404, 'a private round has no vote page either');
        assert.ok(!roundPage.text.includes('A held-out stream.'));
    });

    await check('another account\'s private task with a showcase prompt does not stop the seed', async () => {
        const x = SHOWCASE_TASKS.filter((y) => y.kind === 'design.svg').slice(-1)[0];
        await db.exec("DELETE FROM bench_tasks WHERE created_by = 'showcase:seed' AND kind_id = $1 AND prompt = $2", [x.kind, x.prompt]);
        const copy = await t.get('/api/v1/kinds/' + x.kind + '/tasks', { as: alice, json: { prompt: x.prompt, public: false } });
        assert.strictEqual(copy.status, 201, copy.text);
        await seedShowcaseTasks(t.ctx.s, t.ctx.bench);
        const seeded = await db.many("SELECT id FROM bench_tasks WHERE kind_id = $1 AND prompt = $2 AND created_by = 'showcase:seed' AND public = true", [x.kind, x.prompt]);
        assert.strictEqual(seeded.length, 1, 'the showcase\'s own public task is made');
        const out = await tasks();
        assert.strictEqual(out.tasks.find((y) => y.prompt === x.prompt).in_bench, true);
        assert.strictEqual(out.in_bench, 40);
    });

    await check('a private kind\'s round does not open or take a vote through the showcase', async () => {
        const rd = (await db.maybe("SELECT id FROM bench_rounds WHERE kind_id = 'live.clip' LIMIT 1")).id;
        assert.strictEqual((await t.get('/api/v1/rounds/' + rd)).status, 404, 'the round API hides it');
        const open = await t.get('/api/v1/showcase/rounds/' + rd);
        assert.strictEqual(open.status, 404, 'nor does the showcase name its prompt: ' + open.text);
        assert.ok(!open.text.includes('A held-out stream.'));
        const vote = await t.get('/api/v1/showcase/rounds/' + rd + '/vote', { as: bob, json: { outcome: 'A' } });
        assert.strictEqual(vote.status, 404, vote.text);
        assert.strictEqual(await db.value('SELECT COUNT(*)::int AS n FROM bench_judgements WHERE round_id = $1', [rd]), 0, 'no vote on it');
    });

    const ours = async (kind) => db.many("SELECT id, visibility, latest_version FROM bench_benchmarks WHERE owner = 'openvibe' AND kind = $1", [kind]);

    await check('two benchmark seeders at once (two boots) still make a kind\'s benchmark once', async () => {
        await db.exec("DELETE FROM bench_benchmarks WHERE owner = 'openvibe' AND kind = 'design.model3d'");
        await Promise.all([seedBenchmarks(t.ctx.s, t.ctx.registry), seedBenchmarks(t.ctx.s, t.ctx.registry)]);
        const rows = await ours('design.model3d');
        assert.strictEqual(rows.length, 1, 'one 3D model benchmark');
        assert.strictEqual(rows[0].latest_version, 1);
    });

    await check('another account\'s benchmark with the showcase title does not stop the public one', async () => {
        await db.exec("DELETE FROM bench_benchmarks WHERE owner = 'openvibe' AND kind = 'design.shader'");
        const theirs = await t.get('/api/v1/benchmarks', { as: alice, json: { title: kindById('design.shader').name, kind: 'design.shader', visibility: 'private', tasks: [{ id: 't1', prompt: 'mine' }] } });
        assert.strictEqual(theirs.status, 201, theirs.text);
        await seedBenchmarks(t.ctx.s, t.ctx.registry);
        const rows = await ours('design.shader');
        assert.strictEqual(rows.length, 1, 'OpenVibe\'s shader benchmark is made');
        assert.strictEqual(rows[0].visibility, 'public');
    });

    await check('each seeder takes its lock inside its transaction before it reads (PostgreSQL: one seeder at a time)', async () => {
        // PGlite runs one transaction at a time anyway, so the two-at-once checks above hold there without the lock;
        // on PostgreSQL only the lock, taken first inside the transaction, keeps a second boot from inserting too.
        const seen = [];
        let open = false;
        const real = t.ctx.s;
        const rec = (fn) => async (sql, args) => { seen.push({ sql: String(sql), open }); return fn.call(real.db, sql, args); };
        const s = Object.assign(Object.create(real), {
            db: Object.assign(Object.create(real.db), { value: rec(real.db.value), maybe: rec(real.db.maybe), many: rec(real.db.many), exec: rec(real.db.exec) }),
            tx: (fn) => real.tx(async (x) => { open = true; try { return await fn(x); } finally { open = false; } }),
        });
        for (const [name, run] of [['bench.showcase.seed', () => seedShowcaseTasks(s, t.ctx.bench)], ['bench.showcase.benchmarks', () => seedBenchmarks(s, t.ctx.registry)]]) {
            seen.length = 0;
            await run();
            const first = seen.find((q) => q.open);
            assert.ok(first && first.sql.includes("pg_advisory_xact_lock(hashtext('" + name + "'))"), name + ': the lock comes first in the transaction, saw ' + (first && first.sql));
            assert.ok(seen.filter((q) => /FROM bench_(tasks|benchmarks) WHERE/.test(q.sql)).every((q) => q.open), name + ': every existence check is under the lock');
        }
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
