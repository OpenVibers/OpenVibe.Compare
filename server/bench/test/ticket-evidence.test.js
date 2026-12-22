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
const { executeWith } = require('../scripts/ticket-suite');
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
    const out = await runSuite({ suite, run: true, execute: ({ ticket }) => ({ passed: ticket.id !== 'gamma', cost_usd: 1e-8 }) });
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
        const stub = `cat >/dev/null && echo '{"passed":true,"cost_usd":0.001,"ms":1,"tokens":1}'`;
        const cliScript = path.join(__dirname, '..', 'scripts', 'ticket-suite.js');
        const spawnCli = () => new Promise((resolve) => {
            const ch = spawn(process.execPath, [cliScript, '--run', '--suite', suiteFile, '--models', 'local', '--trials', '3', '--executor', stub, '--publish', 'http://127.0.0.1:' + stubServer.address().port, '--token', 'writer', '--out', reportFile, '--gate-min-pass1', '0.5']);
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
        ];
        const mismatches = [];
        for (cell of cells) {
            attempts = rankingReads = 0;
            postedIds = [];
            beforeFirstPublish = null;
            fs.rmSync(reportFile, { force: true });
            const outcome = await spawnCli();
            try {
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
