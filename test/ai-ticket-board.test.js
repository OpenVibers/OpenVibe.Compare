'use strict';
// Plan 71 CMP-02: a whole-ticket suite's page shows Bench's tickets table: pass rate, cost per solved, failed tries and
// cold/warm time with its middle half (IQR). A value Bench did not measure is a dash, never 0; an unreachable table says
// so; a benchmark of another kind never reads or shows it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAi } = require('../server/ai-data');
const views = require('../server/ai-views');

const TICKETS = 'bmk_' + '1'.repeat(26);
const CHAT = 'bmk_' + '2'.repeat(26);
const at = '2026-12-20T10:00:00.000Z';
const answer = (body) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(body), json: async () => body });
const entries = [
    // Every run's cost measured (cost_n = runs) and every try marked (failed_n = task_trials): the totals are whole.
    { model: 'maker/alpha', effort: 'high', runs: 3, k: 3, tickets: 2, task_trials: 6, per_ticket: [{ task_id: 't1', trials: 3 }, { task_id: 't2', trials: 3 }],
        pass_at_1: 2 / 3, pass_at_k: 0.5, solved: 2, cost_n: 3, cost_per_solved: 0.12, failed_n: 6, failed_attempts: 0, insufficient_trials: false,
        latency: { cold: { n: 3, unmeasured: 0, median: 9000, q1: 8500, q3: 10500, iqr: 2000 }, warm: { n: 2, unmeasured: 1, median: null, q1: null, q3: null, iqr: null } } },
    // Runs stored before Bench recorded failed tries or times: nothing measured, nothing invented.
    { model: 'maker/beta', effort: null, k: 2, pass_at_1: 0, pass_at_k: 0, solved: 0, cost_per_solved: null, failed_attempts: null, insufficient_trials: true },
];

function stub({ ticketsDown = false, rows = entries } = {}) {
    const asked = [];
    const fetchImpl = async (url) => {
        const u = new URL(url);
        const p = u.pathname;
        if (p === '/api/v1/rankings') {
            asked.push(u.searchParams.get('metric'));
            if (u.searchParams.get('metric') === 'tickets') {
                if (ticketsDown) throw new Error('offline');
                return answer({ rankings: { metric: 'tickets', entries: rows } });
            }
            return answer({ rankings: { entries: [] } });
        }
        if (p === `/api/v1/benchmarks/${TICKETS}`) return answer({ benchmark: { id: TICKETS, title: 'Ticket suite', kind: 'codes.ticket' }, version: { version: 1 }, definition: { tasks: [{ id: 't1' }, { id: 't2' }] } });
        if (p === `/api/v1/benchmarks/${CHAT}`) return answer({ benchmark: { id: CHAT, title: 'Chat set', kind: 'chat.arena' }, version: { version: 1 }, definition: { tasks: [{ id: 't1' }] } });
        if (p === '/api/v1/runs') return answer({ runs: [] });
        if (p === '/api/v1/overview') return answer({ list: [{ id: TICKETS, kind: 'codes.ticket', last_run: at }, { id: CHAT, kind: 'chat.arena', last_run: at }] });
        return answer(null);
    };
    return { asked, ai: createAi({ fetchImpl, log: { warn() {} } }) };
}

const section = (html) => { const m = html.match(/<section class="ovk-section"><h2>Whole tickets[\s\S]*?<\/section>/); return m ? m[0] : null; };
const row = (html, model) => html.split('<tr>').find((r) => r.includes(`>${model}</a>`));
const cell = (tr, label) => { const m = tr.match(new RegExp(`data-label="${label}">([\\s\\S]*?)</t[dh]>`)); return m ? m[1] : null; };
const text = (h) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('a ticket suite shows pass rate, cost per solved, failed tries and cold/warm time with IQR', async () => {
    const { asked, ai } = stub();
    const data = await ai.benchmarkPage(TICKETS);
    assert.ok(asked.includes('tickets'), 'the tickets ranking is read for a ticket suite');
    const board = section(views.benchmarkPage(data));
    assert.ok(board, 'the Whole tickets section is on the page');
    const a = row(board, 'maker/alpha');
    assert.equal(text(cell(a, 'Tries per ticket')), '3');
    assert.equal(text(cell(a, 'Pass rate')), '67%');
    assert.equal(text(cell(a, 'All passed')), '50%');
    assert.equal(text(cell(a, 'Cost per solved')), '$0.12');
    assert.equal(text(cell(a, 'Failed tries')), '0', 'a measured zero stays zero');
    assert.equal(text(cell(a, 'Cold time')), '9 s IQR 2 s');
    assert.match(cell(a, 'Cold time'), /middle half 8\.5 s–11 s/);
    assert.equal(text(cell(a, 'Warm time')), '—', 'two timed tries are not enough for a median');
    assert.match(cell(a, 'Model'), /effort high/);
    const b = row(board, 'maker/beta');
    for (const label of ['Cost per solved', 'Failed tries', 'Cold time', 'Warm time']) assert.equal(text(cell(b, label)), '—', `${label}: unknown is a dash`);
    assert.equal(text(cell(b, 'Pass rate')), '0%', 'a measured zero pass rate stays 0%');
    assert.match(cell(b, 'Model'), /under 3 tries/);
});

test('an unreachable tickets table says so and fills in nothing', async () => {
    const { ai } = stub({ ticketsDown: true });
    const board = section(views.benchmarkPage(await ai.benchmarkPage(TICKETS)));
    assert.ok(board);
    assert.match(board, /comes back as soon as Bench answers/);
    assert.ok(!/maker\/alpha/.test(board) && !/<table/.test(board), 'no rows and no zeros');
});

test('a benchmark of another kind neither reads nor shows the tickets table', async () => {
    const { asked, ai } = stub();
    const html = views.benchmarkPage(await ai.benchmarkPage(CHAT));
    assert.ok(!asked.includes('tickets'));
    assert.equal(section(html), null);
});

const boardFor = async (rows) => { const { ai } = stub({ rows }); return section(views.benchmarkPage(await ai.benchmarkPage(TICKETS))); };
const base = { model: 'maker/gamma', effort: null, runs: 2, k: 2, tickets: 1, task_trials: 2, per_ticket: [{ task_id: 't1', trials: 2 }], pass_at_1: 1, pass_at_k: 1, solved: 1, insufficient_trials: true };

test('mixed-failure-coverage: a row with one try marked not failed and one unmarked is not 0 failed tries', async () => {
    const board = await boardFor([
        { ...base, failed_attempts: 0, failed_n: 1 },
        { ...base, model: 'maker/delta', failed_attempts: 1, failed_n: 1 },
        // A Bench that does not say how many tries were marked cannot vouch for a whole count either.
        { ...base, model: 'maker/eps', failed_attempts: 0 },
    ]);
    const g = cell(row(board, 'maker/gamma'), 'Failed tries');
    assert.equal(text(g), '—', 'an unmarked try may have failed: the row total is unknown, not 0');
    assert.match(g, /1 of 2 tries marked/);
    assert.equal(text(cell(row(board, 'maker/delta'), 'Failed tries')), 'at least 1', 'failures seen are a floor, not the whole');
    assert.equal(text(cell(row(board, 'maker/eps'), 'Failed tries')), '—');
});

test('mixed-cost-coverage: two solved runs with only one cost measured show no cost per solved', async () => {
    const board = await boardFor([
        { ...base, tickets: 2, task_trials: 4, per_ticket: [{ task_id: 't1', trials: 2 }, { task_id: 't2', trials: 2 }], solved: 2, cost_usd: 0.24, cost_n: 1, cost_per_solved: 0.12 },
        { ...base, model: 'maker/delta', cost_usd: 0.24, cost_per_solved: 0.24 },
    ]);
    const g = cell(row(board, 'maker/gamma'), 'Cost per solved');
    assert.equal(text(g), '—', 'a cost over half the runs is not the all-try cost');
    assert.match(g, /cost measured on 1 of 2 runs/);
    assert.ok(!/\$0\.12/.test(board), 'the partial $0.12 is not shown anywhere');
    assert.equal(text(cell(row(board, 'maker/delta'), 'Cost per solved')), '—', 'no cost_n: coverage unknown, no price');
});

test('unequal-ticket-counts: tickets with five and three tries show the range, not 3 as if every ticket had 3', async () => {
    const board = await boardFor([
        { ...base, runs: 5, k: 3, tickets: 2, task_trials: 8, per_ticket: [{ task_id: 't1', trials: 5 }, { task_id: 't2', trials: 3 }], insufficient_trials: false },
        // Without per-ticket counts, the minimum is only a floor unless the total says every ticket had it.
        { ...base, model: 'maker/delta', runs: 5, k: 3, tickets: 2, task_trials: 8, per_ticket: undefined, insufficient_trials: false },
        { ...base, model: 'maker/eps', runs: 3, k: 3, tickets: 2, task_trials: 6, per_ticket: undefined, insufficient_trials: false },
    ]);
    const g = cell(row(board, 'maker/gamma'), 'Tries per ticket');
    assert.equal(text(g), '3–5');
    assert.match(g, /8 tries over 2 tickets/);
    assert.equal(text(cell(row(board, 'maker/delta'), 'Tries per ticket')), 'at least 3');
    assert.equal(text(cell(row(board, 'maker/eps'), 'Tries per ticket')), '3');
});

test('the model that ran sits beside the model asked for, and a run that did not say is never filled in', async () => {
    const board = await boardFor([
        { ...base, runs: 3, ran_models: [{ model: 'maker/gamma-2025-12', runs: 3 }], ran_n: 3 },
        { ...base, model: 'maker/delta', runs: 3, ran_models: [{ model: 'maker/delta-v2', runs: 1 }, { model: 'other/fallback', runs: 1 }], ran_n: 2 },
        // Nothing said, and a Bench from before this field: both a dash, not the asked model.
        { ...base, model: 'maker/eps', runs: 3, ran_models: [], ran_n: 0 },
        { ...base, model: 'maker/zeta', runs: 3 },
    ]);
    assert.match(board, /<th[^>]*>Model that ran<\/th>/);
    const g = cell(row(board, 'maker/gamma'), 'Model that ran');
    // A break hint is not a space: read the words without it.
    const plain = (h) => text(h.replace(/<wbr>/g, ''));
    assert.equal(plain(g), 'maker/gamma-2025-12', 'every run said the same model: just its name');
    assert.match(g, /maker\/<wbr>gamma/, 'a long id may break after its slash on a phone');
    const d = plain(cell(row(board, 'maker/delta'), 'Model that ran'));
    assert.equal(d, 'maker/delta-v2 1× other/fallback 1× on 2 of 3 runs', 'two models with their counts, and only two runs said');
    for (const [m, why] of [['maker/eps', /no run said which model answered/], ['maker/zeta', /not known which model answered/]]) {
        const c = cell(row(board, m), 'Model that ran');
        assert.equal(text(c), '—', `${m}: unknown is a dash`);
        assert.match(c, why);
    }
    assert.match(board, /Model that ran is the model each run says answered/);
});

// The twin of Bench's gate (tickets.sampleCheck): the page marks the rows the gate calls not enough data, and only those.
test('not-enough-data: the page marks a failed try, an unknown failed count or too few timed tries, as the gate does', async () => {
    const { evaluateGate } = require('../server/bench/server/bench/tickets');
    const timed = { cold: { n: 3, unmeasured: 0, median: 9000, q1: 8500, q3: 10500, iqr: 2000 }, warm: { n: 6, unmeasured: 0, median: 1200, q1: 1100, q3: 1300, iqr: 200 } };
    const clean = { ...base, model: 'maker/clean', runs: 3, k: 3, tickets: 3, task_trials: 9, per_ticket: undefined, insufficient_trials: false, failed_attempts: 0, failed_n: 9, latency: timed };
    const rows = [
        clean,
        { ...clean, model: 'maker/crash', failed_attempts: 1 },
        { ...clean, model: 'maker/old', failed_attempts: null, failed_n: 0 },
        { ...clean, model: 'maker/once', tickets: 1, task_trials: 3, failed_n: 3, latency: { cold: { n: 1, unmeasured: 0, median: null }, warm: { n: 2, unmeasured: 0, median: null } } },
    ];
    const board = await boardFor(rows);
    assert.ok(!/not enough data/.test(cell(row(board, 'maker/clean'), 'Model')), 'a full, clean sample has no mark');
    const crash = cell(row(board, 'maker/crash'), 'Model');
    assert.match(crash, /not enough data/);
    assert.match(crash, /title="1 failed attempt"/);
    assert.match(cell(row(board, 'maker/old'), 'Model'), /title="failed attempts not recorded"[^>]*>not enough data/);
    assert.match(cell(row(board, 'maker/once'), 'Model'), /cold time measured 1 time, need at least 3; warm time measured 2 times, need at least 3/);
    const gate = evaluateGate(rows, { min_pass_at_1: 0.5 });
    assert.deepEqual(rows.map((r) => /not enough data/.test(cell(row(board, r.model), 'Model'))), gate.verdicts.map((v) => !v.sample.enough), 'page and gate agree row by row');
    assert.match(board, /Not enough data marks a row/);
});
