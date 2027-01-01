'use strict';
// Source-only policy wiring check: no registry, viewer records, provider, or HTTP requests.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '../server/http/pages.js'), 'utf8');
const route = (name, next) => {
    const at = src.indexOf(`r.get('${name}',`);
    const end = src.indexOf(`r.get('${next}',`, at);
    assert.ok(at >= 0 && end > at, `page ${name} exists`);
    return src.slice(at, end);
};
const run = route('/runs/:id', '/compare');
const compare = route('/compare', '/models/:model');
// Evaluate only the two ordinary page handlers with already-approved invented display facts.
// Every registry/policy input is an inert function. No app, DB, account or HTTP service is loaded.
const vm = require('node:vm');
const results = require('../server/views/results');
const benchmark = { id: 'fixture-benchmark', title: 'Fixture benchmark', visibility: 'private' };
const runA = { id: 'fixture-a', benchmark_id: benchmark.id, benchmark_version: 1, model: 'Fixture Alpha', score: 88, cost_usd: .2, tasks: [] };
const runB = { ...runA, id: 'fixture-b', model: 'Fixture Beta', score: 75 };
const spending = { max_usd: 1, spent_usd: .2, run_cost_usd: .2, runs_reported: 1, runs_expected: 1 };
const handlers = new Map();
const context = vm.createContext({
    r: { get: (name, fn) => handlers.set(name, fn) },
    config: { compareUrl: 'https://fixture.invalid' },
    results, raw: String, PUBLIC_CACHE: 'fixture-public',
    registry: {
        getRun: async () => runA, getDefinition: async () => ({ benchmark, definition: { tasks: [] } }),
        runSpending: async () => spending, percentile: async () => null,
        compareRuns: async () => ({ runs: [runA, runB], rows: [] }), getBenchmark: async () => benchmark,
    },
    // The approved read decision is supplied by the existing sharing interface, not simulated via an account.
    canViewBenchmark: () => false,
    ctx: { sharing: { canView: async () => true } },
    page: (_req, _res, opts) => opts,
});
const helpersAt = src.indexOf('    const subjectOf =');
const helpersEnd = src.indexOf('    /** The public board of a kind:', helpersAt);
assert.ok(helpersAt >= 0 && helpersEnd > helpersAt);
vm.runInContext(src.slice(helpersAt, helpersEnd) + run + compare, context);
const req = { viewer: { kind: 'user', subject: 'fictional-reader' }, params: { id: 'fixture-a' }, query: { runs: 'fixture-a,fixture-b' } };
const res = { set() { return this; }, redirect() { return null; } };
test('approved fixture renders its ordinary capped run', async () => {
    const detail = await handlers.get('/runs/:id')(req, res);
    assert.ok(detail && String(detail.body).includes('Fixture Alpha') && String(detail.body).includes('Your spending cap'),
        'approved fixture renders its ordinary capped run');
});
test('approved fixtures render side by side', async () => {
    const sideBySide = await handlers.get('/compare')(req, res);
    assert.match(String(sideBySide.body), /Fixture Alpha vs Fixture Beta/, 'approved fixtures appear side by side');
    assert.equal(sideBySide.cache, null, 'the already non-public fixture does not become publicly cached');
});
test('common policy wiring retains the page safeguards', () => {
    assert.ok(/await mayReadBenchmark\(req, benchmark\)/.test(run), 'run page uses the common benchmark read decision');
    assert.ok(/await mayReadBenchmark\(req, b\)/.test(compare), 'comparison page uses the same decision for each benchmark');
    assert.ok(/await mayReadBenchmark\(req, out\.benchmark\)/.test(src), 'existing benchmark reader shares that decision');
    assert.ok(/await registry\.runSpending\(run, subjectOf\(req\)\)/.test(run), 'existing run spend check stays in place');
    assert.ok(/cache: allPublic \? PUBLIC_CACHE : null/.test(compare), 'non-public comparisons remain non-publicly cached');
});
