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
    { model: 'maker/alpha', effort: 'high', k: 3, pass_at_1: 2 / 3, pass_at_k: 0.5, solved: 2, cost_per_solved: 0.12, failed_attempts: 0, insufficient_trials: false,
        latency: { cold: { n: 3, unmeasured: 0, median: 9000, q1: 8500, q3: 10500, iqr: 2000 }, warm: { n: 2, unmeasured: 1, median: null, q1: null, q3: null, iqr: null } } },
    // Runs stored before Bench recorded failed tries or times: nothing measured, nothing invented.
    { model: 'maker/beta', effort: null, k: 2, pass_at_1: 0, pass_at_k: 0, solved: 0, cost_per_solved: null, failed_attempts: null, insufficient_trials: true },
];

function stub({ ticketsDown = false } = {}) {
    const asked = [];
    const fetchImpl = async (url) => {
        const u = new URL(url);
        const p = u.pathname;
        if (p === '/api/v1/rankings') {
            asked.push(u.searchParams.get('metric'));
            if (u.searchParams.get('metric') === 'tickets') {
                if (ticketsDown) throw new Error('offline');
                return answer({ rankings: { metric: 'tickets', entries } });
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
