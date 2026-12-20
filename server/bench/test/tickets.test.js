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
            execute: ({ ticket, trial, model }) => ({ passed: ticket.id === 'alpha' || trial === 1, cost_usd: model === 'deepseek-flash' ? 0.001 : 0, ms: 5, tokens: 7, check_output: 'ok' }),
        });
        assert.strictEqual(out.ok, true);
        assert.strictEqual(out.runs.length, 3, 'one run per trial');
        assert.strictEqual(out.runs[0].settings.effort, 'high');
        assert.strictEqual(out.runs[0].provider, 'deepseek');
        assert.strictEqual(out.runs[0].tasks.length, 2);
        const row = out.table.find((e) => e.model === 'deepseek-flash' && e.effort === 'high');
        assert.ok(row, 'the table has the model and effort');
        assert.strictEqual(row.k, 3);
        assert.strictEqual(row.pass_at_1, 0.666667);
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
            fs.writeFileSync(stub, "'use strict';let b='';process.stdin.on('data',d=>b+=d).on('end',()=>{const t=JSON.parse(b);process.stdout.write(JSON.stringify({passed:t.ticket.id!=='beta'||t.trial<3,cost_usd:0.001,ms:1,tokens:1})+'\\n');});\n");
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
        const noCost = await runner.runSuite({ ...base, execute: async () => ({ passed: true, ms: 1, tokens: 1 }) });
        assert.strictEqual(noCost.runs[0].cost_usd, null, 'a missing cost is unknown, not free');
        assert.strictEqual(noCost.runs[0].tasks[0].cost_usd, null);
        assert.strictEqual(noCost.table[0].cost_per_solved, null);
        const zero = await runner.runSuite({ ...base, execute: async () => ({ passed: true, cost_usd: 0, ms: 1, tokens: 1 }) });
        assert.strictEqual(zero.runs[0].cost_usd, 0, 'a measured zero stays zero');
        assert.strictEqual(zero.table[0].cost_per_solved, 0);
    });

    await check('the executor passes the requested effort to Codes and reports unknown cost as unknown', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-executor-'));
        const prev = { codes: process.env.OPENVIBE_CODES_DIR, out: process.env.FAKE_RUN_OPTS, cost: process.env.FAKE_COST };
        try {
            fs.mkdirSync(path.join(dir, 'codes'), { recursive: true });
            const optsFile = path.join(dir, 'opts.json');
            fs.writeFileSync(path.join(dir, 'codes', 'harness.js'), `'use strict';const fs=require('fs');module.exports={createHarness:()=>({run:(opts)=>{fs.writeFileSync(process.env.FAKE_RUN_OPTS,JSON.stringify({effort:opts.effort??null}));const cost=process.env.FAKE_COST;const evs={missing:{type:'result',usage:{input_tokens:3}},blank:{type:'result',usage:{input_tokens:3},total_cost_usd:''},falsey:{type:'result',usage:{input_tokens:3},total_cost_usd:false},neg:{type:'result',usage:{input_tokens:3},total_cost_usd:-1},zero:{type:'result',usage:{input_tokens:3},total_cost_usd:0},zeroquiet:{type:'result',usage:{},total_cost_usd:0}};const ev=evs[cost]||{type:'result',usage:{input_tokens:3},total_cost_usd:Number(cost)};const gen=(async function*(){yield ev;})();gen.cancel=()=>{};return gen;}})};\n`);
            process.env.OPENVIBE_CODES_DIR = path.join(dir, 'codes');
            process.env.FAKE_RUN_OPTS = optsFile;
            const input = { model: 'deepseek-flash', effort: 'low', workspace: dir, ticket: kitchen().tickets[0] };
            process.env.FAKE_COST = 'missing';
            let r = await executor.runAgent(input, dir);
            assert.strictEqual(r.cost_usd, null, 'no measured cost is unknown, not $0');
            assert.strictEqual(JSON.parse(fs.readFileSync(optsFile, 'utf8')).effort, 'low', 'the requested effort reaches Codes');
            process.env.FAKE_COST = 'zero';
            r = await executor.runAgent(input, dir);
            assert.strictEqual(r.cost_usd, 0, 'a measured zero (with telemetry) stays zero');
            for (const bad of ['blank', 'falsey', 'neg', 'zeroquiet']) {
                process.env.FAKE_COST = bad;
                r = await executor.runAgent(input, dir);
                assert.strictEqual(r.cost_usd, null, `cost form ${bad} is unknown, not $0`);
            }
            process.env.FAKE_COST = '0.25';
            r = await executor.runAgent(input, dir);
            assert.strictEqual(r.cost_usd, 0.25);
        } finally {
            for (const [k, v] of [['OPENVIBE_CODES_DIR', prev.codes], ['FAKE_RUN_OPTS', prev.out], ['FAKE_COST', prev.cost]]) { if (v == null) delete process.env[k]; else process.env[k] = v; }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('a published gate judges this session only, not historical runs on the benchmark', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-gate-publish-'));
        try {
            const suiteFile = path.join(dir, 'suite.json');
            fs.writeFileSync(suiteFile, JSON.stringify(kitchen()));
            const stub = path.join(dir, 'stub-all-pass.js');
            fs.writeFileSync(stub, "'use strict';let b='';process.stdin.on('data',d=>b+=d).on('end',()=>{JSON.parse(b);process.stdout.write(JSON.stringify({passed:true,cost_usd:0.001,ms:1,tokens:1})+'\\n');});\n");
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
            assert.strictEqual(report2.gate.ok, true, JSON.stringify(report2.gate));
            assert.deepStrictEqual(report2.gate.verdicts.map((v) => v.model), ['local'], 'only this session\'s model is judged');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    await check('blank, false and negative costs are unknown in the runner; measured zero stays zero', async () => {
        const base = { suite: kitchen(), models: ['local'], trials: 3, effort: 'high', run: true };
        for (const bad of ['', false, -1, '0.25']) {
            const out = await runner.runSuite({ ...base, execute: async () => ({ passed: true, cost_usd: bad, ms: 1, tokens: 1 }) });
            assert.strictEqual(out.runs[0].cost_usd, null, `cost ${JSON.stringify(bad)} is unknown`);
            assert.strictEqual(out.table[0].cost_per_solved, null);
        }
        const zero = await runner.runSuite({ ...base, execute: async () => ({ passed: true, cost_usd: 0, ms: 1, tokens: 1 }) });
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

    await check('a rankings outage still saves the session verdict and report', async () => {
        const http = require('http');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-rankings-'));
        let published = 0;
        const stubServer = http.createServer((req, res) => {
            const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.method === 'POST' && req.url === '/api/v1/benchmarks') return send(201, { benchmark: { id: 'bmk_stub', latest_version: 'v1' } });
            if (req.method === 'POST' && req.url.startsWith('/api/v1/benchmarks/')) return send(201, { version: { version: 'v1' } });
            if (req.method === 'POST' && req.url === '/api/v1/runs') { let b = ''; req.on('data', (d) => { b += d; }).on('end', () => { published++; send(201, { run: { id: 'run' + published } }); }); return; }
            if (req.method === 'GET' && req.url.startsWith('/api/v1/rankings')) return send(503, { detail: 'rankings unavailable' });
            return send(404, { detail: 'not found ' + req.url });
        });
        await new Promise((r) => stubServer.listen(0, '127.0.0.1', r));
        try {
            const suiteFile = path.join(dir, 'suite.json');
            fs.writeFileSync(suiteFile, JSON.stringify(kitchen()));
            const stub = path.join(dir, 'stub-all-pass.js');
            fs.writeFileSync(stub, "'use strict';let b='';process.stdin.on('data',d=>b+=d).on('end',()=>{JSON.parse(b);process.stdout.write(JSON.stringify({passed:true,cost_usd:0.001,ms:1,tokens:1})+'\\n');});\n");
            const reportFile = path.join(dir, 'report.json');
            const cliScript = path.join(__dirname, '..', 'scripts', 'ticket-suite.js');
            const outcome = await new Promise((resolve) => {
                const ch = spawn(process.execPath, [cliScript, '--run', '--suite', suiteFile, '--models', 'local', '--trials', '3', '--executor', `node ${JSON.stringify(stub)}`, '--publish', `http://127.0.0.1:${stubServer.address().port}`, '--token', 'writer', '--out', reportFile, '--gate-min-pass1', '0.5']);
                let stdout = '', stderr = '';
                const timer = setTimeout(() => ch.kill('SIGKILL'), 120000);
                ch.stdout.on('data', (d) => { stdout += d; });
                ch.stderr.on('data', (d) => { stderr += d; });
                ch.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
                ch.on('error', (err) => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: String(err) }); });
            });
            assert.strictEqual(outcome.status, 0, outcome.stdout + outcome.stderr);
            assert.strictEqual(published, 3, 'all three runs published before the outage');
            const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
            assert.strictEqual(report.gate.ok, true, JSON.stringify(report.gate));
            assert.match(outcome.stdout, /gate: PASS/);
        } finally { stubServer.close(); fs.rmSync(dir, { recursive: true, force: true }); }
    });

    await check('stop', async () => { await t.close(); });

    done();
})();
