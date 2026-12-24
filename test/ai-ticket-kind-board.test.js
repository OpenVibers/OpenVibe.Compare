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

// Bench as it answers (server/bench/server/bench/registry.js listBenchmarks, overview; http/registry.js): a list is the
// public benchmarks, filtered by ?kind= first, newest first, at most 200; the overview lists at most the 200 newest
// public ones of every kind; a lookup by id answers a public or unlisted one and 404s a private one.
const OTHER = Array.from({ length: 200 }, (_, i) => 'bmk_C' + String(i).padStart(25, '0'));
const UNLISTED = 'bmk_' + '4'.repeat(26);
function capped({ lookupDown = false, listDown = { on: false }, overviewDown = { on: false }, clock = { ms: Date.parse(at) } } = {}) {
    const vis = new Map([[ONE, 'public'], [TWO, 'public'], [UNLISTED, 'unlisted'], ...OTHER.map((id) => [id, 'public'])]);
    // Newest first: the 200 chat benchmarks were published after both ticket suites.
    const all = [...OTHER.map((id) => ({ id, title: id, kind: 'chat.arena' })), { id: UNLISTED, title: 'Unlisted suite', kind: 'codes.ticket' }, { id: TWO, title: 'Suite two', kind: 'codes.ticket' }, { id: ONE, title: 'Suite one', kind: 'codes.ticket' }];
    const listed = (kind, limit) => all.filter((b) => vis.get(b.id) === 'public' && (!kind || b.kind === kind)).slice(0, Math.max(1, Math.min(200, limit || 50)));
    const lookups = [];
    const reads = { list: 0 };
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        const p = u.pathname;
        if (p.startsWith('/api/v1/benchmarks/')) lookups.push(p.split('/').pop());
        if (p === '/api/v1/kinds') return answer({ kinds: [{ id: 'codes.ticket', name: 'Whole tickets', room: 'codes', judge: 'tests' }, { id: 'chat.arena', name: 'Chat', room: 'chat', judge: 'votes' }] });
        if (p === '/api/v1/benchmarks') reads.list += 1;
        if (p === '/api/v1/benchmarks') return listDown.on ? fail() : answer({ benchmarks: listed(u.searchParams.get('kind'), Number(u.searchParams.get('limit'))) });
        if (p === '/api/v1/overview') return overviewDown.on ? fail() : answer({ list: listed(null, 500) });
        if (p.startsWith('/api/v1/benchmarks/')) {
            const id = p.split('/').pop(), b = all.find((x) => x.id === id);
            if (lookupDown === true || (lookupDown && lookupDown.on)) return fail();
            if (!b || vis.get(id) === 'private') return { ...fail(), status: 404 };
            return answer({ benchmark: { ...b, visibility: vis.get(id) }, version: { version: 1 }, definition: { tasks: [{ id: 't1' }] } });
        }
        if (p === '/api/v1/rankings') {
            const id = u.searchParams.get('benchmark');
            if (vis.get(id) === 'private') return { ...fail(), status: 404 };
            // Each suite's score rows name a model of its own (scored/<suite id>), so a board shows whose they are.
            if (u.searchParams.get('metric') !== 'tickets') return answer({ rankings: { metric: 'score', entries: [{ model: `scored/${id}`, score: 0.8, cost_usd: 0.12, ms: 3000, runs: 2, last_run: at }] } });
            return answer({ rankings: { metric: 'tickets', entries: [row(id === ONE ? 'maker/alpha' : 'maker/beta')] } });
        }
        if (p === '/api/v1/runs') return answer({ runs: [] });
        if (p.startsWith('/api/v1/boards/')) return answer({ board: { kind_id: p.split('/').pop(), type: u.searchParams.get('type'), rows: [] } });
        return answer(null);
    };
    return { vis, clock, lookups, reads, ai: createAi({ fetchImpl, log: { warn() {} }, now: () => new Date(clock.ms).toISOString() }) };
}

// Through Compare's own route (/ai/:ref in server/app.js), as a visitor opens it.
async function serve(ai, run) {
    const { createApp } = require('../server/app');
    const server = createApp({ getData: async () => [], getCompute: async () => ({ offers: [], cheapest: {}, expired_count: 0 }), ways: { board: async () => ({}) }, ai, log: { warn() {}, error() {}, info() {}, log() {} } }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try { await run(async (path) => { const res = await fetch(base + path); return { status: res.status, html: await res.text() }; }); }
    finally { await new Promise((r) => server.close(r)); }
}

test('200 newer benchmarks of other kinds do not push a ticket suite off the codes.ticket board', async () => {
    const { ai } = capped();
    await serve(ai, async (get) => {
        const { status, html } = await get('/ai/codes.ticket');
        assert.equal(status, 200);
        const blocks = sections(html);
        assert.deepEqual(blocks.map((b) => (b.match(/<h2>(Whole tickets: [^<]+)/) || [])[1]), ['Whole tickets: Suite two', 'Whole tickets: Suite one']);
        assert.ok(blocks[1].includes('maker/alpha') && blocks[1].includes(`href="/ai/${ONE}"`));
        assert.ok(!html.includes('Unlisted suite'), 'an unlisted suite is never on the board');
    });
});

test('an older public suite the overview no longer lists opens on its own page', async () => {
    const { ai } = capped();
    await serve(ai, async (get) => {
        const { status, html } = await get(`/ai/${ONE}`);
        assert.equal(status, 200);
        assert.match(html, /Suite one/);
        assert.match(html, /<h2>Whole tickets<span class="ovk-count">1<\/span><\/h2>/);
    });
});

test('an unlisted benchmark Bench answers by id is still a 404; so is one made private, once its copy is stale', async () => {
    const { vis, clock, ai } = capped();
    await serve(ai, async (get) => {
        assert.equal((await get(`/ai/${UNLISTED}`)).status, 404, 'unlisted: Bench answers the lookup, Compare does not publish it');
        assert.equal((await get(`/ai/${ONE}`)).status, 200);
        vis.set(ONE, 'private');
        clock.ms += 2 * 60_000;
        await get(`/ai/${ONE}`); // the last copy serves while its refresh runs, as every Bench read does
        assert.equal((await get(`/ai/${ONE}`)).status, 404, 'a lookup that now fails is not read as "still public"');
        clock.ms += 10 * 60_000;
        assert.equal((await get(`/ai/${ONE}`)).status, 404);
    });
});

test('a lookup that fails falls back to the overview: listed is the unavailable page, unlisted a 404', async () => {
    const { vis, ai } = capped({ lookupDown: true });
    vis.set(OTHER[0], 'public');
    await serve(ai, async (get) => {
        const listed = await get(`/ai/${OTHER[0]}`);
        assert.equal(listed.status, 200);
        assert.match(listed.html, /Bench is unavailable/);
        assert.equal((await get(`/ai/${ONE}`)).status, 404, 'what the lookup could not say is not taken as public');
    });
});

// The review's replay on 752e88c5: an older suite made private answered 200 at 120 s (its expired copy served while it
// refreshed), 404 once the refresh failed, and 200 again at 181 s, when the failed refresh's minute was over and the
// five-minute copy still read as fresh. A copy past its minute must be revalidated before it can open a page the
// overview does not list.
test('an older suite made private is a 404 at every moment after its copy expires, never public again', async () => {
    const { vis, clock, ai } = capped();
    const start = clock.ms;
    await serve(ai, async (get) => {
        assert.equal((await get(`/ai/${ONE}`)).status, 200);
        vis.set(ONE, 'private');
        for (const s of [120, 120, 181, 181, 242, 299, 301, 400]) {
            clock.ms = start + s * 1000;
            assert.equal((await get(`/ai/${ONE}`)).status, 404, `at ${s} s`);
        }
        clock.ms = start + 500_000;
        const both = await Promise.all([get(`/ai/${ONE}`), get(`/ai/${ONE}`)]);
        assert.deepEqual(both.map((r) => r.status), [404, 404], 'two reads at once');
    });
});

test('an older public suite still opens once its copy expires, with one lookup for two reads at once', async () => {
    const { clock, lookups, ai } = capped();
    await serve(ai, async (get) => {
        assert.equal((await get(`/ai/${ONE}`)).status, 200);
        clock.ms += 2 * 60_000;
        lookups.length = 0;
        const both = await Promise.all([get(`/ai/${ONE}`), get(`/ai/${ONE}`)]);
        assert.deepEqual(both.map((r) => r.status), [200, 200], 'revalidated as public, not a 404 while it refreshes');
        assert.deepEqual(lookups, [ONE], 'one lookup');
    });
});

test('a lookup that fails after its copy expires does not keep an older suite open', async () => {
    const down = { on: false };
    const { clock, ai } = capped({ lookupDown: down });
    const start = clock.ms;
    await serve(ai, async (get) => {
        assert.equal((await get(`/ai/${ONE}`)).status, 200);
        down.on = true;
        for (const s of [120, 181, 250]) {
            clock.ms = start + s * 1000;
            assert.equal((await get(`/ai/${ONE}`)).status, 404, `at ${s} s`);
        }
    });
});

// The twin path: the codes.ticket board's suite list. Bench's list answers (it drops a suite made private); past its
// minute the board waits for that answer, so the first response after it is already without the suite.
test('a suite made private leaves the codes.ticket board on the first read past the list\'s minute, and stays off', async () => {
    const { vis, clock, ai } = capped();
    await serve(ai, async (get) => {
        assert.match((await get('/ai/codes.ticket')).html, /Whole tickets: Suite one/);
        vis.set(ONE, 'private');
        clock.ms += 2 * 60_000;
        for (const step of [0, 0, 61_000, 120_000]) {
            clock.ms += step;
            assert.doesNotMatch((await get('/ai/codes.ticket')).html, /Suite one/);
        }
    });
});

// The review on b38ae32b: with the suite private and the list's refresh failing, the anonymous board kept its cached
// ticket rows at 120, 181 and 401 s, the first response past the list's minute included. An expired suite block needs a
// fresh public list behind it; without one the board says the tables come back, and shows no suite's rows.
test('a suite made private while the list refresh fails leaves the codes.ticket board at once, never its cached rows', async () => {
    const listDown = { on: false };
    const { vis, clock, ai } = capped({ listDown });
    const start = clock.ms;
    await serve(ai, async (get) => {
        assert.match((await get('/ai/codes.ticket')).html, /Whole tickets: Suite one/);
        vis.set(ONE, 'private');
        listDown.on = true;
        for (const s of [120, 120, 181, 401]) {
            clock.ms = start + s * 1000;
            const { status, html } = await get('/ai/codes.ticket');
            assert.equal(status, 200, `at ${s} s`);
            assert.doesNotMatch(html, /Suite one|maker\/alpha/, `no block and no row of the private suite at ${s} s`);
            assert.match(html, /ticket tables come back as soon as Bench answers/, `at ${s} s`);
        }
        listDown.on = false;
        clock.ms = start + 500_000;
        const html = (await get('/ai/codes.ticket')).html;
        assert.doesNotMatch(html, /Suite one/);
        assert.match(html, /Whole tickets: Suite two/, 'a fresh list brings the public suites back');
    });
});

test('past its minute two codes.ticket boards at once share one list read and both show the public suites', async () => {
    const { clock, reads, ai } = capped();
    await serve(ai, async (get) => {
        assert.match((await get('/ai/codes.ticket')).html, /Whole tickets: Suite one/);
        clock.ms += 30_000;
        reads.list = 0;
        assert.match((await get('/ai/codes.ticket')).html, /Whole tickets: Suite one/);
        assert.equal(reads.list, 0, 'within its minute the list it has is fresh');
        clock.ms += 90_000;
        const both = await Promise.all([get('/ai/codes.ticket'), get('/ai/codes.ticket')]);
        for (const r of both) assert.match(r.html, /Whole tickets: Suite one[\s\S]*maker\/alpha/);
        assert.equal(reads.list, 1, 'one list read for both');
    });
});

// The review's follow-up: after six idle minutes a still-public older suite answered 404 first and 200 on retry. Its
// lookup copy read as stale, so it was never revalidated; the first read must wait for the refresh instead.
test('after six idle minutes a still-public older suite opens on the first read', async () => {
    const { clock, lookups, ai } = capped();
    await serve(ai, async (get) => {
        assert.equal((await get(`/ai/${ONE}`)).status, 200);
        clock.ms += 6 * 60_000;
        lookups.length = 0;
        const both = await Promise.all([get(`/ai/${ONE}`), get(`/ai/${ONE}`)]);
        assert.deepEqual(both.map((r) => r.status), [200, 200]);
        assert.match(both[0].html, /<h2>Whole tickets<span class="ovk-count">1<\/span><\/h2>/);
        assert.deepEqual(lookups, [ONE], 'one lookup for both');
    });
});

// The twin on the suite page: a newer suite the overview lists, made private while the overview's refresh fails. Its
// lookup now 404s and the overview cannot say, so the page is Bench's unavailable state, never the cached suite; once
// the overview answers again, the suite is a 404.
test('a listed suite made private while the overview refresh fails never shows its cached page', async () => {
    const overviewDown = { on: false };
    const { vis, clock, ai } = capped({ overviewDown });
    const NEW = OTHER[0];
    const start = clock.ms;
    await serve(ai, async (get) => {
        const before = await get(`/ai/${NEW}`);
        assert.equal(before.status, 200);
        assert.match(before.html, /No run has been published on this benchmark yet/, 'the suite page, as a visitor saw it');
        vis.set(NEW, 'private');
        overviewDown.on = true;
        for (const s of [120, 120, 181, 401]) {
            clock.ms = start + s * 1000;
            const { html } = await get(`/ai/${NEW}`);
            assert.match(html, /Bench is unavailable/, `at ${s} s`);
            assert.ok(!html.includes('No run has been published') && !html.includes(`${NEW}: AI benchmark`), `nothing of the suite at ${s} s`);
        }
        overviewDown.on = false;
        clock.ms = start + 500_000;
        assert.equal((await get(`/ai/${NEW}`)).status, 404);
    });
});

test('a listed public suite whose lookup fails past its minute still shows, marked stale, on a fresh overview', async () => {
    const down = { on: false };
    const { clock, ai } = capped({ lookupDown: down });
    const NEW = OTHER[0];
    await serve(ai, async (get) => {
        assert.equal((await get(`/ai/${NEW}`)).status, 200);
        down.on = true;
        clock.ms += 2 * 60_000;
        const { status, html } = await get(`/ai/${NEW}`);
        assert.equal(status, 200);
        assert.match(html, /No run has been published on this benchmark yet/, 'the overview Bench answered lists it: public');
    });
});

// The review on 9e52849a: with the list's refresh failing, the board hid a private suite's ticket block but kept its
// score row under "Verified runs on this task kind" (model, score, cost). A suite's score rows need the same fresh
// public list behind them; without one the section says the runs come back and shows no suite's rows.
const verified = (html) => (html.match(/<section class="ovk-section"><h2>Verified runs on this task kind[\s\S]*?<\/section>/) || [''])[0];
test('a suite made private while the list refresh fails leaves the board\'s verified runs too, never its cached score row', async () => {
    const listDown = { on: false };
    const { vis, clock, ai } = capped({ listDown });
    const start = clock.ms;
    await serve(ai, async (get) => {
        const before = verified((await get('/ai/codes.ticket')).html);
        assert.ok(before.includes(`scored/${ONE}`) && before.includes(`scored/${TWO}`), 'both suites\' score rows, as a visitor saw them');
        vis.set(ONE, 'private');
        listDown.on = true;
        for (const s of [120, 120, 181, 401]) {
            clock.ms = start + s * 1000;
            const { status, html } = await get('/ai/codes.ticket');
            assert.equal(status, 200, `at ${s} s`);
            assert.ok(!html.includes(`scored/${ONE}`), `no score row of the private suite at ${s} s`);
            assert.match(verified(html), /verified runs come back as soon as Bench answers/, `at ${s} s`);
        }
        listDown.on = false;
        clock.ms = start + 500_000;
        const html = (await get('/ai/codes.ticket')).html;
        assert.ok(!html.includes(`scored/${ONE}`));
        assert.ok(verified(html).includes(`scored/${TWO}`), 'a fresh list brings the public suites\' rows back');
    });
});

// The twin: every kind board now lists its own kind's suites (older ones too), so the same gate holds off codes.ticket.
test('on another kind board a suite made private while the list refresh fails shows no cached score row', async () => {
    const listDown = { on: false };
    const { vis, clock, ai } = capped({ listDown });
    const OLD = OTHER[199];
    const start = clock.ms;
    await serve(ai, async (get) => {
        assert.ok(verified((await get('/ai/chat.arena')).html).includes(`scored/${OLD}`));
        vis.set(OLD, 'private');
        listDown.on = true;
        const both = await Promise.all([120, 120].map(() => { clock.ms = start + 120_000; return get('/ai/chat.arena'); }));
        for (const s of [181, 401]) { clock.ms = start + s * 1000; both.push(await get('/ai/chat.arena')); }
        for (const { status, html } of both) {
            assert.equal(status, 200);
            assert.ok(!html.includes(`scored/${OLD}`), 'no score row of the private suite');
            assert.match(verified(html), /verified runs come back as soon as Bench answers/);
            assert.doesNotMatch(html, /No results yet/, 'an unread list is not "no results"');
        }
    });
});
