'use strict';
// The Bench board policy on Compare's side (item 73, review #258): a model opt-out reaches the boards Compare keeps
// warm or stale, the Ranking tab shows the measured prices and times, and a wholly unmeasured Total cost is not drawn.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBenchClient } = require('../server/ai-bench');
const { createAi } = require('../server/ai-data');
const views = require('../server/ai-views');

const quiet = { warn() {}, info() {} };
const okJson = (body) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) });
const down = () => ({ ok: false, status: 503, headers: { get: () => 'application/problem+json' }, json: async () => ({ status: 503 }), text: async () => '{"status":503}' });

test('a warm Bench board read under other opt-outs is dropped and read again (review #258 (1))', async () => {
    let calls = 0;
    let rows = [{ subject: 'alpha-1' }, { subject: 'beta-2' }];
    const fetchImpl = async () => { calls++; return okJson({ board: { kind_id: 'chat.arena', type: 'cost', rows } }); };
    let opted = [];
    const bench = createBenchClient({ fetchImpl, now: () => 0, log: quiet, optOuts: async () => opted });
    const first = await bench.board('chat.arena', 'cost');
    assert.deepEqual(first.data.board.rows.map((r) => r.subject), ['alpha-1', 'beta-2']);
    await bench.board('chat.arena', 'cost');
    assert.equal(calls, 1, 'the same policy serves the warm copy');
    opted = ['beta-2'];
    rows = [{ subject: 'alpha-1' }];
    const after = await bench.board('chat.arena', 'cost');
    assert.equal(calls, 2, 'a new opt-out drops the warm copy at once');
    assert.deepEqual(after.data.board.rows.map((r) => r.subject), ['alpha-1']);
});

test('a stale Bench copy read under other opt-outs is never served while Bench is down (review #258 (1))', async () => {
    let failing = false;
    const fetchImpl = async () => (failing ? down() : okJson({ board: { kind_id: 'chat.arena', type: 'cost', rows: [{ subject: 'beta-2' }] } }));
    let opted = [];
    let now = 0;
    const bench = createBenchClient({ fetchImpl, now: () => now, log: quiet, optOuts: async () => opted });
    assert.ok(await bench.board('chat.arena', 'cost'));
    failing = true;
    now = 61_000;
    const stale = await bench.board('chat.arena', 'cost');
    assert.deepEqual(stale.data.board.rows.map((r) => r.subject), ['beta-2'], 'under the same policy the last copy still serves');
    opted = ['beta-2'];
    now = 200_000;
    assert.equal(await bench.board('chat.arena', 'cost'), null, 'a copy from before the opt-out is not served: unavailable, not stale');
});

test('a revalidated read keeps the opt-out policy and joins the refresh already running under it (main #293 merged)', async () => {
    let calls = 0;
    let release = null;
    let answer = [{ id: 'suite-a', kind: 'codes.ticket' }];
    const fetchImpl = async () => {
        calls++;
        const body = okJson({ benchmarks: answer });
        if (calls === 1) return body;
        return new Promise((resolve) => { release = () => resolve(body); });
    };
    let now = 0;
    const bench = createBenchClient({ fetchImpl, now: () => now, log: quiet, optOuts: async () => ['beta-2'] });
    assert.ok(await bench.benchmarks({ kind: 'codes.ticket' }));
    now = 61_000;
    answer = [];
    const behind = await bench.benchmarks({ kind: 'codes.ticket' });
    assert.deepEqual(behind.data.benchmarks.map((b) => b.id), ['suite-a'], 'a plain read past its minute serves the last copy and refreshes behind it');
    const pending = bench.benchmarks({ kind: 'codes.ticket', revalidate: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2, 'the revalidated read joins the refresh started under the same opt-outs');
    release();
    const fresh = await pending;
    assert.equal(fresh.stale, false);
    assert.deepEqual(fresh.data.benchmarks, [], 'and answers with that refresh, not the copy past its minute');
});

test('a failed opt-out read keeps the last policy seen, and no optOuts keeps the old behaviour', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return okJson({ kinds: [] }); };
    let fail = false;
    const bench = createBenchClient({ fetchImpl, now: () => 0, log: quiet, optOuts: async () => { if (fail) throw new Error('db away'); return ['x']; } });
    await bench.kinds();
    fail = true;
    await bench.kinds();
    assert.equal(calls, 1, 'an unreadable policy is the last one seen');
    const plain = createBenchClient({ fetchImpl, now: () => 0, log: quiet });
    assert.equal(await plain.policy(), '');
});

test('the /ai comparison built under other opt-outs is rebuilt (review #258 (1))', async () => {
    let kindsCalls = 0;
    let policy = '';
    const bench = {
        kinds: async () => { kindsCalls++; return { data: { kinds: [] }, at: null, stale: false }; },
        board: async () => null,
        policy: async () => policy,
    };
    const ai = createAi({ bench, catalogue: { catalog: async () => null, market: async () => null }, fetchImpl: async () => down(), log: quiet, now: () => '2026-12-21T00:00:00.000Z' });
    await ai.comparison();
    await ai.comparison();
    assert.equal(kindsCalls, 1, 'the same policy serves the cached comparison');
    policy = 'beta-2';
    await ai.comparison();
    assert.equal(kindsCalls, 2, 'a new opt-out rebuilds it');
});

test('the Ranking tab reads the measured prices and times from the cost board (review #258 (4))', async () => {
    const asked = [];
    const bench = {
        isKindId: () => true,
        kinds: async () => ({ data: { kinds: [{ id: 'chat.arena', name: 'Arena' }] } }),
        board: async (kindId, type) => { asked.push(type); return { data: { board: { rows: [] } } }; },
        benchmarks: async () => null, runs: async () => null, overview: async () => null, rankings: async () => null,
    };
    const ai = createAi({ bench, catalogue: { catalog: async () => null, market: async () => null }, fetchImpl: async () => down(), log: quiet });
    const data = await ai.kindBoard('chat.arena', 'elo');
    assert.deepEqual(asked.sort(), ['cost', 'elo'], 'the elo tab asks for the cost board too');
    assert.ok(data.cost, 'and passes it to the page');
});

const eloRow = (subject, elo) => ({ subject, elo, games: 40, wins: 20, losses: 20, ties: 0, win_rate: 0.5, ci_lower: elo - 20, ci_upper: elo + 20, rank: 1, rank_lo: 1, rank_hi: 2 });

test('the Ranking shows each model\'s measured median price and time, and unmeasured stays a dash (review #258 (4))', () => {
    const html = String(views.boardPage({
        kindId: 'chat.arena', kind: { id: 'chat.arena', name: 'Arena', judge: 'human_pairwise', room: 'exchange' }, tab: 'elo',
        board: { data: { board: { rows: [eloRow('alpha-1', 1100), eloRow('beta-2', 1000)] } } },
        cost: { data: { board: { rows: [{ subject: 'alpha-1', median_cost_usd: 0.0042, median_ms: 1500 }, { subject: 'beta-2', median_cost_usd: null, median_ms: null }] } } },
    }));
    assert.ok(html.includes('Cost/run'), 'the price column is drawn');
    assert.ok(html.includes('Speed/run'), 'the time column is drawn');
    assert.ok(html.includes('0.0042'), 'alpha-1\'s measured price is shown');
    assert.ok(!html.includes('$0.00/run') && !html.includes('$0/run'), 'beta-2\'s unmeasured price is not $0');
    const bare = String(views.boardPage({
        kindId: 'chat.arena', kind: { id: 'chat.arena', name: 'Arena', judge: 'human_pairwise', room: 'exchange' }, tab: 'elo',
        board: { data: { board: { rows: [eloRow('alpha-1', 1100), eloRow('beta-2', 1000)] } } }, cost: null,
    }));
    assert.ok(!bare.includes('Cost/run') && !bare.includes('Speed/run'), 'with nothing measured the columns stay away');
});

test('a wholly unmeasured Total cost column is not drawn; one value earns it back (review #258 (4))', () => {
    const page = (total) => String(views.boardPage({
        kindId: 'chat.arena', kind: { id: 'chat.arena', name: 'Arena', judge: 'human_pairwise', room: 'exchange' }, tab: 'cost',
        board: { data: { board: { rows: [eloRow('alpha-1', 1100)] } } },
        cost: { data: { board: { rows: [{ subject: 'alpha-1', solved: 3, entries: 4, total_cost_usd: total, cost_per_solved: null, median_ms: null }] } } },
    }));
    assert.ok(!page(null).includes('Total cost'), 'all-null Total cost is suppressed');
    assert.ok(page(0.01).includes('Total cost'), 'a measured total earns the column back');
    assert.ok(page(0).includes('Total cost'), 'a measured $0 is a value');
});

test('Cost/Pick/Showcase::known-unknown-zero: a partly priced Total cost is drawn as a marked partial subtotal (review #258 round 4)', () => {
    const page = (row) => String(views.boardPage({
        kindId: 'chat.arena', kind: { id: 'chat.arena', name: 'Arena', judge: 'human_pairwise', room: 'exchange' }, tab: 'cost',
        board: { data: { board: { rows: [eloRow('alpha-1', 1100)] } } },
        cost: { data: { board: { rows: [{ subject: 'alpha-1', solved: 2, entries: 2, cost_per_solved: null, median_ms: null, ...row }] } } },
    }));
    const priced = page({ total_cost_usd: 0.02, total_cost_partial: true, cost_known_entries: 1 });
    assert.match(priced, /\$0\.02 <span class="ai-fine">partial: 1 of 2 priced<\/span>/, '[$0.02, unknown] is a marked partial subtotal');
    const zero = page({ total_cost_usd: 0, total_cost_partial: true, cost_known_entries: 1 });
    assert.match(zero, /\$0 <span class="ai-fine">partial: 1 of 2 priced<\/span>/, '[$0, unknown] is not shown as free');
    const whole = page({ total_cost_usd: 0.04, total_cost_partial: false, cost_known_entries: 2 });
    assert.ok(whole.includes('$0.04') && !whole.includes('partial:'), 'a fully priced total carries no mark');
});

test('the Latest runs tables keep main\'s Model that ran column and leave out a wholly empty Cost or Time (merge of main #327)', () => {
    const run = (id, cost, ms) => ({ id, benchmark_id: 'bmk_1', benchmark_version: 1, model: 'maker/alpha', route: { ran: 'maker/alpha' }, provenance: 'verified', score: 50, cost_usd: cost, ms, created_at: '2026-12-24T10:00:00.000Z' });
    const latest = (html) => { const m = html.match(/<section class="ovk-section"><h2>Latest runs[\s\S]*?<\/section>/); return m ? m[0] : ''; };
    const heads = (html) => [...latest(html).matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
    const kind = (runs) => heads(String(views.boardPage({ kindId: 'chat.arena', kind: { id: 'chat.arena', name: 'Arena', judge: 'human_pairwise', room: 'exchange' }, tab: 'elo', board: { data: { board: { rows: [] } } }, runs: { data: { runs } } })));
    const bench = (runs) => heads(String(views.benchmarkPage({ benchmark: { data: { benchmark: { id: 'bmk_1', title: 'Set', kind: 'chat.arena' }, version: { version: 1 }, definition: { tasks: [{ id: 't1' }] } } }, rankings: { data: { rankings: { entries: [] } } }, runs: { data: { runs } } })));
    for (const page of [kind, bench]) {
        const empty = page([run('r1', null, null), run('r2', null, null)]);
        assert.ok(empty.includes('Model that ran'), 'main\'s Model that ran column stays');
        assert.ok(!empty.includes('Cost') && !empty.includes('Time'), 'no run measured a cost or a time: neither column is drawn');
        const one = page([run('r1', 0, null), run('r2', null, 1200)]);
        assert.ok(one.includes('Cost') && one.includes('Time'), 'one measured value (a $0 too) earns its column back');
        assert.deepEqual(one, ['Model', 'Model that ran', 'Score', 'Cost', 'Time', 'Published', 'How']);
    }
});
