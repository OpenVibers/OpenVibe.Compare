'use strict';
// Plan 71 CMP-02: the codes.ticket kind board (/ai/codes.ticket) shows the Whole tickets table once per ticket suite,
// each linked to its suite page. A suite whose table cannot be read says so; a suite list that cannot be read says so
// instead of showing no suites; another kind neither reads nor shows it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAi } = require('../server/ai-data');
const views = require('../server/ai-views');

const ONE = 'bmk_' + '1'.repeat(26);
const TWO = 'bmk_' + '2'.repeat(26);
const PATCH = 'bmk_' + '3'.repeat(26);
const at = '2026-12-20T10:00:00.000Z';
const answer = (body) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(body), json: async () => body });
const fail = () => ({ ok: false, status: 503, headers: { get: () => 'application/json' }, text: async () => '{}', json: async () => ({}) });
const row = (model, extra = {}) => ({ model, effort: 'high', runs: 3, k: 3, tickets: 1, task_trials: 3, per_ticket: [{ task_id: 't1', trials: 3 }],
    pass_at_1: 1, pass_at_k: 1, solved: 1, cost_n: 3, cost_per_solved: 0.3, failed_n: 3, failed_attempts: 0, insufficient_trials: false,
    latency: { cold: { n: 3, median: 4000, q1: 3000, q3: 5000, iqr: 2000 }, warm: { n: 0, median: null } }, ...extra });

function stub({ listDown = false, down = [] } = {}) {
    const asked = [];
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        const p = u.pathname;
        if (p === '/api/v1/kinds') return answer({ kinds: [{ id: 'codes.ticket', name: 'Whole tickets', room: 'codes', judge: 'tests' }, { id: 'codes.patch', name: 'Patches', room: 'codes', judge: 'tests' }] });
        if (p === '/api/v1/benchmarks') {
            if (listDown) return fail();
            return answer({ benchmarks: [
                { id: ONE, title: 'Suite one', kind: 'codes.ticket' }, { id: TWO, title: 'Suite two', kind: 'codes.ticket' }, { id: PATCH, title: 'Patch set', kind: 'codes.patch' },
            ] });
        }
        if (p === '/api/v1/rankings') {
            const id = u.searchParams.get('benchmark'), metric = u.searchParams.get('metric');
            asked.push(`${id}:${metric}`);
            if (metric !== 'tickets') return answer({ rankings: { entries: [] } });
            if (down.includes(id)) return fail();
            return answer({ rankings: { metric: 'tickets', entries: id === ONE ? [row('maker/alpha', { ran_models: [{ model: 'maker/alpha-2026-12', runs: 3 }], ran_n: 3 })] : [row('maker/beta', { cost_per_solved: null })] } });
        }
        if (p === '/api/v1/runs') return answer({ runs: [] });
        if (p === '/api/v1/overview') return answer({ list: [{ id: ONE, kind: 'codes.ticket', last_run: at }, { id: TWO, kind: 'codes.ticket', last_run: at }] });
        if (p.startsWith('/api/v1/boards/')) return answer({ board: { kind_id: p.split('/').pop(), type: u.searchParams.get('type'), rows: [] } });
        return answer(null);
    };
    return { asked, ai: createAi({ fetchImpl, log: { warn() {} } }) };
}

const sections = (html) => html.match(/<section class="ovk-section"><h2>Whole tickets[\s\S]*?<\/section>/g) || [];
const text = (h) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const cell = (html, model, label) => { const tr = html.split('<tr>').find((r) => r.includes(`>${model}</a>`)); const m = tr && tr.match(new RegExp(`data-label="${label}">([\\s\\S]*?)</t[dh]>`)); return m ? text(m[1]) : null; };

test('the codes.ticket board shows one Whole tickets table per suite, each linked to its suite', async () => {
    const { asked, ai } = stub();
    const html = views.boardPage(await ai.kindBoard('codes.ticket', 'elo'));
    assert.ok(asked.includes(`${ONE}:tickets`) && asked.includes(`${TWO}:tickets`), 'each ticket suite\'s table is read');
    assert.ok(!asked.includes(`${PATCH}:tickets`), 'a benchmark of another kind is not read');
    const blocks = sections(html);
    assert.equal(blocks.length, 2);
    const [one, two] = blocks;
    assert.match(one, /<h2>Whole tickets: Suite one<span class="ovk-count">1<\/span><\/h2>/);
    assert.ok(one.includes(`href="/ai/${ONE}"`), 'the block links its suite page');
    assert.equal(cell(one, 'maker/alpha', 'Cost per solved'), '$0.3');
    assert.equal(cell(one, 'maker/alpha', 'Cold time'), '4 s IQR 2 s');
    assert.ok(!one.includes('maker/beta'), 'each suite shows only its own rows');
    assert.match(two, /<h2>Whole tickets: Suite two/);
    assert.equal(cell(two, 'maker/beta', 'Cost per solved'), '—', 'an unmeasured cost is a dash, never $0');
    // Main's Model that ran column (#292) reaches every suite block: the name its runs said, or a dash, never the asked model.
    assert.equal(cell(one, 'maker/alpha', 'Model that ran').replace(/\s+/g, ''), 'maker/alpha-2026-12');
    assert.equal(cell(two, 'maker/beta', 'Model that ran'), '—', 'a run that did not say is a dash');
});

test('a suite whose table cannot be read says so; the other still shows', async () => {
    const { ai } = stub({ down: [TWO] });
    const [one, two] = sections(views.boardPage(await ai.kindBoard('codes.ticket', 'elo')));
    assert.match(one, /maker\/alpha/);
    assert.match(two, /<h2>Whole tickets: Suite two<\/h2>/);
    assert.match(two, /comes back as soon as Bench answers/);
    assert.ok(!/<table/.test(two), 'no rows and no zeros');
});

test('a suite list that cannot be read says so instead of showing no suites', async () => {
    const { asked, ai } = stub({ listDown: true });
    const blocks = sections(views.boardPage(await ai.kindBoard('codes.ticket', 'elo')));
    assert.equal(blocks.length, 1);
    assert.match(blocks[0], /ticket tables come back as soon as Bench answers/);
    assert.ok(!asked.some((x) => x.endsWith(':tickets')));
});

test('another kind board neither reads nor shows the tickets table', async () => {
    const { asked, ai } = stub();
    const html = views.boardPage(await ai.kindBoard('codes.patch', 'elo'));
    assert.ok(!asked.some((x) => x.endsWith(':tickets')));
    assert.equal(sections(html).length, 0);
});
