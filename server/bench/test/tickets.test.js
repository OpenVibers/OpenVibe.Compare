'use strict';

/**
 * The AL8 gate (plan 2026-11-10): the codes.ticket kind, the suite file, the trial maths and the results API that
 * reads pass@1, pass^k and cost per solved by model and effort. The runner's money rule is tested here too: it
 * makes no call without `run: true` and refuses every model but deepseek-flash and the local one.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { boot, check, done } = require('./helpers/boot');
const tickets = require('../server/bench/tickets');
const runner = require('../server/bench/ticket-runner');
const cli = require('../scripts/ticket-suite');
const executor = require('../scripts/ticket-executor');
const { createRegistryApi } = require('../server/http/registry');
const { createRegistry } = require('../server/bench/registry');
const { createStore } = require('../server/db');
const { kindById } = require('../server/kinds');

/** One ticket in the committed shape, with a one-line check patch. */
function ticketDoc(id, prompt = 'The example test passes.') {
    return {
        id,
        goal: prompt,
        check: { kind: 'command', value: `node test/${id}.test.js` },
        budget: { tokens: 20000, turns: 10, active_minutes: 3 },
        no_progress_limit: 3,
        fixture: { repo: 'https://github.com/OpenVibers/OpenVibe.Bench', ref: '0'.repeat(40), check_patch: 'diff --git a/test/x b/test/x\n', check_timeout_ms: 60000 },
        source: { repository: 'OpenVibers/OpenVibe.Bench', pull_request: 1, merge_commit: '0'.repeat(40) },
    };
}

/** A two-ticket suite in the committed shape. */
function kitchen(over = {}) {
    return { format: tickets.FORMAT, suite: 'kitchen-suite', title: 'Kitchen suite', kind: 'codes.ticket', models: ['deepseek-flash'], trials: 3, tickets: [ticketDoc('alpha'), ticketDoc('beta')], ...over };
}

(async () => {
    const t = await boot();
    const writer = t.network.serviceToken({ sub: 'svc:codes', audience: 'openvibe.bench', cap: ['bench.benchmark.write', 'bench.run.publish'] });

    await check('the results API is the registry route and codes.ticket is a kind', async () => {
        assert.strictEqual(typeof createRegistryApi, 'function', 'the registry route is mounted');
        const kind = kindById('codes.ticket');
        assert.ok(kind, 'the kind is registered');
        assert.strictEqual(kind.judge, 'test_suite');
        assert.deepStrictEqual(kind.metrics, ['pass_at_1', 'pass_at_k', 'cost_per_solved']);
        assert.strictEqual(kind.schema.trials.min, 3);
        assert.strictEqual(kind.schema.trials.max, 5);
        assert.ok(kind.schema.goal.check, 'the AL1 goal and check shape');
    });

    await check('a suite is checked before it runs', async () => {
        assert.ok(tickets.validateSuite(kitchen()).valid, 'the kitchen suite is valid');
        assert.ok(!tickets.validateSuite(kitchen({ trials: 2 })).valid, 'two trials is not a gate');
        assert.ok(!tickets.validateSuite(kitchen({ trials: 6 })).valid, 'six trials is not a gate');
        assert.ok(!tickets.validateSuite(kitchen({ models: ['claude-opus-4'] })).valid, 'a dear model is not the default gate');
        const badCheck = kitchen();
        badCheck.tickets[0].check = { kind: 'vibes', value: 'it feels right' };
        assert.ok(!tickets.validateSuite(badCheck).valid, 'a check has a known kind');
        const twice = kitchen();
        twice.tickets[1].id = twice.tickets[0].id;
        assert.ok(!tickets.validateSuite(twice).valid, 'two tickets cannot share an id');
    });

    await check('a suite in the committed fixture is valid and holds twelve real tickets', async () => {
        const file = path.join(__dirname, '..', 'fixtures', 'codes.ticket', 'openvibe-merged-2026-11.json');
        const suite = JSON.parse(fs.readFileSync(file, 'utf8'));
        const checked = tickets.validateSuite(suite);
        assert.ok(checked.valid, checked.detail);
        assert.strictEqual(suite.tickets.length, 12);
        for (const ticket of suite.tickets) {
            assert.strictEqual(ticket.check.kind, 'command');
            assert.match(ticket.fixture.check_patch, /^diff --git /);
            assert.match(ticket.source.repository, /^OpenVibers\//);
        }
    });

    await check('the benchmark task carries AL1 goal, check, budget and the grading patch', async () => {
        const definition = tickets.benchmarkDefinition(kitchen());
        assert.strictEqual(definition.kind, 'codes.ticket');
        assert.strictEqual(definition.tasks.length, 2);
        const task = definition.tasks[0];
        assert.strictEqual(task.prompt, 'The example test passes.');
        assert.strictEqual(task.holdout, true);
        assert.strictEqual(task.files[0].goal, 'The example test passes.');
        assert.strictEqual(task.files[0].check.kind, 'command');
        assert.strictEqual(task.files[0].budget.turns, 10);
        assert.ok(task.expected.check_patch.startsWith('diff --git '));
    });

    await check('the runner makes no call without --run, and refuses a dear model before one', async () => {
        let calls = 0;
        const plan = await runner.runSuite({ suite: kitchen(), execute: () => { calls++; } });
        assert.strictEqual(plan.ok, true);
        assert.strictEqual(plan.ran, false);
        assert.strictEqual(calls, 0);
        const refused = await runner.runSuite({ suite: kitchen(), run: true, models: ['claude-opus-4'], execute: () => { calls++; } });
        assert.strictEqual(refused.ok, false);
        assert.strictEqual(refused.code, 'bench.ticket_model_not_allowed');
        assert.strictEqual(calls, 0);
        const short = await runner.runSuite({ suite: kitchen(), run: true, trials: 2, execute: () => { calls++; } });
        assert.strictEqual(short.ok, false);
        assert.strictEqual(short.code, 'bench.ticket_trials');
        assert.strictEqual(calls, 0);
    });

    await check('the executor prompt carries the goal and check but never the test patch', async () => {
        const ticket = kitchen().tickets[0];
        const prompt = executor.promptFor({ ticket, workspace: '/tmp/example' });
        assert.ok(prompt.includes(ticket.goal), 'the goal is in the prompt');
        assert.ok(prompt.includes(ticket.check.value), 'the check is in the prompt');
        assert.ok(!prompt.includes(ticket.fixture.check_patch.split('\n')[0]), 'the test patch is never shown to the agent');
        assert.match(prompt, /Do not add or edit anything under test\//);
    });

    await check('the command line prints the plan and parses the safe flags', async () => {
        const args = cli.parseArgs(['--run', '--trials', '3', '--models', 'deepseek-flash,local', '--effort', 'high']);
        assert.strictEqual(args.run, true);
        assert.strictEqual(args.trials, '3');
        assert.strictEqual(args.models, 'deepseek-flash,local');
        const lines = cli.tableLines([{ model: 'deepseek-flash', effort: 'high', k: 3, pass_at_1: 0.888889, pass_at_k: 0.666667, cost_per_solved: 0.298567 }]);
        assert.match(lines[0], /pass@1 0\.889/);
        assert.match(lines[0], /pass\^3 0\.667/);
        assert.match(lines[0], /cost per solved \$0\.2986/);
    });

    await check('three trials make a table of pass@1, pass^3 and cost per solved', async () => {
        const out = await runner.runSuite({
            suite: kitchen(), run: true, trials: 3, models: ['deepseek-flash'],
            execute: ({ ticket, trial, model }) => ({ model_evidence: { status: 'verified', actual_models: [model] }, passed: ticket.id === 'alpha' || trial === 1, cost_usd: model === 'deepseek-flash' ? 0.001 : 0, ms: 5, tokens: 7, check_output: 'ok' }),
        });
        assert.strictEqual(out.ok, true);
        assert.strictEqual(out.runs.length, 3, 'one run per trial');
        assert.strictEqual(out.runs[0].settings.effort, 'high');
        assert.strictEqual(out.runs[0].provider, 'deepseek');
        assert.strictEqual(out.runs[0].tasks.length, 2);
        const row = out.table.find((e) => e.model === 'deepseek-flash' && e.effort === 'high');
        assert.ok(row, 'the table has the model and effort');
        assert.strictEqual(row.k, 3);
        assert.strictEqual(row.pass_at_1, 2 / 3);
        assert.strictEqual(row.pass_at_k, 0.5);
        assert.strictEqual(row.cost_usd, 0.006);
        assert.strictEqual(row.cost_per_solved, 0.003);
        assert.strictEqual(row.insufficient_trials, false);
    });

    await check('pass@1 and pass^k are read from the results API, by model and effort', async () => {
        const definition = tickets.benchmarkDefinition(kitchen({ tickets: ['alpha', 'beta', 'gamma', 'delta'].map((id) => ticketDoc(id)) }));
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: definition });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        const benchmark = `${id}@${frozen.json().version.version}`;
        const trial = (scores, { effort = 'high' } = {}) => {
            const tasks = scores.map(([task_id, score]) => ({ task_id, score, cost_usd: 0.001, ms: 100, tokens: 10, artifacts: [] }));
            return {
                benchmark, model: 'deepseek-flash', provider: 'deepseek',
                route: { requested: 'deepseek-flash', ran: 'deepseek-flash', effort },
                harness: { name: 'openvibe-codes', version: '0.4.0' }, settings: { effort },
                executor: { kind: 'codes', id: 'test' }, session: 'gate-test',
                tasks, score: tasks.reduce((n, x) => n + x.score, 0) / tasks.length,
                cost_usd: tasks.reduce((n, x) => n + x.cost_usd, 0), ms: tasks.length * 100, tokens: tasks.length * 10,
            };
        };
        // alpha passes every trial, beta two of three, gamma one, delta none.
        const trials = [
            trial([['alpha', 100], ['beta', 100], ['gamma', 100], ['delta', 0]]),
            trial([['alpha', 100], ['beta', 100], ['gamma', 0], ['delta', 0]]),
            trial([['alpha', 100], ['beta', 0], ['gamma', 0], ['delta', 0]]),
        ];
        for (const body of trials) {
            const made = await t.get('/api/v1/runs', { bearer: writer, json: body });
            assert.strictEqual(made.status, 201, made.text);
        }
        // A one-trial low-effort run is read, but it is not a gate result.
        const low = await t.get('/api/v1/runs', { bearer: writer, json: trial([['alpha', 100]], { effort: 'low' }) });
        assert.strictEqual(low.status, 201, low.text);
        const read = await t.get(`/api/v1/rankings?benchmark=${encodeURIComponent(benchmark)}&metric=tickets&effort=high`, { bearer: writer });
        assert.strictEqual(read.status, 200, read.text);
        const row = read.json().rankings.entries.find((e) => e.model === 'deepseek-flash' && e.effort === 'high');
        assert.ok(row, 'the entry names the model and effort');
        assert.strictEqual(row.k, 3);
        assert.strictEqual(row.trials, 3, 'three trial runs');
        assert.strictEqual(row.task_trials, 12, 'four tickets x three trials');
        assert.strictEqual(row.tickets, 4);
        assert.strictEqual(row.pass_at_1, 0.5);
        assert.strictEqual(row.pass_at_k, 0.25);
        assert.ok(Math.abs(row.cost_per_solved - 0.004) < 1e-9, 'every trial cost, divided by the three solved tickets');
        assert.deepStrictEqual(row.ran_models, [{ model: 'deepseek-flash', runs: 3 }], 'stored runs say which model ran');
        assert.strictEqual(row.ran_n, 3);
        assert.strictEqual(row.per_ticket.find((x) => x.task_id === 'alpha').pass_at_k, true);
        assert.strictEqual(row.per_ticket.find((x) => x.task_id === 'delta').pass_at_k, false);
        const alias = await t.get(`/api/v1/rankings?benchmark=${encodeURIComponent(benchmark)}&metric=pass_k`, { bearer: writer });
        assert.strictEqual(alias.status, 200, alias.text);
        assert.strictEqual(alias.json().rankings.metric, 'tickets');
        const other = await t.get(`/api/v1/rankings?benchmark=${encodeURIComponent(benchmark)}&metric=tickets&effort=low`, { bearer: writer });
        assert.strictEqual(other.status, 200, other.text);
        assert.strictEqual(other.json().rankings.entries.length, 1, 'the low-effort group is its own row');
        assert.strictEqual(other.json().rankings.entries[0].k, 1);
        assert.strictEqual(other.json().rankings.entries[0].insufficient_trials, true, 'one trial is not a gate result');
        const wrong = await t.get(`/api/v1/rankings?benchmark=${encodeURIComponent(benchmark)}&metric=sideways`, { bearer: writer });
        assert.strictEqual(wrong.status, 400, wrong.text);
    });

    await check('the failed-attempt mark is stored with each task, so the ranking counts failed attempts from the database', async () => {
        const definition = tickets.benchmarkDefinition(kitchen({ tickets: [ticketDoc('alpha'), ticketDoc('beta')] }));
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: definition });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        const benchmark = `${id}@${frozen.json().version.version}`;
        const trial = (model, tasks) => ({
            benchmark, model, provider: 'deepseek', route: { requested: model, effort: 'high' },
            harness: { name: 'openvibe-codes', version: '0.4.0' }, settings: { effort: 'high' },
            executor: { kind: 'codes', id: 'test' }, session: 'failed-mark-test',
            tasks: tasks.map(([task_id, score, failed]) => ({ task_id, score, cost_usd: failed ? null : 0.001, ms: failed ? null : 100, tokens: failed ? null : 10, artifacts: [], ...(failed == null ? {} : { failed }) })),
            score: 50, cost_usd: null, ms: null, tokens: null,
        });
        // Three marked trials: beta crashed in the second and timed out in the third.
        const marked = [
            trial('deepseek-flash', [['alpha', 100, false], ['beta', 100, false]]),
            trial('deepseek-flash', [['alpha', 100, false], ['beta', 0, true]]),
            trial('deepseek-flash', [['alpha', 0, false], ['beta', 0, true]]),
        ];
        let readBack = null;
        for (const body of marked) {
            const made = await t.get('/api/v1/runs', { bearer: writer, json: body });
            assert.strictEqual(made.status, 201, made.text);
            readBack = made.json().run.id;
        }
        const one = await t.get(`/api/v1/runs/${readBack}`, { bearer: writer });
        assert.strictEqual(one.status, 200, one.text);
        assert.deepStrictEqual(one.json().run.tasks.map((x) => x.failed), [false, true], 'the run reads back with its marks');
        assert.strictEqual(one.json().run.document.tasks[1].failed, undefined, 'the bench.run document keeps its published shape');
        // A model whose runs never said: no count, not a false 0.
        for (let i = 0; i < 3; i++) {
            const made = await t.get('/api/v1/runs', { bearer: writer, json: trial('local', [['alpha', 100], ['beta', 0]]) });
            assert.strictEqual(made.status, 201, made.text);
        }
        const read = await t.get('/api/v1/rankings?' + new URLSearchParams({ benchmark, metric: 'tickets', effort: 'high' }), { bearer: writer });
        assert.strictEqual(read.status, 200, read.text);
        const { entries } = read.json().rankings;
        const flash = entries.find((e) => e.model === 'deepseek-flash');
        assert.strictEqual(flash.failed_attempts, 2, 'two stored attempts failed');
        assert.strictEqual(flash.task_trials, 6);
        assert.strictEqual(entries.find((e) => e.model === 'local').failed_attempts, null, 'unmarked runs give no count');

        for (const [task, why] of [[{ task_id: 'alpha', score: 0, failed: 'yes', artifacts: [] }, 'a mark is a boolean'],
            [{ task_id: 'alpha', score: 100, failed: true, artifacts: [] }, 'a failed attempt is never solved']]) {
            const refused = await t.get('/api/v1/runs', { bearer: writer, json: { ...trial('deepseek-flash', []), tasks: [task] } });
            assert.strictEqual(refused.status, 400, `${why}: ${refused.text}`);
            assert.match(refused.text, /failed/);
        }
    });

    await check('an id made in the same millisecond as another cannot be worked out from it: an unlisted benchmark stays unreachable', async () => {
        // An unlisted benchmark opens to anyone who has its id, so no id may be derived from another one: a person who
        // sees their own id must not be able to compute the next person's, made in the same millisecond.
        const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
        const next = (id) => {
            const [prefix, body] = id.split('_');
            const c = body.split('');
            for (let i = c.length - 1; i >= 10; i--) {
                const d = crockford.indexOf(c[i]);
                if (d < 31) { c[i] = crockford[d + 1]; return prefix + '_' + c.join(''); }
                c[i] = crockford[0];
            }
            return null;
        };
        const instant = Date.now();
        const stuck = createRegistry(createStore(t.store.db, { now: () => instant }), { log: { log() {}, info() {}, warn() {}, error() {} } });
        const made = [];
        for (let i = 0; i < 10; i++) {
            const out = await stuck.createBenchmark({ owner: `usr_${i}`, subject: `usr_${i}`, title: `Benchmark ${i}`, kind: 'codes.ticket', visibility: 'unlisted' });
            assert.ok(out.ok, JSON.stringify(out));
            made.push(out.benchmark.id);
        }
        assert.ok(made.every((id, i) => i === 0 || id !== next(made[i - 1])), 'no unlisted benchmark id is one step after the one made before it: ' + made.join(' '));
        const ids = createStore(null, { now: () => instant });
        const many = Array.from({ length: 200 }, () => ids.newId('bmk'));
        assert.ok(many.every((id, i) => i === 0 || id !== next(many[i - 1])), 'no id is the successor of the one before it');
        assert.strictEqual(new Set(many).size, many.length, 'and every id is distinct');
    });

    await check('a run reads back its tasks in the order it sent them, even when every task is written in the same millisecond', async () => {
        const names = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'];
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: tickets.benchmarkDefinition(kitchen({ tickets: names.map((n) => ticketDoc(n)) })) });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        // A clock that never moves: every task of the run gets the same created_at, so only the ids decide the order.
        const instant = Date.now();
        const stuck = createRegistry(createStore(t.store.db, { now: () => instant }), { log: { log() {}, info() {}, warn() {}, error() {} } });
        const sent = [...names].reverse();
        const out = await stuck.publishRun({
            benchmark: `${id}@${frozen.json().version.version}`, model: 'deepseek-flash', provider: 'deepseek',
            route: { requested: 'deepseek-flash', effort: 'high' }, harness: { name: 'openvibe-codes', version: '0.4.0' },
            settings: { effort: 'high' }, executor: { kind: 'codes', id: 'test' }, session: 'task-order-test',
            tasks: sent.map((task_id, i) => ({ task_id, score: i % 2 ? 0 : 100, cost_usd: 0.001, ms: 100, tokens: 10, artifacts: [], failed: i % 3 === 0 })),
            score: 50, cost_usd: null, ms: null, tokens: null,
        }, { provenance: 'verified', subject: 'svc:codes' });
        assert.ok(out.ok, JSON.stringify(out));
        const one = await t.get(`/api/v1/runs/${out.run.id}`, { bearer: writer });
        assert.strictEqual(one.status, 200, one.text);
        assert.deepStrictEqual(one.json().run.tasks.map((x) => x.task_id), sent, 'the tasks come back in the order they were sent');
        assert.deepStrictEqual(one.json().run.tasks.map((x) => x.failed), sent.map((_, i) => i % 3 === 0), 'each mark stays with its own task');
    });

    // Shared by the two checks below: a frozen two-ticket benchmark and a trial body on it.
    async function markedBenchmark() {
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: tickets.benchmarkDefinition(kitchen({ tickets: [ticketDoc('alpha'), ticketDoc('beta')] })) });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        const benchmark = `${id}@${frozen.json().version.version}`;
        const trial = (model, tasks) => ({
            benchmark, model, provider: 'deepseek', route: { requested: model, effort: 'high' },
            harness: { name: 'openvibe-codes', version: '0.4.0' }, settings: { effort: 'high' },
            executor: { kind: 'codes', id: 'test' }, session: 'failed-mark-test', tasks,
            score: 50, cost_usd: null, ms: null, tokens: null,
        });
        return { benchmark, trial };
    }

    await check('tickets::stored-failed-without-score: a stored failed attempt with no score counts as failed and unsolved', async () => {
        const { benchmark, trial } = await markedBenchmark();
        // beta crashed before grading in two of three trials: the publisher confirms the failure but has no score.
        const crashed = { task_id: 'beta', score: null, cost_usd: null, ms: null, tokens: null, artifacts: [], failed: true };
        const finished = (task_id, score) => ({ task_id, score, cost_usd: 0.001, ms: 100, tokens: 10, artifacts: [], failed: false });
        for (const tasks of [[finished('alpha', 100), finished('beta', 100)], [finished('alpha', 100), crashed], [finished('alpha', 100), crashed]]) {
            const made = await t.get('/api/v1/runs', { bearer: writer, json: trial('deepseek-flash', tasks) });
            assert.strictEqual(made.status, 201, made.text);
            const back = await t.get(`/api/v1/runs/${made.json().run.id}`, { bearer: writer });
            assert.strictEqual(back.json().run.tasks.find((x) => x.task_id === 'beta').failed, tasks[1].failed, 'the mark reads back');
        }
        const read = await t.get('/api/v1/rankings?' + new URLSearchParams({ benchmark, metric: 'tickets', effort: 'high' }), { bearer: writer });
        assert.strictEqual(read.status, 200, read.text);
        const flash = read.json().rankings.entries.find((e) => e.model === 'deepseek-flash');
        assert.strictEqual(flash.failed_attempts, 2, 'both confirmed failures count though neither has a score');
        assert.strictEqual(flash.task_trials, 6, 'a confirmed failure is a trial');
        assert.strictEqual(flash.pass_at_1, 4 / 6, 'and it did not solve the ticket');
        assert.strictEqual(flash.pass_at_k, 0.5, 'beta did not pass every trial');
        const beta = flash.per_ticket.find((x) => x.task_id === 'beta');
        assert.deepStrictEqual([beta.trials, beta.passes], [3, 1]);
        // Without the mark a null score still says nothing: not a trial, not a failure.
        const scored = tickets.scoreRuns([{ id: 'r1', model: 'm', settings: {}, created_at: '2026-12-22T00:00:00Z' }],
            new Map([['r1', [{ task_id: 'alpha', score: null }, { task_id: 'beta', score: null, failed: false }, { task_id: 'gamma', score: 100, failed: false }]]]));
        assert.deepStrictEqual([scored.entries[0].task_trials, scored.entries[0].failed_attempts], [1, 0]);
    });

    await check('tickets::failed-null-vs-absent: an explicit failed: null is refused; leaving it out is accepted as not recorded', async () => {
        const base = { id: 'brn_00000000000000000000000000', benchmark: 'bmk_00000000000000000000000000@1', model: 'm', provider: 'p', route: {}, harness: { name: 'h', version: '1' },
            settings: {}, executor: { kind: 'codes' }, provenance: 'submitted', tasks: [] };
        const task = (extra) => ({ ...base, tasks: [{ task_id: 'alpha', score: 0, artifacts: [], ...extra }] });
        const refused = require('../server/bench/validate').validateRun(task({ failed: null }));
        assert.strictEqual(refused.valid, false, 'null is not a mark');
        assert.ok(refused.errors.some((e) => e.path === '/tasks/0/failed'), JSON.stringify(refused.errors));
        assert.strictEqual(require('../server/bench/validate').validateRun(task({})).valid, true, 'absent is not recorded, and allowed');
        const { benchmark, trial } = await markedBenchmark();
        const viaApi = await t.get('/api/v1/runs', { bearer: writer, json: trial('deepseek-flash', [{ task_id: 'alpha', score: 0, artifacts: [], failed: null }]) });
        assert.strictEqual(viaApi.status, 400, viaApi.text);
        assert.match(viaApi.text, /failed/);
        const absent = await t.get('/api/v1/runs', { bearer: writer, json: trial('deepseek-flash', [{ task_id: 'alpha', score: 0, artifacts: [] }]) });
        assert.strictEqual(absent.status, 201, absent.text);
        assert.strictEqual('failed' in absent.json().run.tasks[0], false, 'an omitted mark reads back as not recorded');
    });

    await check('mounted publish, run readback and ranked gates retain unknown, zero, tiny and exact decimal costs', async () => {
        const definition = tickets.benchmarkDefinition(kitchen({ tickets: [ticketDoc('alpha')] }));
        const made = await t.get('/api/v1/benchmarks', { bearer: writer, json: definition });
        assert.equal(made.status, 201, made.text);
        const id = made.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: writer, json: {} });
        assert.equal(frozen.status, 201, frozen.text);
        const benchmark = id + '@' + frozen.json().version.version;
        const cases = [
            ['unknown', [null, 0, 1e-8], null, 0, false],
            ['zero', [0, 0, 0], '0', 0, true],
            ['tiny', [1e-8, 1e-8, 1e-8], '0.00000003', 3e-8, true],
            ['equality', [0.1, 0.1, 0.1], '0.3', 0.3, true],
            ['residual', [1, 0, 0], '1.00000000000000000001', 1, false,
                String(tickets.usdAtoms(1) + tickets.usdAtoms(1e-20))],
        ];
        for (const [model, values, exact, cap, passes, atoms] of cases) {
            for (const [trial, cost_usd] of values.entries()) {
                const extra = trial === 0 && atoms ? { cost_usd_atoms: atoms } : {};
                const run = { benchmark, model, provider: 'fixture', harness: { name: 'codes', version: '1' },
                    settings: { effort: 'high' }, executor: { kind: 'codes', id: 'fixture' },
                    score: 100, cost_usd, ...extra, tasks: [{ task_id: 'alpha', score: 100, cost_usd, artifacts: [], ...extra }] };
                const saved = await t.get('/api/v1/runs', { bearer: writer, json: run });
                assert.equal(saved.status, 201, saved.text);
                const reply = saved.json().run;
                assert.equal(reply.cost_usd, cost_usd);
                assert.equal(reply.tasks[0].cost_usd, cost_usd);
                const read = await t.get('/api/v1/runs/' + reply.id, { bearer: writer });
                assert.equal(read.status, 200, read.text);
                assert.equal(read.json().run.cost_usd, cost_usd);
                assert.equal(read.json().run.tasks[0].cost_usd, cost_usd);
            }
        }
        const ranked = await t.get('/api/v1/rankings?' + new URLSearchParams({ benchmark, metric: 'tickets', effort: 'high' }), { bearer: writer });
        assert.equal(ranked.status, 200, ranked.text);
        const { entries } = ranked.json().rankings;
        for (const [model, , exact, cap, passes] of cases) {
            const row = entries.find((e) => e.model === model);
            assert.ok(row, model);
            assert.equal(row.cost_usd_exact, exact, model);
            assert.equal(row.cost_usd, exact == null ? null : Number(exact), model);
            assert.equal(row.per_ticket[0].cost_usd, row.cost_usd, model);
            assert.equal(tickets.evaluateGate([row], { max_cost_per_solved: cap }).ok, passes, model);
            if (model === 'tiny') assert.equal(tickets.evaluateGate([row], { max_cost_per_solved: 0 }).ok, false);
        }
    });

    await check('since-mid-session: a cutoff inside a session does not make its first kept repeat the cold trial', async () => {
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: tickets.benchmarkDefinition(kitchen({ suite: 'midnight-suite', tickets: [ticketDoc('alpha')] })) });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        const benchmark = `${id}@${frozen.json().version.version}`;
        // Session "across" starts cold before midnight on the first of the month and repeats after it; session
        // "inside" runs wholly after it. Each publish is stored at its own instant.
        const trialsAt = [
            ['across', '2026-12-31T23:59:50Z', 10000], ['across', '2027-01-01T00:00:10Z', 1000],
            ['across', '2027-01-01T00:00:20Z', 1000], ['across', '2027-01-01T00:00:30Z', 1000],
            ['inside', '2027-01-02T00:00:10Z', 20000], ['inside', '2027-01-02T00:00:20Z', 2000], ['inside', '2027-01-02T00:00:30Z', 2000],
        ];
        for (const [session, at, ms] of trialsAt) {
            const reg = createRegistry(createStore(t.store.db, { now: () => Date.parse(at) }), { log: { log() {}, info() {}, warn() {}, error() {} } });
            const out = await reg.publishRun({
                benchmark, model: 'deepseek-flash', provider: 'deepseek', route: { requested: 'deepseek-flash', effort: 'high' },
                harness: { name: 'openvibe-codes', version: '0.4.0' }, settings: { effort: 'high' }, executor: { kind: 'codes', id: 'test' },
                session, tasks: [{ task_id: 'alpha', score: 100, cost_usd: 0.001, ms, tokens: 1, artifacts: [], failed: false }],
                score: 100, cost_usd: 0.001, ms, tokens: 1,
            }, { provenance: 'verified', subject: 'svc:codes' });
            assert.ok(out.ok, JSON.stringify(out));
        }
        const read = async (since) => {
            const q = { benchmark, metric: 'tickets', effort: 'high', ...(since ? { since } : {}) };
            const r = await t.get('/api/v1/rankings?' + new URLSearchParams(q), { bearer: writer });
            assert.strictEqual(r.status, 200, r.text);
            return r.json().rankings.entries[0];
        };
        const all = await read(null);
        assert.deepStrictEqual([all.latency.cold.n, all.latency.warm.n], [2, 5], 'all time: each session has its own cold start');
        const fresh = await read('2027-01');
        assert.strictEqual(fresh.k, 6, 'the cutoff still leaves the six repeats in the counts');
        assert.deepStrictEqual(fresh.latency.cold, { n: 1, unmeasured: 0, median: null, q1: null, q3: null, iqr: null },
            'only the session that started inside the window has a cold trial; the other one started before it');
        assert.deepStrictEqual(fresh.latency.warm, { n: 5, unmeasured: 0, median: 1000, q1: 1000, q3: 2000, iqr: 1000 });
    });

    /** A frozen ticket benchmark from a suite; `dates` puts an added_on on tickets by id. Returns `id@version`. */
    async function frozenSuite(suite, dates = {}) {
        const def = tickets.benchmarkDefinition(suite);
        def.tasks = def.tasks.map((task) => (dates[task.id] ? { ...task, added_on: dates[task.id] } : task));
        const created = await t.get('/api/v1/benchmarks', { bearer: writer, json: def });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.json().benchmark.id;
        const frozen = await t.get(`/api/v1/benchmarks/${id}/versions`, { bearer: writer, json: {} });
        assert.strictEqual(frozen.status, 201, frozen.text);
        return `${id}@${frozen.json().version.version}`;
    }
    /** Publishes one verified ticket run stored at `at`. */
    async function publishAt(benchmark, at, session, tasks) {
        const reg = createRegistry(createStore(t.store.db, { now: () => Date.parse(at) }), { log: { log() {}, info() {}, warn() {}, error() {} } });
        const sum = (f) => tasks.reduce((n, x) => (n == null || x[f] == null ? null : n + x[f]), 0);
        const out = await reg.publishRun({
            benchmark, model: 'deepseek-flash', provider: 'deepseek', route: { requested: 'deepseek-flash', effort: 'high' },
            harness: { name: 'openvibe-codes', version: '0.4.0' }, settings: { effort: 'high' }, executor: { kind: 'codes', id: 'test' },
            session, tasks: tasks.map((x) => ({ artifacts: [], tokens: 1, ...x })),
            score: 100, cost_usd: sum('cost_usd'), ms: sum('ms'), tokens: tasks.length,
        }, { provenance: 'verified', subject: 'svc:codes' });
        assert.ok(out.ok, JSON.stringify(out));
    }
    async function ticketRow(benchmark, since) {
        const q = { benchmark, metric: 'tickets', effort: 'high', ...(since ? { since } : {}) };
        const r = await t.get('/api/v1/rankings?' + new URLSearchParams(q), { bearer: writer });
        assert.strictEqual(r.status, 200, r.text);
        return r.json().rankings;
    }

    await check('since-prior-not-a-trial: a pre-cutoff task the scorer does not count does not make a later trial warm', async () => {
        const benchmark = await frozenSuite(kitchen({ suite: 'prior-null-suite', tickets: [ticketDoc('alpha')] }));
        // Session "blank" stored a task before the cutoff with no score and no failure mark: no trial, all time or not.
        // Session "crashed" stored a confirmed failed attempt before it: a trial, so its later trials stay warm.
        await publishAt(benchmark, '2026-12-31T23:59:40Z', 'blank', [{ task_id: 'alpha', score: null, cost_usd: 0.001, ms: 500 }]);
        await publishAt(benchmark, '2026-12-31T23:59:50Z', 'crashed', [{ task_id: 'alpha', score: null, failed: true, cost_usd: 0.001, ms: 500 }]);
        for (const [session, at, ms] of [
            ['blank', '2027-01-01T00:00:10Z', 10000], ['blank', '2027-01-01T00:00:20Z', 1000], ['blank', '2027-01-01T00:00:30Z', 1000],
            ['crashed', '2027-01-01T00:00:40Z', 2000], ['crashed', '2027-01-01T00:00:50Z', 2000],
        ]) await publishAt(benchmark, at, session, [{ task_id: 'alpha', score: 100, cost_usd: 0.001, ms, failed: false }]);
        const all = (await ticketRow(benchmark)).entries[0];
        assert.deepStrictEqual([all.latency.cold.n, all.latency.warm.n], [2, 4], 'all time: the blank row is no trial, the crash is the cold one');
        const fresh = (await ticketRow(benchmark, '2027-01')).entries[0];
        assert.strictEqual(fresh.k, 5);
        assert.strictEqual(fresh.latency.cold.n, 1, 'the blank session still starts cold inside the window');
        assert.deepStrictEqual(fresh.latency.warm, { n: 4, unmeasured: 0, median: 1500, q1: 1000, q3: 2000, iqr: 1000 },
            'its 10 s first trial is not read as warm; the crashed session has no cold trial inside the window');
    });

    await check('since-dated-tickets: a monthly set over dated tickets scores only the tickets added in that month', async () => {
        const benchmark = await frozenSuite(kitchen({ suite: 'dated-suite', tickets: [ticketDoc('alpha'), ticketDoc('beta')] }),
            { alpha: '2025-01-10', beta: '2027-01-05' });
        // The old ticket fails at a high cost; the fresh one passes cheaply. One more run carries only the old ticket.
        for (const at of ['2026-11-01T00:00:10Z', '2026-11-01T00:00:20Z', '2026-11-01T00:00:30Z']) {
            await publishAt(benchmark, at, 'dated', [
                { task_id: 'alpha', score: 0, cost_usd: 0.5, ms: 9000, failed: false },
                { task_id: 'beta', score: 100, cost_usd: 0.001, ms: 1000, failed: false },
            ]);
        }
        await publishAt(benchmark, '2026-11-01T00:00:40Z', 'dated', [{ task_id: 'alpha', score: 0, cost_usd: 0.5, ms: 9000, failed: false }]);
        const all = (await ticketRow(benchmark)).entries[0];
        assert.deepStrictEqual([all.tickets, all.runs], [2, 4], 'all time: both tickets, every run');
        const fresh = await ticketRow(benchmark, '2027-01');
        const row = fresh.entries[0];
        assert.deepStrictEqual([row.tickets, row.runs, row.k, row.pass_at_1, row.pass_at_k], [1, 3, 3, 1, 1], 'only the fresh ticket, in the runs that ran it');
        assert.strictEqual(row.cost_usd_exact, '0.003', 'the cost is the fresh ticket\'s, not the whole run\'s');
        assert.strictEqual(row.ms, 3000);
        assert.strictEqual(row.tokens, 3);
        assert.deepStrictEqual(fresh.since, { month: '2027-01', label: 'January 2027', basis: 'tasks' }, 'the reply says it scored tasks');
    });

    await check('since-dated-attribution: a monthly set reads model evidence only from the tickets it scores', async () => {
        const benchmark = await frozenSuite(kitchen({ suite: 'dated-attribution-suite', tickets: [ticketDoc('alpha'), ticketDoc('beta')] }),
            { alpha: '2025-01-10', beta: '2027-01-05' });
        const ev = (task_id, status, model) => ({ task_id, requested: 'deepseek-flash', expected: 'deepseek-flash', actual_models: [model], status });
        // Stored as the runner stores it: the run-level flags cover every ticket, task_models says which one fell back.
        const publish = async (benchmarkRef, at, route, alpha, beta) => {
            const reg = createRegistry(createStore(t.store.db, { now: () => Date.parse(at) }), { log: { log() {}, info() {}, warn() {}, error() {} } });
            const out = await reg.publishRun({
                benchmark: benchmarkRef, model: 'deepseek-flash', provider: 'deepseek', route: { requested: 'deepseek-flash', effort: 'high', ...route },
                harness: { name: 'openvibe-codes', version: '0.4.0' }, settings: { effort: 'high' }, executor: { kind: 'codes', id: 'test' },
                session: 'attr', tasks: [
                    { task_id: 'alpha', score: alpha, cost_usd: 0.001, ms: 1000, tokens: 1, artifacts: [], failed: false },
                    { task_id: 'beta', score: beta, cost_usd: 0.001, ms: 1000, tokens: 1, artifacts: [], failed: false },
                ], score: (alpha + beta) / 2, cost_usd: 0.002, ms: 2000, tokens: 2,
            }, { provenance: 'verified', subject: 'svc:codes' });
            assert.ok(out.ok, JSON.stringify(out));
        };
        // The old ticket fell back to another model in every run; the fresh one ran on the requested model each time.
        for (const at of ['2027-01-06T00:00:10Z', '2027-01-06T00:00:20Z', '2027-01-06T00:00:30Z']) {
            await publish(benchmark, at, { ran: null, models_verified: false,
                task_models: [ev('alpha', 'fallback', 'deepseek-pro'), ev('beta', 'verified', 'deepseek-flash')] }, 0, 100);
        }
        const all = (await ticketRow(benchmark)).entries[0];
        assert.strictEqual(all.model_attribution_failures, 3, 'all time: the fallback on the old ticket still counts');
        const fresh = (await ticketRow(benchmark, '2027-01')).entries[0];
        assert.deepStrictEqual([fresh.tickets, fresh.k, fresh.pass_at_1], [1, 3, 1]);
        assert.strictEqual(fresh.model_attribution_failures, undefined, 'a fallback only on a left-out ticket is not the scored tickets\' failure');
        assert.deepStrictEqual([fresh.ran_models, fresh.ran_n], [[{ model: 'deepseek-flash', runs: 3 }], 3]);
        const gate = tickets.evaluateGate([fresh], { min_pass_at_1: 0.5 });
        assert.strictEqual(gate.verdicts[0].verdict, 'pass', JSON.stringify(gate.verdicts[0].reasons));

        // A fallback on the fresh ticket still fails it, and a run stored without per-ticket evidence keeps its own flag.
        const other = await frozenSuite(kitchen({ suite: 'dated-attribution-mixed', tickets: [ticketDoc('alpha'), ticketDoc('beta')] }),
            { alpha: '2025-01-10', beta: '2027-01-05' });
        await publish(other, '2027-01-06T00:01:10Z', { ran: null, models_verified: false,
            task_models: [ev('alpha', 'verified', 'deepseek-flash'), ev('beta', 'fallback', 'deepseek-pro')] }, 100, 100);
        await publish(other, '2027-01-06T00:01:20Z', { ran: null, models_verified: false }, 100, 100);
        await publish(other, '2027-01-06T00:01:30Z', { ran: null, models_verified: false,
            task_models: [ev('alpha', 'fallback', 'deepseek-pro')] }, 100, 100);
        const mixed = (await ticketRow(other, '2027-01')).entries[0];
        assert.strictEqual(mixed.model_attribution_failures, 3, 'a fresh-ticket fallback, a run with no task_models and one missing the fresh ticket all stay unverified');
        assert.strictEqual(tickets.evaluateGate([mixed], { min_pass_at_1: 0.5 }).verdicts[0].verdict, 'fail');
        assert.deepStrictEqual([mixed.ran_models, mixed.ran_n], [[{ model: 'deepseek-pro', runs: 1 }], 1],
            'only the fresh ticket\'s fallback names a model: the run with evidence for the old ticket alone names none');

        // Evidence only for the left-out ticket: its fallback model never answered a scored ticket, whether the run
        // names it in `ran` or only in that ticket's entry, so no run is credited to it and the failure stands.
        const leftOnly = await frozenSuite(kitchen({ suite: 'dated-attribution-left-only', tickets: [ticketDoc('alpha'), ticketDoc('beta')] }),
            { alpha: '2025-01-10', beta: '2027-01-05' });
        for (const [at, ran] of [['2027-01-06T00:02:10Z', 'deepseek-pro'], ['2027-01-06T00:02:20Z', null], ['2027-01-06T00:02:30Z', 'deepseek-pro']]) {
            await publish(leftOnly, at, { ran, models_verified: false, task_models: [ev('alpha', 'fallback', 'deepseek-pro')] }, 0, 100);
        }
        const left = (await ticketRow(leftOnly, '2027-01')).entries[0];
        assert.deepStrictEqual([left.ran_models, left.ran_n], [[], 0], 'no scored ticket said which model ran');
        assert.strictEqual(left.model_attribution_failures, 3);
        assert.strictEqual(tickets.evaluateGate([left], { min_pass_at_1: 0.5 }).verdicts[0].verdict, 'fail');

        // A `verified` mark that names no model is no evidence: it does not clear the run's failure.
        const unnamed = await frozenSuite(kitchen({ suite: 'dated-attribution-unnamed', tickets: [ticketDoc('alpha'), ticketDoc('beta')] }),
            { alpha: '2025-01-10', beta: '2027-01-05' });
        for (const at of ['2027-01-06T00:03:10Z', '2027-01-06T00:03:20Z', '2027-01-06T00:03:30Z']) {
            await publish(unnamed, at, { ran: null, models_verified: false,
                task_models: [ev('alpha', 'fallback', 'deepseek-pro'), { ...ev('beta', 'verified', 'deepseek-flash'), actual_models: [] }] }, 0, 100);
        }
        const blank = (await ticketRow(unnamed, '2027-01')).entries[0];
        assert.strictEqual(blank.model_attribution_failures, 3, 'an empty actual_models does not verify the fresh ticket');
        assert.deepStrictEqual([blank.ran_models, blank.ran_n], [[], 0]);
        assert.strictEqual(tickets.evaluateGate([blank], { min_pass_at_1: 0.5 }).verdicts[0].verdict, 'fail');
    });

    await check('the gate verdicts pass, fail and insufficient rows by caller-set thresholds', async () => {
        const row = (over = {}) => ({ model: 'local', effort: 'high', k: 3, pass_at_1: 0.9, pass_at_k: 0.8, cost_per_solved: 0.01, insufficient_trials: false, ...over });
        const th = { min_pass_at_1: 0.5, min_pass_at_k: 0.5, max_cost_per_solved: 0.05 };
        const pass = tickets.evaluateGate([row()], th);
        assert.strictEqual(pass.ok, true);
        assert.strictEqual(pass.verdicts[0].verdict, 'pass');
        assert.strictEqual(tickets.evaluateGate([row({ pass_at_k: 0.2 })], th).verdicts[0].verdict, 'fail');
        assert.strictEqual(tickets.evaluateGate([row({ pass_at_1: 0.2 })], th).ok, false);
        const ins = tickets.evaluateGate([row({ k: 1, insufficient_trials: true, pass_at_1: 1, pass_at_k: 1 })], th);
        assert.strictEqual(ins.verdicts[0].verdict, 'insufficient', 'a high score on too few trials is still not a gate result');
        assert.strictEqual(ins.ok, false);
        assert.strictEqual(tickets.evaluateGate([row({ cost_per_solved: null })], th).verdicts[0].verdict, 'fail', 'unmeasured cost is not free');
        assert.strictEqual(tickets.evaluateGate([row({ cost_per_solved: 99 })], { min_pass_at_1: 0.5 }).ok, true, 'no cost limit set, cost does not gate');
        assert.strictEqual(tickets.evaluateGate([], th).ok, false, 'no rows, no gate pass');
        assert.throws(() => tickets.evaluateGate([row()], {}), /at least one/, 'a gate with no bar is not a gate');
        assert.throws(() => tickets.evaluateGate([row()], { min_pass_at_1: 2 }), /min_pass_at_1/);
    });

    await check('the CLI gate passes a stub run that meets the bar and fails one that does not', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-gate-'));
        try {
            const suiteFile = path.join(dir, 'suite.json');
            fs.writeFileSync(suiteFile, JSON.stringify(kitchen()));
            const stub = path.join(dir, 'stub-executor.js');
            fs.writeFileSync(stub, "'use strict';let b='';process.stdin.on('data',d=>b+=d).on('end',()=>{const t=JSON.parse(b);process.stdout.write(JSON.stringify({passed:t.ticket.id!=='beta'||t.trial<3,model_evidence:{status:'verified',actual_models:['local']},cost_usd:0.001,ms:1,tokens:1})+'\\n');});\n");
            // alpha passes every trial, beta two of three: pass@1 5/6, pass^3 1/2, cost per solved $0.003.
            const run = (extra) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'ticket-suite.js'), '--run', '--suite', suiteFile, '--models', 'local', '--trials', '3', '--executor', `node ${JSON.stringify(stub)}`, '--out', path.join(dir, 'report.json'), ...extra], { encoding: 'utf8', timeout: 120000 });
            const okRun = run(['--gate-min-pass1', '0.5', '--gate-min-passk', '0.4', '--gate-max-cost', '0.01']);
            assert.strictEqual(okRun.status, 0, okRun.stdout + okRun.stderr);
            const report = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
            assert.strictEqual(report.gate.ok, true, JSON.stringify(report.gate));
            assert.strictEqual(report.gate.verdicts[0].verdict, 'pass');
            const badRun = run(['--gate-min-pass1', '0.9']);
            assert.strictEqual(badRun.status, 1, badRun.stdout + badRun.stderr);
            assert.match(badRun.stdout, /gate:/);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    await check('gate flags are validated before any trial: bare, empty, misspelled and = forms', async () => {
        assert.deepStrictEqual(cli.gateThresholds(cli.parseArgs(['--gate-min-pass1=0.5'])), { min_pass_at_1: 0.5 });
        assert.throws(() => cli.gateThresholds(cli.parseArgs(['--gate-min-pass1'])), /gate-min-pass1 needs a number/, 'a bare flag is not the number 1');
        assert.throws(() => cli.gateThresholds(cli.parseArgs(['--gate-min-pass1='])), /needs a number/, 'an empty value is not the number 0');
        assert.throws(() => cli.gateThresholds(cli.parseArgs(['--gate-min-pass', '0.5'])), /unknown gate flag/, 'a misspelled gate flag must not silently disable the gate');
        assert.throws(() => cli.gateThresholds(cli.parseArgs(['--gate-max-cost', 'abc'])), /needs a number/);
        assert.throws(() => cli.gateThresholds(cli.parseArgs(['--gate'])), /at least one/);
    });

    await check('unknown executor cost stays unknown, measured zero stays zero', async () => {
        const base = { suite: kitchen(), models: ['local'], trials: 3, effort: 'high', run: true };
        const noCost = await runner.runSuite({ ...base, execute: async ({ model }) => ({ model_evidence: { status: 'verified', actual_models: [model] }, passed: true, ms: 1, tokens: 1 }) });
        assert.strictEqual(noCost.runs[0].cost_usd, null, 'a missing cost is unknown, not free');
        assert.strictEqual(noCost.runs[0].tasks[0].cost_usd, null);
        assert.strictEqual(noCost.table[0].cost_per_solved, null);
        const zero = await runner.runSuite({ ...base, execute: async ({ model }) => ({ model_evidence: { status: 'verified', actual_models: [model] }, passed: true, cost_usd: 0, ms: 1, tokens: 1 }) });
        assert.strictEqual(zero.runs[0].cost_usd, 0, 'a measured zero stays zero');
        assert.strictEqual(zero.table[0].cost_per_solved, 0);
    });

    await check('an unmeasured trial keeps its time and tokens unknown, never an instant 0; a measured failure keeps its measure', async () => {
        const base = { suite: kitchen(), models: ['local'], trials: 3, effort: 'high', run: true };
        const verified = (model) => ({ status: 'verified', actual_models: [model] });
        const out = await runner.runSuite({ ...base, execute: async ({ model, ticket, trial }) => (
            trial === 1 ? { model_evidence: verified(model), passed: false, failed: true, cost_usd: null, ms: null, tokens: null }
                : trial === 2 && ticket.id === base.suite.tickets[0].id ? { model_evidence: verified(model), passed: false, failed: true, ms: 4000, tokens: 9 }
                    : { model_evidence: verified(model), passed: true, cost_usd: 0.001, ms: 5, tokens: 7 }) });
        assert.deepStrictEqual([out.runs[0].tasks[0].ms, out.runs[0].tasks[0].tokens], [null, null], 'a trial the executor did not time is not timed');
        assert.deepStrictEqual([out.runs[0].ms, out.runs[0].tokens], [null, null], 'a run with an unknown part has an unknown total');
        const n = out.runs[2].tasks.length;
        assert.deepStrictEqual([out.runs[1].tasks[0].ms, out.runs[1].tasks[0].tokens, out.runs[1].tasks[0].score], [4000, 9, 0], 'a measured failure keeps its measure and is not solved');
        assert.deepStrictEqual([out.runs[1].ms, out.runs[1].tokens], [4000 + 5 * (n - 1), 9 + 7 * (n - 1)]);
        assert.deepStrictEqual([out.runs[2].ms, out.runs[2].tokens], [5 * n, 7 * n]);
        assert.strictEqual(out.table[0].ms, null, 'the gate does not read an untimed attempt as an instant one');
        assert.strictEqual(out.table[0].ms_n, 2);
        const thrown = await runner.runSuite({ ...base, execute: async () => { throw new Error('executor gone'); } });
        assert.deepStrictEqual([thrown.runs[0].tasks[0].ms, thrown.runs[0].tasks[0].tokens, thrown.runs[0].ms], [null, null, null]);
    });

    await check('a published gate judges this session only, not historical runs on the benchmark', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-gate-publish-'));
        try {
            const suiteFile = path.join(dir, 'suite.json');
            fs.writeFileSync(suiteFile, JSON.stringify(kitchen()));
            const stub = path.join(dir, 'stub-all-pass.js');
            fs.writeFileSync(stub, "'use strict';let b='';process.stdin.on('data',d=>b+=d).on('end',()=>{JSON.parse(b);process.stdout.write(JSON.stringify({passed:true,model_evidence:{status:'verified',actual_models:['local']},cost_usd:0.001,ms:1,tokens:1})+'\\n');});\n");
            const writer2 = t.network.serviceToken({ sub: 'svc:codes', audience: 'openvibe.bench', cap: ['bench.benchmark.write', 'bench.run.publish'] });
            const cliScript = path.join(__dirname, '..', 'scripts', 'ticket-suite.js');
            // Async spawn: the server under test lives in this process, so a synchronous spawn would starve it.
            const spawnCli = (extra, outName) => new Promise((resolve) => {
                const ch = spawn(process.execPath, [cliScript, '--run', '--suite', suiteFile, '--models', 'local', '--trials', '3', '--executor', `node ${JSON.stringify(stub)}`, '--publish', t.base, '--token', writer2, '--out', path.join(dir, outName), ...extra]);
                let stdout = '', stderr = '';
                const timer = setTimeout(() => ch.kill('SIGKILL'), 180000);
                ch.stdout.on('data', (d) => { stdout += d; });
                ch.stderr.on('data', (d) => { stderr += d; });
                ch.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
                ch.on('error', (err) => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: String(err) }); });
            });
            const first = await spawnCli([], 'report1.json');
            assert.strictEqual(first.status, 0, first.stdout + first.stderr);
            const report1 = JSON.parse(fs.readFileSync(path.join(dir, 'report1.json'), 'utf8'));
            const benchmark = `${report1.benchmark.id}@${report1.benchmark.version}`;
            // The CLI sent each task's attempt mark, so the stored runs say none failed (0), not "not recorded" (null).
            const stored = await t.get('/api/v1/rankings?' + new URLSearchParams({ benchmark, metric: 'tickets', effort: 'high' }), { bearer: writer2 });
            assert.strictEqual(stored.status, 200, stored.text);
            assert.strictEqual(stored.json().rankings.entries.find((e) => e.model === 'local').failed_attempts, 0);
            const historical = {
                benchmark, model: 'deepseek-flash', provider: 'deepseek',
                route: { requested: 'deepseek-flash', ran: 'deepseek-flash', effort: 'high' },
                harness: { name: 'openvibe-codes', version: '0.4.0' }, settings: { effort: 'high' },
                executor: { kind: 'codes', id: 'test' }, session: 'historical-failure',
                tasks: [['alpha', 0], ['beta', 0]].map(([task_id, score]) => ({ task_id, score, cost_usd: 0.001, ms: 100, tokens: 10, artifacts: [] })),
                score: 0, cost_usd: 0.002, ms: 200, tokens: 20,
            };
            const made = await t.get('/api/v1/runs', { bearer: writer2, json: historical });
            assert.strictEqual(made.status, 201, made.text);
            const second = await spawnCli(['--benchmark', report1.benchmark.id, '--gate-min-pass1', '0.9'], 'report2.json');
            assert.strictEqual(second.status, 0, `this session passes; historical rows must not judge it: ${second.stdout} ${second.stderr}`);
            const report2 = JSON.parse(fs.readFileSync(path.join(dir, 'report2.json'), 'utf8'));
            assert.ok(report2.table.some((row) => row.model === 'deepseek-flash'), 'the matching historical table reads back from the real API');
            assert.strictEqual(report2.gate.ok, true, JSON.stringify(report2.gate));
            assert.deepStrictEqual(report2.gate.verdicts.map((v) => v.model), ['local'], 'only this session\'s model is judged');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    await check('blank, false and negative costs are unknown in the runner; measured zero stays zero', async () => {
        const base = { suite: kitchen(), models: ['local'], trials: 3, effort: 'high', run: true };
        for (const bad of ['', false, -1, '0.25']) {
            const out = await runner.runSuite({ ...base, execute: async ({ model }) => ({ model_evidence: { status: 'verified', actual_models: [model] }, passed: true, cost_usd: bad, ms: 1, tokens: 1 }) });
            assert.strictEqual(out.runs[0].cost_usd, null, `cost ${JSON.stringify(bad)} is unknown`);
            assert.strictEqual(out.table[0].cost_per_solved, null);
        }
        const zero = await runner.runSuite({ ...base, execute: async ({ model }) => ({ model_evidence: { status: 'verified', actual_models: [model] }, passed: true, cost_usd: 0, ms: 1, tokens: 1 }) });
        assert.strictEqual(zero.runs[0].cost_usd, 0);
        assert.strictEqual(zero.table[0].cost_per_solved, 0);
    });

    await check('the CLI requires an explicit --run and rejects unknown options before any trial', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-opts-'));
        try {
            const suiteFile = path.join(dir, 'suite.json');
            fs.writeFileSync(suiteFile, JSON.stringify(kitchen()));
            const counter = path.join(dir, 'calls.txt');
            const stub = path.join(dir, 'counting-stub.js');
            fs.writeFileSync(stub, `'use strict';const fs=require('fs');fs.appendFileSync(${JSON.stringify(counter)},'x');let b='';process.stdin.on('data',d=>b+=d).on('end',()=>{process.stdout.write(JSON.stringify({passed:true,cost_usd:0,ms:1,tokens:1})+'\\n');});\n`);
            const cliScript = path.join(__dirname, '..', 'scripts', 'ticket-suite.js');
            const runCli = (extra) => spawnSync(process.execPath, [cliScript, '--suite', suiteFile, '--models', 'local', '--trials', '3', '--executor', `node ${JSON.stringify(stub)}`, ...extra], { encoding: 'utf8', timeout: 60000 });
            for (const extra of [['--run=false'], ['--run=0'], ['--run=true'], ['--run', '--bogus'], ['--publsh', 'x']]) {
                const r = runCli(extra);
                assert.strictEqual(r.status, 1, `${extra.join(' ')}: ${r.stdout} ${r.stderr}`);
            }
            assert.ok(!fs.existsSync(counter), 'no trial started for any rejected invocation');
            const okRun = runCli(['--run']);
            assert.strictEqual(okRun.status, 0, okRun.stdout + okRun.stderr);
            assert.strictEqual(fs.readFileSync(counter, 'utf8').length, 6, 'a bare --run runs exactly the six trials');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    await check('stop', async () => { await t.close(); });

    done();
})();
