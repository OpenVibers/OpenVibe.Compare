'use strict';

/**
 * The daily page's data (GET /api/v1/daily, R5): one day's prompt per design kind and the answers its
 * round produced, named, with errored entries counted instead of shown. A day with no round says so
 * per kind; a bad date is a 400, never a guessed day.
 */

const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { DAILY_KIND_IDS, DAILY_PROMPTS } = require('../server/bench/daily-prompts');
const { separateIcons } = require('../server/bench/svg-check');

const CLOCK = Date.parse('2026-11-01T09:00:00.000Z');
const clock = () => CLOCK;

(async () => {
    const t = await boot({
        now: clock,
        aiOptions: {
            textFor: (body) => {
                const svgBrief = DAILY_PROMPTS['design.svg'].find((pr) => String(body.prompt || '').includes(pr));
                if (svgBrief) {
                    const count = separateIcons(svgBrief) || 1;
                    return `<svg viewBox="0 0 ${count * 28} 24">${Array.from({ length: count }, (_, i) => `<g transform="translate(${i * 28} 0)"><path d="M2 2 L20 20"/></g>`).join('')}</svg>`;
                }
                return '<!doctype html><html><body><h1>Generated output</h1></body></html>';
            },
        },
        env: {
            BENCH_DAILY_ROUNDS: '1',
            BENCH_DAILY_ROUNDS_IN_DRILL: '1',
            BENCH_DAILY_ROUNDS_HOUR_UTC: '8',
            BENCH_DAILY_BUDGET_USD: '1.00',
            BENCH_DAILY_ROUND_ESTIMATE_USD: '0.05',
        },
    });

    await check('a day with rounds answers with prompts and named answers, no payloads', async () => {
        const summary = await t.ctx.daily.runDay({ now: CLOCK });
        assert.strictEqual(summary.created, 9, 'nine rounds: ' + JSON.stringify(summary.rounds));
        for (let i = 0; i < 12; i++) await t.tick();
        const r = await t.get('/api/v1/daily?date=2026-11-01');
        assert.strictEqual(r.status, 200, r.text);
        const body = r.json();
        assert.strictEqual(body.date, '2026-11-01');
        assert.strictEqual(body.kinds.length, 9);
        for (const kind of body.kinds) {
            assert.ok(DAILY_KIND_IDS.includes(kind.kind_id), kind.kind_id);
            assert.strictEqual(kind.prompt, t.ctx.daily.promptFor(kind.kind_id, '2026-11-01'), kind.kind_id + ': the day\'s prompt');
            assert.ok(DAILY_PROMPTS[kind.kind_id].includes(kind.prompt), kind.kind_id + ': a curated prompt');
            assert.strictEqual(kind.status, 'created', kind.kind_id);
            assert.ok(kind.round_id, kind.kind_id + ': round id');
            assert.ok(kind.entries.length >= 2, kind.kind_id + ': at least the pool pair answered: ' + kind.entries.length);
            assert.strictEqual(kind.errored, 0, kind.kind_id);
            for (const e of kind.entries) {
                assert.ok(e.model && e.provider, kind.kind_id + ': named answer ' + JSON.stringify(e));
                assert.match(e.render_url, /^https?:\/\/[^/]+\/render\/w\//, kind.kind_id + ': render url');
                assert.ok(!('payload' in e), kind.kind_id + ': no payload in the API');
            }
            assert.ok(new Set(kind.entries.map((e) => e.model)).size >= 2, kind.kind_id + ': more than one model answered');
        }
    });

    await check('receipt panel proves two different models on daily answers, so Compare does not say not proven', async () => {
        const r = await t.get('/api/v1/daily?date=2026-11-01&x=panel');
        assert.strictEqual(r.status, 200, r.text);
        for (const kind of r.json().kinds) {
            assert.ok(kind.panel, kind.kind_id + ': a panel is emitted for a created round');
            assert.strictEqual(kind.panel.answers, kind.entries.length, kind.kind_id + ': panel covers the answers shown');
            assert.ok(kind.panel.models_verified >= 2, kind.kind_id + ': at least two models are receipt-verified: ' + JSON.stringify(kind.panel));
            assert.strictEqual(kind.panel.unverified, 0, kind.kind_id + ': every answer is receipt-verified');
            assert.strictEqual(kind.panel.substituted, 0, kind.kind_id);
            assert.strictEqual(kind.panel.verified_plural, true, kind.kind_id);
        }
        const empty = await t.get('/api/v1/daily?date=2026-11-02&x=panel');
        assert.strictEqual(empty.status, 200, empty.text);
        for (const kind of empty.json().kinds) assert.strictEqual(kind.panel, null, kind.kind_id + ': no round, no panel');
    });

    await check('an errored entry is counted, not shown as an answer', async () => {
        const row = await t.ctx.s.db.maybe("SELECT round_id FROM bench_daily_rounds WHERE day = '2026-11-01' AND kind_id = 'design.ui'");
        const entry = await t.ctx.s.db.maybe('SELECT id FROM bench_entries WHERE round_id = $1 AND error IS NULL ORDER BY id LIMIT 1', [row.round_id]);
        await t.ctx.s.db.exec('UPDATE bench_entries SET error = $1 WHERE id = $2', ['boom', entry.id]);
        const r = await t.get('/api/v1/daily?date=2026-11-01&x=1');
        assert.strictEqual(r.status, 200, r.text);
        const kind = r.json().kinds.find((k) => k.kind_id === 'design.ui');
        assert.ok(kind.entries.length >= 1, 'usable answers remain');
        assert.ok(!kind.entries.some((e) => e.id === entry.id), 'the errored entry is not shown');
        assert.strictEqual(kind.errored, 1);
    });

    await check('the saved prompt is the record, and failure detail never leaves the service (FIX Compare#252)', async () => {
        await t.ctx.s.db.exec("UPDATE bench_daily_rounds SET prompt = 'SAVED UNIQUE PROMPT 12345' WHERE day = '2026-11-01' AND kind_id = 'design.page'");
        await t.ctx.s.db.exec("UPDATE bench_daily_rounds SET status = 'failed', skip_reason = 'connect ECONNREFUSED 10.0.0.9:5432 internal detail' WHERE day = '2026-11-01' AND kind_id = 'design.svg'");
        await t.ctx.s.db.exec("UPDATE bench_daily_rounds SET status = 'planned' WHERE day = '2026-11-01' AND kind_id = 'design.ui'");
        const r = await t.get('/api/v1/daily?date=2026-11-01&x=saved');
        assert.strictEqual(r.status, 200, r.text);
        const body = r.json();
        assert.strictEqual(body.kinds.find((k) => k.kind_id === 'design.page').prompt, 'SAVED UNIQUE PROMPT 12345', 'saved prompt wins over re-derivation');
        const failed = body.kinds.find((k) => k.kind_id === 'design.svg');
        assert.strictEqual(failed.status, 'failed');
        assert.strictEqual(failed.reason, null, 'internal failure text is not exposed');
        assert.ok(!r.text.includes('10.0.0.9'), 'no internal address in the daily JSON');
        assert.strictEqual(body.kinds.find((k) => k.kind_id === 'design.ui').status, 'pending', 'planned reads as pending, never a raw internal status');
    });

    await check('daily rounds never enter blind voting: their answers are named in public (FIX Compare#252)', async () => {
        const dailyRounds = await t.ctx.s.db.many("SELECT round_id FROM bench_daily_rounds WHERE day = '2026-11-01' AND round_id IS NOT NULL");
        const pair = await t.ctx.battles.pickPair({ subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1', kind: 'all' });
        if (pair) {
            const dailyIds = new Set(dailyRounds.map((x) => x.round_id));
            assert.ok(!dailyIds.has(pair.round_id), 'a daily round was offered as a blind pair: ' + pair.round_id);
        }
    });

    await check('a ballot already issued for a daily round can neither be read nor voted (FIX round 2)', async () => {
        const daily = await t.ctx.s.db.maybe("SELECT round_id, kind_id FROM bench_daily_rounds WHERE day = '2026-11-01' AND round_id IS NOT NULL ORDER BY kind_id LIMIT 1");
        const entries = await t.ctx.s.db.many('SELECT id FROM bench_entries WHERE round_id = $1 AND error IS NULL ORDER BY id LIMIT 2', [daily.round_id]);
        assert.strictEqual(entries.length, 2);
        const battleId = 'bbs_01J8Z3Q4R5S6T7V8W9X0Y1Z2A9';
        await t.ctx.s.db.exec(
            'INSERT INTO bench_battle_seen (id, subject, pair_key, round_id, kind_id, a_entry, b_entry, net_hash, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)',
            [battleId, 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2', [entries[0].id, entries[1].id].sort().join('|'), daily.round_id, daily.kind_id, entries[0].id, entries[1].id, null, new Date(CLOCK).toISOString()]);
        assert.strictEqual(await t.ctx.battles.battleOf(battleId, 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2'), null, 'the issued daily ballot reads as gone');
        const vote = await t.ctx.battles.recordVote({ subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2', battleId, outcome: 'A' });
        assert.deepStrictEqual([vote.ok, vote.status], [false, 404], 'and cannot be voted: ' + JSON.stringify(vote));
    });

    await check('no voting path offers or records a daily round: signed-in, guest, relay, MCP, Showcase (FIX round 3)', async () => {
        const dailyRows = await t.ctx.s.db.many("SELECT round_id, kind_id FROM bench_daily_rounds WHERE day = '2026-11-01' AND round_id IS NOT NULL ORDER BY kind_id");
        const dailyIds = new Set(dailyRows.map((x) => x.round_id));
        assert.ok(dailyIds.size >= 2, 'the day has rounds to guard');
        const target = dailyRows.find((x) => x.kind_id === 'design.page');
        const [left, right] = (await t.ctx.s.db.many('SELECT id FROM bench_entries WHERE round_id = $1 AND error IS NULL ORDER BY id LIMIT 2', [target.round_id])).map((e) => e.id);
        const votes = async () => Number(await t.ctx.s.db.value('SELECT COUNT(*)::int AS n FROM bench_judgements WHERE round_id = ANY($1::text[])', [[...dailyIds]]));
        const carol = t.network.addUser('carol');
        const relay = t.network.serviceToken({ sub: 'svc:design', audience: 'openvibe.bench', cap: ['bench.judgement.cast'] });

        // The store itself: no blind pair is a daily round, for anyone.
        for (const kind of ['design.page', 'design.ui', 'design.svg']) {
            const pair = await t.ctx.bench.nextJudgement({ kind, subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C3' });
            assert.ok(!pair || !dailyIds.has(pair.round.id), kind + ': nextJudgement offered a daily round');
        }
        // Signed in.
        const signed = await t.get('/api/v1/judgements/next?kind=design.page', { as: carol });
        assert.strictEqual(signed.status, 200, signed.text);
        assert.ok(!signed.json().pair && !(signed.json().round && dailyIds.has(signed.json().round.id)), 'signed-in next pair is a daily round: ' + signed.text);
        const signedVote = await t.get('/api/v1/rounds/' + target.round_id + '/judgements', { as: carol, json: { pair: { left, right }, outcome: 'left' } });
        assert.strictEqual(signedVote.status, 409, signedVote.text);
        assert.strictEqual(signedVote.json().code, 'bench.daily_round_not_votable', signedVote.text);
        // A guest (Bench's own cookie).
        const guest = await t.get('/api/v1/judgements/next?kind=design.page');
        assert.strictEqual(guest.status, 204, 'a guest gets no daily round: ' + guest.text);
        // A relayed anonymous voter: neither the next pair nor the vote.
        const relayNext = await t.get('/api/v1/judgements/next?kind=design.page', { bearer: relay, headers: { 'x-ov-voter': 'anon:daily-visitor' } });
        assert.strictEqual(relayNext.status, 204, relayNext.text);
        const relayVote = await t.get('/api/v1/rounds/' + target.round_id + '/judgements', {
            bearer: relay, headers: { 'x-ov-voter': 'anon:daily-visitor' }, json: { pair: { left, right }, outcome: 'left' },
        });
        assert.strictEqual(relayVote.status, 409, relayVote.text);
        assert.strictEqual(relayVote.json().code, 'bench.daily_round_not_votable', relayVote.text);
        // MCP.
        const mcpNext = await t.get('/mcp', { as: carol, json: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bench.next_pair', arguments: { kind: 'design.page' } } } });
        assert.ok(![...dailyIds].some((id) => mcpNext.text.includes(id)), 'MCP next_pair offered a daily round: ' + mcpNext.text);
        await t.get('/mcp', { as: carol, json: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bench.cast_judgement', arguments: { round: target.round_id, kind: 'design.page', left, right, outcome: 'left' } } } });
        // Showcase: not in the gallery, not a round to open, not a vote, as a page or through the API.
        const pairs = await t.get('/api/v1/showcase/pairs?limit=100');
        assert.strictEqual(pairs.status, 200, pairs.text);
        assert.ok(!pairs.json().pairs.some((x) => dailyIds.has(x.id)), 'the showcase gallery lists a daily round');
        // (The showcase pages' GETs are 301s to Compare here; the API and the page's form post still answer.)
        assert.strictEqual((await t.get('/api/v1/showcase/rounds/' + target.round_id)).status, 404);
        const scVote = await t.get('/api/v1/showcase/rounds/' + target.round_id + '/vote', { method: 'POST', as: carol, json: { outcome: 'A' } });
        assert.strictEqual(scVote.status, 404, scVote.text);
        const scGuest = await t.get('/api/v1/showcase/rounds/' + target.round_id + '/vote', { method: 'POST', json: { outcome: 'A' }, secFetchSite: 'same-origin' });
        assert.strictEqual(scGuest.status, 404, scGuest.text);
        const formVote = await t.get('/showcase/round/' + target.round_id, { method: 'POST', as: carol, body: 'outcome=A', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        assert.strictEqual(formVote.status, 302, formVote.text);
        assert.strictEqual(formVote.headers.get('location'), '/showcase', 'the page form treats a daily round as no such round');
        // Whatever the path, nothing was recorded.
        assert.strictEqual(await votes(), 0, 'a vote on a daily round was recorded');
        await assert.rejects(t.ctx.bench.castJudgement({ roundId: target.round_id, judge: 'human_pairwise', pair: { left, right }, outcome: 'left', subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C3' }), (e) => e.code === 'bench.daily_round_not_votable');
    });

    await check('a day with no rounds says not_run per kind, prompts still curated', async () => {
        const r = await t.get('/api/v1/daily?date=2026-11-02');
        assert.strictEqual(r.status, 200, r.text);
        const body = r.json();
        assert.strictEqual(body.kinds.length, 9);
        for (const kind of body.kinds) {
            assert.strictEqual(kind.status, 'not_run', kind.kind_id);
            assert.strictEqual(kind.round_id, null);
            assert.deepStrictEqual(kind.entries, []);
            assert.strictEqual(kind.prompt, t.ctx.daily.promptFor(kind.kind_id, '2026-11-02'), kind.kind_id);
        }
    });

    await check('a bad date is a 400 problem, never a guessed day', async () => {
        for (const q of ['date=2026-13-01', 'date=garbage', 'date=2026-02-30', '', 'date=2026-11-01junk', 'date=2026-11-01T00:00:00Z', 'date=2026-11-01%20']) {
            const r = await t.get('/api/v1/daily' + (q ? '?' + q : ''));
            assert.strictEqual(r.status, 400, q + ': ' + r.text);
            assert.strictEqual(r.json().code, 'bench.daily_bad_date', q);
        }
    });

    await check('stop', async () => { await t.close(); });

    const lean = await boot({
        now: clock,
        env: {
            BENCH_DAILY_ROUNDS: '1',
            BENCH_DAILY_ROUNDS_IN_DRILL: '1',
            BENCH_DAILY_BUDGET_USD: '0.001',
            BENCH_DAILY_ROUND_ESTIMATE_USD: '0.05',
        },
    });
    await check('a budget-skipped day says skipped with the reason, no answers invented', async () => {
        await lean.ctx.daily.runDay({ now: CLOCK });
        const r = await lean.get('/api/v1/daily?date=2026-11-01');
        assert.strictEqual(r.status, 200, r.text);
        for (const kind of r.json().kinds) {
            assert.strictEqual(kind.status, 'skipped', kind.kind_id);
            assert.strictEqual(kind.reason, 'budget', kind.kind_id);
            assert.deepStrictEqual(kind.entries, []);
        }
        await lean.close();
    });

    done();
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
