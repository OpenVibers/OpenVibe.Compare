'use strict';

// A deepseek-flash trial only scores with an OpenVibe receipt. DEEPSEEK_API_KEY alone sends the Codes harness straight
// to api.deepseek.com, which sends none, so every trial would score 0: the executor and the suite refuse that setup
// before anything is cloned, made or spent. A stub harness stands in for OpenVibe.Codes, shaped like its
// deepseekAdapter: the direct path names its key (keyEnv), the Exchange path does not and says it is available.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { test: check } = require('node:test');
const executor = require('../scripts/ticket-executor');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const STUB = `'use strict';
const platformHost = (value) => {
    try { const host = new URL(String(value)).hostname.toLowerCase(); return ['openvibe.ai', 'openvibe.services', 'openvibe.exchange'].some((n) => host === n || host.endsWith('.' + n)); }
    catch { return false; }
};
const deepseekAdapter = (env) => {
    const direct = env.DEEPSEEK_API_KEY && (env.OPENVIBE_CODES_DEEPSEEK_DIRECT === '1' || !env.OPENVIBE_EXCHANGE_KEY);
    if (direct) return { kind: 'api', keyEnv: 'DEEPSEEK_API_KEY', baseUrl: env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com' };
    if (env.OPENVIBE_EXCHANGE_KEY) return { kind: 'api', keyEnv: null, baseUrl: 'https://api.openvibe.exchange', available: () => ({ available: true }) };
    return { kind: 'api', keyEnv: null, available: () => ({ available: false, reason: 'set OPENVIBE_EXCHANGE_KEY, or DEEPSEEK_API_KEY and OPENVIBE_CODES_DEEPSEEK_DIRECT=1 (stub)' }) };
};
module.exports = { deepseekAdapter, platformHost, createHarness: () => { throw new Error('no trial may start'); } };
`;

function withHarness(source, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-route-'));
    const saved = process.env.OPENVIBE_CODES_DIR;
    try {
        if (source != null) fs.writeFileSync(path.join(dir, 'harness.js'), source);
        process.env.OPENVIBE_CODES_DIR = dir;
        return fn(dir);
    } finally {
        if (saved == null) delete process.env.OPENVIBE_CODES_DIR;
        else process.env.OPENVIBE_CODES_DIR = saved;
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function childEnv(dir, extra) {
    const env = { ...process.env, OPENVIBE_CODES_DIR: dir, ...extra };
    for (const key of ['OPENVIBE_EXCHANGE_KEY', 'OPENVIBE_EXCHANGE_SERVICE_KEY', 'OPENVIBE_CODES_DEEPSEEK_DIRECT', 'DEEPSEEK_BASE_URL']) {
        if (!(key in extra)) delete env[key];
    }
    return env;
}

const TICKET = {
    id: 'alpha', goal: 'The example test passes.', check: { kind: 'command', value: 'node test/example.test.js' },
    budget: { tokens: 20000, turns: 10, active_minutes: 3 },
    fixture: { repo: 'https://github.com/OpenVibers/OpenVibe.Compare', ref: '0'.repeat(40), check_patch: 'diff --git a/test/x b/test/x\n', check_timeout_ms: 60000 },
    source: { repository: 'OpenVibers/OpenVibe.Compare', pull_request: 1, merge_commit: '0'.repeat(40) },
};

check('the harness decides the route: only its Exchange path lets a deepseek-flash trial score', () => withHarness(STUB, () => {
    const own = { DEEPSEEK_API_KEY: 'k' };
    assert.match(executor.routeProblem('deepseek-flash', { env: own }), /straight to api\.deepseek\.com.*no OpenVibe receipt.*score 0.*OPENVIBE_EXCHANGE_KEY/);
    assert.match(executor.routeProblem('deepseek-flash', { env: { ...own, OPENVIBE_EXCHANGE_KEY: 'x', OPENVIBE_CODES_DEEPSEEK_DIRECT: '1' } }), /straight to api\.deepseek\.com/, 'a forced direct run is refused too');
    assert.match(executor.routeProblem('deepseek-flash', { env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: 'https://user:pw@my.example/v1' } }), /straight to my\.example,/, 'only the host is named, never its userinfo');
    assert.strictEqual(executor.routeProblem('deepseek-flash', { env: { ...own, OPENVIBE_EXCHANGE_KEY: 'x' } }), null);
    assert.strictEqual(executor.routeProblem('deepseek-flash', { env: { OPENVIBE_EXCHANGE_KEY: 'x' } }), null);
    const none = executor.routeProblem('deepseek-flash', { env: {} });
    assert.match(none, /cannot run here: set OPENVIBE_EXCHANGE_KEY/);
    assert.doesNotMatch(none, /OPENVIBE_CODES_DEEPSEEK_DIRECT=1/, 'the remedy named is one that scores, not the direct key the executor refuses');
    assert.strictEqual(executor.routeProblem('local', { env: own }), null, 'the local lane has its own server and route');
}));

check('a direct path to OpenVibe.AI sends receipts and runs; a lookalike host does not', () => withHarness(STUB, () => {
    // OpenVibe.AI's /v1/chat/completions answers with x_openvibe and the x-openvibe-receipt header, so these trials score.
    const ai = { DEEPSEEK_API_KEY: 'run-token', DEEPSEEK_BASE_URL: 'https://ai.openvibe.services/v1' };
    assert.strictEqual(executor.routeProblem('deepseek-flash', { env: { ...ai, OPENVIBE_CODES_DEEPSEEK_DIRECT: '1' } }), null);
    assert.match(executor.routeProblem('deepseek-flash', { env: { ...ai, DEEPSEEK_BASE_URL: 'https://ai.openvibe.services.example/v1', OPENVIBE_CODES_DEEPSEEK_DIRECT: '1' } }), /straight to ai\.openvibe\.services\.example,/);
}));

check('a harness without platformHost cannot vouch for a direct address', () => {
    withHarness(STUB.replace('deepseekAdapter, platformHost,', 'deepseekAdapter,'), () => {
        assert.match(executor.routeProblem('deepseek-flash', { env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_BASE_URL: 'https://ai.openvibe.services/v1', OPENVIBE_CODES_DEEPSEEK_DIRECT: '1' } }), /straight to ai\.openvibe\.services,/);
    });
});

check('a harness that cannot say where deepseek-flash goes is refused, not taken as fine', () => {
    for (const [source, reason] of [
        [`module.exports = { deepseekAdapter() { throw 'broken'; } };`, /cannot say where deepseek-flash goes: broken/],
        [`module.exports = { deepseekAdapter() { throw new Error(''); } };`, /cannot say where deepseek-flash goes: Error/],
        [`module.exports = { deepseekAdapter() { throw undefined; } };`, /cannot say where deepseek-flash goes: it failed without a reason/],
        [`module.exports = { deepseekAdapter: () => ({ keyEnv: null, available() { throw new Error('no state'); } }) };`, /cannot say where deepseek-flash goes: no state/],
        [`module.exports = { platformHost() { throw new Error('no host'); }, deepseekAdapter: () => ({ keyEnv: 'DEEPSEEK_API_KEY', baseUrl: 'https://ai.openvibe.services/v1' }) };`, /cannot say where deepseek-flash goes: no host/],
    ]) {
        withHarness(source, () => {
            const refused = executor.routeProblem('deepseek-flash', { env: { OPENVIBE_EXCHANGE_KEY: 'x', DEEPSEEK_API_KEY: 'k' } });
            assert.ok(typeof refused === 'string' && refused.length, `${source}: a failed answer is a refusal`);
            assert.match(refused, reason);
        });
    }
    withHarness(`module.exports = { createHarness() {} };`, () => {
        assert.match(executor.routeProblem('deepseek-flash', { env: { OPENVIBE_EXCHANGE_KEY: 'x' } }), /cannot say where deepseek-flash goes/);
    });
    withHarness(`module.exports = { deepseekAdapter() { throw new Error('broken adapter'); } };`, () => {
        assert.match(executor.routeProblem('deepseek-flash', { env: { OPENVIBE_EXCHANGE_KEY: 'x' } }), /broken adapter/);
    });
    withHarness(null, () => {
        assert.match(executor.routeProblem('deepseek-flash', { env: { OPENVIBE_EXCHANGE_KEY: 'x' } }), /harness is not readable/);
    });
});

check('the executor refuses DEEPSEEK_API_KEY alone before it clones or starts an agent', () => withHarness(STUB, (dir) => {
    const workspace = path.join(dir, 'workspace');
    const proc = spawnSync(process.execPath, [path.join(SCRIPTS, 'ticket-executor.js')], {
        input: JSON.stringify({ ticket: TICKET, model: 'deepseek-flash', effort: 'high', trial: 1, session: 's', workspace }),
        env: childEnv(dir, { DEEPSEEK_API_KEY: 'k' }), encoding: 'utf8', timeout: 15000,
    });
    assert.strictEqual(proc.status, 1, proc.stderr);
    const out = JSON.parse(proc.stdout.trim().split('\n').pop());
    assert.strictEqual(out.passed, false);
    assert.strictEqual(out.cost_usd, null);
    assert.strictEqual(out.failed, true, 'a refused trial is a failed attempt');
    for (const key of ['ms', 'tokens', 'resolved_model']) assert.strictEqual(out[key], null, `${key} is unknown, never 0`);
    assert.match(out.check_output, /no OpenVibe receipt/);
    assert.match(proc.stderr, /no OpenVibe receipt/, 'the reason reaches the trial log');
    assert.strictEqual(fs.existsSync(workspace), false, 'nothing was cloned');
}));

check('the suite refuses DEEPSEEK_API_KEY alone before it makes a report or runs one trial', () => withHarness(STUB, (dir) => {
    const report = path.join(dir, 'report.json');
    const run = (extra) => spawnSync(process.execPath, [path.join(SCRIPTS, 'ticket-suite.js'), '--run', '--models', 'deepseek-flash', '--trials', '3',
        '--workdir', path.join(dir, 'work'), '--out', report], { env: childEnv(dir, extra), encoding: 'utf8', timeout: 15000 });
    const refused = run({ DEEPSEEK_API_KEY: 'k' });
    assert.strictEqual(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /deepseek-flash would go straight to api\.deepseek\.com.*score 0/);
    assert.doesNotMatch(refused.stderr, /trial 1\//, 'no trial started');
    assert.strictEqual(fs.existsSync(report), false, 'no report was written');
    assert.strictEqual(fs.existsSync(path.join(dir, 'work')), false, 'no workspace was made');
}));

check('the suite refuses a harness that fails without a message before it runs one trial', () => withHarness(`module.exports = { deepseekAdapter() { throw 'broken'; }, createHarness() { throw 'broken'; } };`, (dir) => {
    const report = path.join(dir, 'report.json');
    const proc = spawnSync(process.execPath, [path.join(SCRIPTS, 'ticket-suite.js'), '--run', '--models', 'deepseek-flash', '--trials', '3',
        '--workdir', path.join(dir, 'work'), '--out', report], { env: childEnv(dir, { OPENVIBE_EXCHANGE_KEY: 'x' }), encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(proc.status, 1, proc.stderr);
    assert.match(proc.stderr, /cannot say where deepseek-flash goes: broken/);
    assert.doesNotMatch(proc.stderr, /trial 1\//, 'no trial started');
    assert.strictEqual(fs.existsSync(report), false, 'no report was written');
    assert.strictEqual(fs.existsSync(path.join(dir, 'work')), false, 'no workspace was made');
}));
