'use strict';

// The cost and CLI evidence path needs no benchmark DB or provider: an inert harness returns ordinary Responses,
// and a fixed local publisher exercises the complete CLI. The results API contract is also tested in tickets.test.js.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { test: check } = require('node:test');
const tickets = require('../server/bench/tickets');
const executor = require('../scripts/ticket-executor');
const { executeWith, gateThresholds, modelList, parseArgs } = require('../scripts/ticket-suite');
const { runSuite } = require('../server/bench/ticket-runner');

function kitchen() {
    return {
        format: tickets.FORMAT, suite: 'kitchen-suite', title: 'Kitchen suite', kind: 'codes.ticket', models: ['local'], trials: 3,
        tickets: [{
            id: 'alpha', goal: 'The example test passes.', check: { kind: 'command', value: 'node test/example.test.js' },
            budget: { tokens: 20000, turns: 10, active_minutes: 3 },
            fixture: { repo: 'https://github.com/OpenVibers/OpenVibe.Compare', ref: '0'.repeat(40), check_patch: 'diff --git a/test/x b/test/x\n', check_timeout_ms: 60000 },
            source: { repository: 'OpenVibers/OpenVibe.Compare', pull_request: 1, merge_commit: '0'.repeat(40) },
        }],
    };
}

check('the executor uses complete response receipts, not Codes’ estimated or partial total', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-executor-'));
    const previous = process.env.OPENVIBE_CODES_DIR;
    try {
        fs.writeFileSync(path.join(dir, 'harness.js'), `'use strict';module.exports={createHarness:({fetch})=>({run:(opts)=>(async function*(){
            const cell=JSON.parse(process.env.BENCH_COST_FIXTURE);
            if(fetch) for (const [i,path] of cell.paths.entries()) {
                try {
                    const url='http://127.0.0.1:8499'+path;
                    const response=i%2 ? await fetch(url,{method:'POST'}) : await fetch(new Request(url,{method:'POST'}));
                    await response.text();
                } catch { /* a reply can be retried or lost after dispatch */ }
            }
            yield {type:'result',result:opts.effort,num_turns:cell.turns,usage:{input_tokens:cell.tokens},total_cost_usd:cell.aggregate};
        })()})};`);
        process.env.OPENVIBE_CODES_DIR = dir;
        const input = { model: 'deepseek-flash', effort: 'low', workspace: dir, ticket: kitchen().tickets[0] };
        const completion = '/v1/chat/completions';
        const receipt = (cost_usd, fields = {}) => ({
            x_openvibe: { synthetic: false, cost_usd, attempts: [{ cost_usd }], ...fields },
            choices: [{ message: { content: 'ok' } }],
        });
        const cells = [
            ['no transport (older harness)', [], 0.25, null],
            ['missing price with tokens', [{}], 0, null],
            ['unmeasured positive estimate', [{}], 0.25, null],
            ['explicit zero without tokens', [receipt(0)], 0, 0, 0],
            ['explicit zero with tokens', [receipt(0)], 0, 0],
            ['unitemized routed cost', [receipt(0.25, { fallback_used: false, attempts: undefined })], 0.25, null],
            ['fallback without earlier cost', [receipt(0.25, { fallback_used: true, attempts: [{}, { cost_usd: 0.25 }] })], 0.25, null],
            ['fallback with only one attempt listed', [receipt(0.25, { fallback_used: true })], 0.25, null],
            ['itemized costs below reported spend', [receipt(0.25, { attempts: [{ cost_usd: 0 }] })], 0.25, null],
            ['missing attempt from usage count', [{ ...receipt(0.25), usage: { attempts: 2 } }], 0.25, null],
            ['synthetic completion', [receipt(0, { synthetic: true })], 0, null],
            ['unknown provenance', [receipt(0, { synthetic: undefined })], 0, null],
            ['synthetic attempt', [receipt(0, { attempts: [{ synthetic: true, cost_usd: 0 }] })], 0, null],
            ['both routed attempts measured', [receipt(0.25, { fallback_used: true, attempts: [{ cost_usd: 0.125 }, { cost_usd: 0.25 }] })], 0.25, 0.375],
            ['one paid receipt', [receipt(0.25)], 99, 0.25],
            ['two paid receipts', [receipt(0.25), receipt(0.125)], 0.25, 0.375],
            ['first receipt only', [receipt(0.25), {}], 0.25, null],
            ['final receipt only', [{}, receipt(0.25)], 0.25, null],
            ['only one dispatch observed for two turns', [receipt(0.25)], 0.25, null, 8, 2],
            ['two turns and a separately billed summary', [receipt(0.25), receipt(0.125), receipt(0)], 0.25, 0.375, 8, 2],
            ['missing summary receipt', [receipt(0.25), {}, receipt(0)], 0.25, null, 8, 2],
            ['lost response then retry', ['network', receipt(0.25)], 0.25, null],
            ['non-2xx then retry', ['http-error', receipt(0.25)], 0.25, null],
            ['malformed JSON then retry', ['invalid-json', receipt(0.25)], 0.25, null],
            ['invalid cost null', [receipt(null)], 0, null],
            ['invalid cost blank', [receipt('')], 0, null],
            ['invalid cost false', [receipt(false)], 0, null],
            ['invalid cost negative', [receipt(-1)], 0, null],
            ['invalid cost numeric string', [receipt('0.25')], 0, null],
            ['unrecognized transport is not a receipt', [receipt(0.25)], 0.25, null, 8, 1, ['/v1/other']],
        ];
        const mismatches = [];
        for (const [label, replies, aggregate, want, tokens = 8, turns = replies.length, paths = replies.map(() => completion)] of cells) {
            process.env.BENCH_COST_FIXTURE = JSON.stringify({ aggregate, tokens, turns, paths });
            let i = 0;
            const out = await executor.runAgent(input, dir, { fetch: async () => {
                const reply = replies[i++];
                if (reply === 'network') throw new Error('synthetic transport interruption');
                if (reply === 'http-error') return Response.json({ detail: 'fixture refused' }, { status: 503 });
                if (reply === 'invalid-json') return new Response('{', { status: 200 });
                return Response.json(reply);
            } });
            if (out.cost_usd !== want) mismatches.push([label, out.cost_usd, want]);
            assert.strictEqual(out.text, 'low', 'requested effort still reaches Codes');
            assert.strictEqual(out.tokens, tokens, 'tokens remain independent of measured cost');
            assert.strictEqual(out.turns, turns);
        }
        assert.deepStrictEqual(mismatches, []);
    } finally {
        if (previous == null) delete process.env.OPENVIBE_CODES_DIR;
        else process.env.OPENVIBE_CODES_DIR = previous;
        delete process.env.BENCH_COST_FIXTURE;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

check('executor failure or signal discards a passing stdout result and its cost', async () => {
    const outcomes = [];
    for (const ending of ['exit 7', 'kill -KILL $$', 'exit 0']) {
        const out = await executeWith(`cat >/dev/null; echo '{"passed":true,"cost_usd":0}'; ${ending}`, {});
        outcomes.push([out.passed, out.cost_usd]);
    }
    assert.deepStrictEqual(outcomes, [[false, null], [false, null], [true, 0]]);
});

check('gate compares positive sub-microdollar spend and both pass rates before rounding', async () => {
    const suite = kitchen();
    suite.tickets = ['alpha', 'beta', 'gamma'].map((id) => ({ ...suite.tickets[0], id }));
    const out = await runSuite({ suite, run: true, execute: ({ ticket }) => ({ passed: ticket.id !== 'gamma', cost_usd: 1e-8, model_evidence: { status: 'verified', actual_models: ['local'] } }) });
    const near = 0.6666669;
    const bars = [{ max_cost_per_solved: 0 }, { min_pass_at_1: near }, { min_pass_at_k: near }];
    assert.deepStrictEqual(bars.map((bar) => tickets.evaluateGate(out.table, bar).ok), [false, false, false]);
    assert.ok(out.runs.every((run) => run.cost_usd > 0));
    assert.strictEqual(tickets.evaluateGate(out.table, { min_pass_at_1: 2 / 3, min_pass_at_k: 2 / 3 }).ok, true);
});

check('publication and rankings failures preserve the completed local report and gate', async () => {
    const http = require('http');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-rankings-'));
    const reportFile = path.join(dir, 'report.json');
    let cell, attempts, rankingReads, beforeFirstPublish, postedIds;
    const stubServer = http.createServer((req, res) => {
        const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify(obj)); };
        if (req.method === 'POST' && req.url === '/api/v1/benchmarks') return send(201, { benchmark: { id: 'bmk_stub' } });
        if (req.method === 'POST' && req.url.startsWith('/api/v1/benchmarks/')) return send(201, { version: { version: 1 } });
        if (req.method === 'POST' && req.url === '/api/v1/runs') {
            let body = '';
            req.on('data', (part) => { body += part; });
            req.on('end', () => {
                attempts++;
                const posted = JSON.parse(body);
                const run = { ...posted, id: posted.id || 'run' + attempts };
                postedIds.push(run.id);
                assert.equal(posted.cost_usd_atoms, String(tickets.usdAtoms(0.001)));
                assert.equal(posted.tasks[0].cost_usd_atoms, posted.cost_usd_atoms);
                if (attempts === 1 && fs.existsSync(reportFile)) beforeFirstPublish = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
                if (attempts === cell.failAt) return send(503, { detail: 'publication unavailable' });
                if (attempts === cell.badAckAt) return send(201, { run: {} });
                if (attempts === cell.wrongAt) Object.assign(run, cell.change || { id: postedIds[0] });
                return send(201, { run });
            });
            return;
        }
        if (req.method === 'GET' && req.url.startsWith('/api/v1/rankings')) {
            rankingReads++;
            return send(cell.rankStatus || 200, cell.rankings);
        }
        return send(404, { detail: 'unknown fixture route' });
    });
    await new Promise((r) => stubServer.listen(0, '127.0.0.1', r));
    try {
        const suiteFile = path.join(dir, 'suite.json');
        fs.writeFileSync(suiteFile, JSON.stringify(kitchen()));
        const stub = `cat >/dev/null && echo '{"passed":true,"cost_usd":0.001,"model_evidence":{"status":"verified","actual_models":["local"]},"ms":1,"tokens":1}'`;
        const cliScript = path.join(__dirname, '..', 'scripts', 'ticket-suite.js');
        const injector = path.join(dir, 'write-fixture.js');
        fs.writeFileSync(injector, `const fs=require('node:fs');let count=0;const rename=fs.renameSync;
            fs.renameSync=(a,b)=>{if(b===process.env.REPORT_FILE && ++count===Number(process.env.FAIL_WRITE))
                throw Object.assign(new Error('fixture disk full'),{code:'ENOSPC'});return rename(a,b);};`);
        const spawnCli = (out = ['--out', reportFile]) => new Promise((resolve) => {
            const ch = spawn(process.execPath, ['--require', injector, cliScript, '--run', '--suite', suiteFile, '--models', 'local', '--trials', '3', '--executor', stub, '--publish', 'http://127.0.0.1:' + stubServer.address().port, '--token', 'writer', ...out, '--gate-min-pass1', '0.5'],
                { env: { ...process.env, REPORT_FILE: reportFile, FAIL_WRITE: String(cell?.failWrite || 0) } });
            let stdout = '', stderr = '';
            const timer = setTimeout(() => ch.kill('SIGKILL'), 30000);
            ch.stdout.on('data', (d) => { stdout += d; });
            ch.stderr.on('data', (d) => { stderr += d; });
            ch.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
            ch.on('error', (err) => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: String(err) }); });
        });
        const historic = { model: 'historic-model', effort: 'high', k: 3, pass_at_1: 0, pass_at_k: 0, cost_per_solved: null, insufficient_trials: false };
        const rankings = { benchmark: 'bmk_stub', benchmark_version: 1, metric: 'tickets', effort: 'high', entries: [historic] };
        const good = { rankings };
        const cells = [
            { label: 'failure before first ack', failAt: 1, expected: 0 },
            { label: 'failure after confirmed prefix', failAt: 2, expected: 1 },
            { label: 'missing ID in a success reply', badAckAt: 2, expected: 1 },
            ...[{ session: 'other' }, { model: 'other' }, { benchmark: 'bmk_other@1' }, { settings: { effort: 'low' } }, { id: 'unrelated' }, null].map((change) =>
                ({ label: 'wrong or duplicate receipt ' + JSON.stringify(change), wrongAt: 2, change, expected: 1 })),
            ...[{ benchmark: 'bmk_other' }, { benchmark_version: 2 }, { metric: 'value' }, { effort: 'low' }, { entries: [historic, { ...historic, effort: 'low' }] }].map((over) =>
                ({ label: 'out of scope rankings ' + JSON.stringify(over), rankings: { rankings: { ...rankings, ...over } } })),
            { label: 'rankings unavailable', rankStatus: 503, rankings: { detail: 'rankings unavailable' } },
            { label: 'missing scope', rankings: { rankings: { entries: [historic] } } },
            { label: 'missing entries', rankings: { rankings: { ...rankings, entries: undefined } } },
            { label: 'entries are not an array', rankings: { rankings: { ...rankings, entries: {} } } },
            { label: 'empty entries', rankings: { rankings: { ...rankings, entries: [] } } },
            { label: 'bad row in otherwise valid rankings', rankings: { rankings: { ...rankings, entries: [historic, { ...historic, pass_at_1: '0.5' }] } } },
            { label: 'valid readback', rankings: good, healthy: true },
            { label: 'report is lost before initial commit', failWrite: 1 },
            { label: 'write fails after publication', failWrite: 2, rankings: good },
        ];
        cell = {};
        const nonFile = path.join(dir, 'directory-report');
        fs.mkdirSync(nonFile);
        for (const bad of [['--out', nonFile], ['--out', dir + '/missing/report.json'], ['--out', suiteFile + '/report.json'], ['--out'], ['--out=']]) {
            const out = await spawnCli(bad);
            assert.equal(out.status, 1);
            assert.match(out.stderr, /--out/);
            assert.doesNotMatch(out.stderr, /alpha · local · trial/, 'no trial begins');
            assert.doesNotMatch(out.stderr, /created bmk_/, 'no benchmark is published');
        }
        const mismatches = [];
        for (cell of cells) {
            attempts = rankingReads = 0;
            postedIds = [];
            beforeFirstPublish = null;
            fs.rmSync(reportFile, { force: true });
            if (cell.failWrite === 1) fs.writeFileSync(reportFile, 'previous valid report');
            const outcome = await spawnCli();
            try {
                if (cell.failWrite) {
                    assert.equal(outcome.status, 1);
                    assert.match(outcome.stdout, /gate: PASS/);
                    assert.doesNotMatch(outcome.stdout, /historic-model/);
                    assert.match(outcome.stderr, /fixture disk full/);
                    assert.equal(attempts, cell.failWrite === 1 ? 0 : 3);
                    if (cell.failWrite === 1) assert.equal(fs.readFileSync(reportFile, 'utf8'), 'previous valid report');
                    else assert.deepEqual(JSON.parse(fs.readFileSync(reportFile, 'utf8')).runs, []);
                    continue;
                }
                const badPublication = !!(cell.failAt || cell.badAckAt || cell.wrongAt);
                assert.strictEqual(outcome.status, badPublication ? 1 : 0, outcome.stdout + outcome.stderr);
                assert.strictEqual(attempts, cell.failAt || cell.badAckAt || cell.wrongAt || 3);
                assert.strictEqual(rankingReads, badPublication ? 0 : 1);
                assert.match(outcome.stdout, /gate: PASS/);
                const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
                assert.strictEqual(report.gate.ok, true);
                assert.deepStrictEqual(report.gate.verdicts.map((v) => v.model), ['local']);
                assert.deepStrictEqual(report.runs, postedIds.slice(0, cell.expected ?? 3));
                assert.strictEqual(typeof report.publish_error === 'string', badPublication);
                assert.strictEqual(report.table[0].model, cell.healthy ? 'historic-model' : 'local');
                assert.strictEqual(beforeFirstPublish?.gate.ok, true, 'write local verdict before first POST');
                assert.strictEqual(beforeFirstPublish?.table[0].model, 'local');
                assert.deepStrictEqual(beforeFirstPublish?.runs, []);
            } catch (err) { mismatches.push([cell.label, err.message]); }
        }
        assert.deepStrictEqual(mismatches, []);
    } finally { stubServer.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

check('actual AI wire charges paid and zero once without treating OAuth, retries or fallbacks as free', async () => {
    const model = 'deepseek-flash';
    const complete = (cost, id, { rate = true, mismatch = false, fallback = false, actual = model } = {}) => {
        const body = {
            model: actual, choices: [{}],
            x_openvibe: { run_id: id, receipt_id: 'receipt-' + id, provider: 'deepseek',
                fallback_used: fallback, synthetic: false, cost_usd: cost },
        };
        const compact = { id: body.x_openvibe.receipt_id, run_id: mismatch ? 'other' : id, offer: 'deepseek/' + actual,
            ...(rate ? { price: { in: 0, out: 0 } } : {}) };
        return Response.json(body, { headers: { 'x-openvibe-receipt': JSON.stringify(compact) } });
    };
    const call = (meter, p = '/v1/chat/completions') => meter.fetch('https://fixture.invalid' + p, { method: 'POST' });
    const controls = [
        [[complete(.002, 'paid')], 1, .002, 'verified'],
        [[complete(0, 'free')], 1, 0, 'verified'],
        [[complete(0, 'norate', { rate: false })], 1, null, 'verified'],
        [[complete(.002, 'bad', { mismatch: true })], 1, null, 'unknown'],
        [[complete(.002, 'routed', { fallback: true, actual: 'other' })], 1, null, 'fallback'],
        [[Response.json({ access_token: 'inert' }), complete(.002, 'after-oauth')], 1, .002, 'verified', true],
        [[complete(.002, 'one'), complete(.001, 'two'), complete(0, 'summary')], 2, .003, 'verified'],
        [[new Error('lost fixture reply'), complete(.002, 'retry')], 1, null, 'verified'],
        [[complete(.002, 'duplicate'), complete(.002, 'duplicate')], 2, null, 'unknown'],
        [[complete(.002, 'unknown', { actual: 'openvibe/auto' })], 1, .002, 'unknown'],
    ];
    for (const [replies, turns, want, status, oauth] of controls) {
        const meter = executor.completionCosts(async () => {
            const reply = replies.shift();
            if (reply instanceof Error) throw reply;
            return reply;
        });
        if (oauth) await call(meter, '/oauth/token');
        while (replies.length) await call(meter).catch(() => {});
        assert.strictEqual(meter.total(turns), want);
        assert.strictEqual(meter.attribution(turns, model, true).status, status);
    }
});

check('early stdin failure cannot turn an unexecuted task into a passing trial', async () => {
    const result = await executeWith("echo '{\"passed\":true,\"cost_usd\":0}'; exit 0", { input: 'a'.repeat(1024 * 1024) });
    assert.strictEqual(result.passed, false);
    assert.strictEqual(result.cost_usd, null);
    assert.match(result.check_output, /input could not be delivered/);
});

check('model inputs, verified model attribution, and exact decimal equality are fail closed', async () => {
    for (const raw of [true, '', 'local,', 'local,local']) assert.throws(() => modelList(raw, ['local']), /--models/);
    assert.throws(() => parseArgs(['--models', 'local', '--models=local']), /must not repeat/);
    let calls = 0;
    const suite = kitchen();
    const run = (options) => runSuite({ suite, run: true, ...options });
    for (const models of [[], ['local', 'local'], ['']]) {
        const outcome = await run({ models, execute: () => { calls++; } });
        assert.strictEqual(outcome.ok, false);
    }
    assert.strictEqual(calls, 0);
    assert.strictEqual(tickets.validateSuite({ ...suite, models: ['local', 'local'] }).valid, false);
    const local = { status: 'verified', actual_models: ['local'] };
    const equal = await run({ execute: () => ({ passed: true, model_evidence: local, cost_usd: .0001 }) });
    assert.strictEqual(tickets.evaluateGate(equal.table, { max_cost_per_solved: .0003 }).ok, true);
    assert.strictEqual(tickets.evaluateGate(equal.table, { max_cost_per_solved: .0002999 }).ok, false);
    const precise = await run({ execute: ({ trial }) => ({ passed: true, model_evidence: local,
        cost_usd: trial === 1 ? 1 : 0,
        cost_usd_atoms: trial === 1 ? String(tickets.usdAtoms(1) + tickets.usdAtoms(1e-20)) : '0' }) });
    assert.strictEqual(tickets.evaluateGate(precise.table, { max_cost_per_solved: 1 }).ok, false);
    for (const evidence of [null, { status: 'verified', actual_models: ['other'] }, { status: 'fallback', actual_models: ['other'] }]) {
        const out = await run({ execute: () => ({ passed: true, model_evidence: evidence, cost_usd: .001 }) });
        assert.strictEqual(out.runs[0].cost_usd, .001);
        assert.strictEqual(out.runs[0].tasks[0].artifacts[0].graded_passed, true);
        assert.strictEqual(out.runs[0].tasks[0].score, 0);
        assert.strictEqual(tickets.evaluateGate(out.table, { min_pass_at_1: 0 }).ok, false);
    }
});

check('CLI decimal cap is exact below, equal and above the measured cost per solved', async () => {
    const limit = (text) => gateThresholds(parseArgs(['--gate-max-cost', text]));
    const local = { status: 'verified', actual_models: ['local'] };
    const score = (value, suite = kitchen()) => runSuite({ suite, run: true, execute: (args) => ({
        passed: true, model_evidence: local, ...value(args),
    }) });
    const one = await score(({ trial }) => ({ cost_usd: trial === 1 ? 1 : 0 }));
    const roundedDown = '0.99999999999999999999';
    const below = tickets.evaluateGate(one.table, limit(roundedDown));
    assert.equal(below.ok, false, 'a decimal cap slightly below $1 must fail even when its Number is 1');
    assert.match(below.verdicts[0].reasons[0], /above \$0\.99999999999999999999/);
    assert.equal(below.thresholds.max_cost_per_solved, 1, 'the numeric report field stays compatible');
    assert.equal(below.thresholds.max_cost_per_solved_exact, roundedDown);
    assert.equal(tickets.evaluateGate(one.table, JSON.parse(JSON.stringify(below.thresholds))).ok, false, 'the saved threshold still gates exactly');
    assert.equal(tickets.evaluateGate(one.table, { max_cost_per_solved: 1 }).ok, true, 'the existing numeric API still works');

    const exact = '1.00000000000000000001';
    const precise = await score(({ trial }) => ({ cost_usd: trial === 1 ? 1 : 0,
        cost_usd_atoms: trial === 1 ? String(tickets.decimalUsdAtoms(exact)) : '0' }));
    const persisted = JSON.parse(JSON.stringify(precise.table));
    for (const table of [precise.table, persisted]) {
        assert.deepEqual(['1', exact, '1.00000000000000000002'].map((cap) => tickets.evaluateGate(table, limit(cap)).ok),
            [false, true, true], 'a measured fractional atom difference survives local and JSON-table comparisons');
    }

    const three = kitchen();
    three.tickets = ['alpha', 'beta', 'gamma'].map((id) => ({ ...three.tickets[0], id }));
    const oneOverThree = await score(({ trial, ticket }) => ({ cost_usd: trial === 1 && ticket.id === 'alpha' ? 1 : 0 }), three);
    assert.equal(oneOverThree.table[0].solved, 3);
    assert.deepEqual(['0.3333333333333333333333', '0.3333333333333333333334'].map((cap) => tickets.evaluateGate(oneOverThree.table, limit(cap)).ok),
        [false, true], 'compare total cost to cap times solved rather than using a rounded division');

    const ordinary = await score(() => ({ cost_usd: 0.0001 }));
    for (const cap of ['0.0003', '.0003', '3e-4', '+0.00030', '00.0003']) {
        assert.equal(tickets.evaluateGate(ordinary.table, limit(cap)).ok, true, cap);
    }
    assert.equal(tickets.evaluateGate(ordinary.table, limit('0.0002999999999999999999')).ok, false);
    assert.equal(tickets.evaluateGate((await score(() => ({ cost_usd: 0 }))).table, limit('0')).ok, true);
    assert.equal(tickets.evaluateGate((await score(({ trial }) => ({ cost_usd: trial === 2 ? null : 0 }))).table, limit('0')).ok, false);
    for (const invalid of ['', ' ', '-0.01', '1e309', '1e-325', '0x1', '0.1 USD']) {
        assert.throws(() => limit(invalid), /--gate-max-cost needs a number/);
    }
    assert.throws(() => gateThresholds(parseArgs(['--gate-max-cost'])), /--gate-max-cost needs a number/);
    assert.throws(() => tickets.evaluateGate(one.table, { ...limit('1'), max_cost_per_solved: 2 }), /max_cost_per_solved_exact/);
});

check('the actual CLI persists the failed table when the executor exits before accepting a large valid ticket', () => {
    const { spawnSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-early-child-'));
    try {
        const suite = kitchen();
        suite.tickets[0].fixture.check_patch += 'a'.repeat(1024 * 1024);
        const suiteFile = path.join(dir, 'suite.json');
        const reportFile = path.join(dir, 'report.json');
        fs.writeFileSync(suiteFile, JSON.stringify(suite));
        const cli = path.join(__dirname, '..', 'scripts', 'ticket-suite.js');
        const fake = "printf '%s\\n' '{\"passed\":true,\"cost_usd\":0}'; exit 0";
        const proc = spawnSync(process.execPath, [cli, '--suite', suiteFile, '--models', 'local', '--run',
            '--executor', fake, '--out', reportFile, '--gate-min-pass1', '0.5'], { encoding: 'utf8', timeout: 15000 });
        assert.strictEqual(proc.status, 1, proc.stderr);
        assert.match(proc.stdout, /gate: FAIL/);
        const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
        assert.strictEqual(report.gate.ok, false);
        assert.strictEqual(report.table[0].trials, 3);
        assert.strictEqual(report.table[0].pass_at_1, 0);
        assert.strictEqual(report.table[0].cost_usd, null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

check('model gates require actual wire-and-receipt evidence, not aliases, requested pins or conflicting offers', async () => {
    const base = 'family-model', old = 'org/family-model:Q4@build-1', next = 'org/family-model:Q4@build-2';
    const cases = [
        [base, base, undefined, base, 'verified'], [base, base, old, old, 'verified'],
        ['openvibe/auto', base, old, old, 'verified'], ['openvibe/auto', base, old, 'openvibe/auto', 'unknown'],
        ['openvibe/auto', base, undefined, base, 'unknown'], [base, null, old, base, 'unknown'],
        [base, base, old, base, 'unknown', { run_id: 'other' }],
        [base, base, undefined, base, 'unknown', { provider: 'other' }],
        [base, '', old, base, 'unknown'], [base, base, old, base, 'unknown', { synthetic: undefined }],
        ['substitute', 'substitute', undefined, base, 'fallback'], ['substitute', 'substitute', old, old, 'unknown'],
        [base, 'substitute', old, old, 'unknown'], [base, base, next, old, 'fallback'],
        [next, base, old, old, 'unknown'], [base, next, old, old, 'unknown'],
    ];
    for (const [wire, offer, resolved_model, expected, status, extra] of cases) {
        const headers = offer == null ? {} : { 'x-openvibe-receipt': JSON.stringify({ id: 'receipt', run_id: 'run', offer: 'deployment/' + offer }) };
        const x_openvibe = { synthetic: false, run_id: 'run', receipt_id: 'receipt', provider: 'deployment', resolved_model, ...extra };
        const meter = executor.completionCosts(async () => Response.json({ model: wire, x_openvibe, choices: [{}] }, { headers }));
        await meter.fetch('https://fixture.invalid/v1/chat/completions', { method: 'POST' });
        const got = meter.attribution(1, expected, true);
        assert.equal(got.status, status, JSON.stringify({ wire, offer, resolved_model, expected, extra, got }));
    }
});

check('a local trial is verified by its own server’s model field and can pass; other lanes still need a receipt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-local-'));
    const saved = { dir: process.env.OPENVIBE_CODES_DIR, model: process.env.OPENVIBE_CODES_MODEL };
    try {
        // Two completions per run, like a two-turn agent on the operator's own llama.cpp server.
        fs.writeFileSync(path.join(dir, 'harness.js'), `'use strict';module.exports={createHarness:({fetch})=>({run:()=>(async function*(){
            for (let turn=0; turn<2; turn++) await (await fetch('http://127.0.0.1:8080/v1/chat/completions',{method:'POST'})).text();
            yield {type:'result',result:'done',num_turns:2,usage:{input_tokens:5}};
        })()})};`);
        process.env.OPENVIBE_CODES_DIR = dir;
        process.env.OPENVIBE_CODES_MODEL = 'qwen3-coder';
        const llama = (fields) => async () => Response.json({ object: 'chat.completion', choices: [{ message: { content: 'done' } }], ...fields });
        const evidence = async (model, fields) => (await executor.runAgent({ model, ticket: kitchen().tickets[0] }, dir, { fetch: llama(fields) })).model_evidence;

        assert.deepStrictEqual(await evidence('local', { model: 'qwen3-coder' }), { status: 'verified', actual_models: ['qwen3-coder'] });
        assert.deepStrictEqual(await evidence('local', { model: 'llama-3-8b' }), { status: 'fallback', actual_models: ['llama-3-8b'] }, 'another model answered');
        assert.strictEqual((await evidence('local', {})).status, 'unknown', 'no model field proves nothing');
        assert.strictEqual((await evidence('local', { model: 'qwen3-coder', x_openvibe: { synthetic: false } })).status, 'unknown', 'a routed reply still needs its receipt');
        assert.strictEqual((await evidence('deepseek-flash', { model: 'deepseek-flash' })).status, 'unknown', 'only the local lane trusts the wire model');

        // One routed receipt replayed for both turns is one answer, not two, whatever type its run id has: leaving
        // the local lane's run-less replies out of the repeated-run check must not leave a receipt's out too.
        const replayed = (model, run_id) => async () => Response.json({
            model, choices: [{ message: { content: 'done' } }],
            x_openvibe: { synthetic: false, run_id, receipt_id: 'rcp_1', provider: 'deepseek', fallback_used: false, cost_usd: 0.001 },
        }, { headers: { 'x-openvibe-receipt': JSON.stringify({ id: 'rcp_1', run_id, offer: `deepseek/${model}` }) } });
        const replay = async (lane, model, run_id) => (await executor.runAgent({ model: lane, ticket: kitchen().tickets[0] }, dir, { fetch: replayed(model, run_id) })).model_evidence.status;
        for (const run_id of [42, 'run_1']) {
            assert.strictEqual(await replay('deepseek-flash', 'deepseek-flash', run_id), 'unknown', `a replayed receipt (run id ${JSON.stringify(run_id)}) on deepseek-flash`);
            assert.strictEqual(await replay('local', 'qwen3-coder', run_id), 'unknown', `a replayed receipt (run id ${JSON.stringify(run_id)}) on the local lane`);
        }

        // The whole lane: a passing check on the local model is a pass, not a 0.
        const out = await runSuite({ suite: kitchen(), run: true, execute: async () => ({
            passed: true, model_evidence: await evidence('local', { model: 'qwen3-coder' }),
        }) });
        assert.strictEqual(out.ok, true);
        assert.deepStrictEqual(out.runs.map((r) => r.tasks[0].score), [100, 100, 100]);
        assert.strictEqual(out.table[0].pass_at_1, 1);
    } finally {
        for (const [key, value] of [['OPENVIBE_CODES_DIR', saved.dir], ['OPENVIBE_CODES_MODEL', saved.model]]) {
            if (value == null) delete process.env[key];
            else process.env[key] = value;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
