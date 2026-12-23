'use strict';
/**
 * A live.clip pair is blind until the vote (plan 374): before a person votes, nothing they are given says which picker
 * chose a side — no policy, no models, no title, no recording or timeline, no abstention reason — on the API, the MCP
 * tool and the battle page alike; the reveal page stays shut until they vote; a clip battle has no public embed or
 * share card; a clip round is never in the gallery or the pick. After the vote, the names open for that voter only.
 *   node server/bench/test/live-clip-blind.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
// Everything that would name the picker, the recording or the stretch: the values, and in a voter's pair the fields.
const NAMES = ['moment-picker', 'qwen3-vl-4b', 'smolvlm2-500m', 'The cat walks onto the keyboard', 'Nothing happened worth a clip', 'vod_5021'];
const FIELDS = ['start_ms', '"policy"', '"title"', '"reason"', '"model"', '"provider"'];
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const ALLOWED = new Set(['abstained', 'playback', 'playback_expired']);

function assertBlind(text, where, list = NAMES.concat(FIELDS)) {
    for (const s of list) assert.ok(!text.includes(s), `${where} names ${s} before the vote`);
}

(async () => {
    const t = await boot({ env: { BENCH_ROUNDS_PER_DAY: '100', BENCH_ROUNDS_DAILY: '1000' } });
    const CAPS = ['bench.task.create', 'bench.round.create', 'bench.entry.create'];
    const live = t.network.serviceToken({ sub: 'svc:live', audience: 'openvibe.bench', cap: CAPS, ns: ['rec:vod_*'] });
    const apiVoter = t.network.addUser('api-voter');
    const mcpVoter = t.network.addUser('mcp-voter');
    const pageVoter = t.network.addUser('page-voter');
    const battleVoter = t.network.addUser('battle-voter');
    let battleId;

    const task = await t.get('/api/v1/kinds/live.clip/tasks', { bearer: live, json: { prompt: 'Which clip would you rather share?' } });
    assert.strictEqual(task.status, 201, task.text);
    const rr = await t.get(`/api/v1/tasks/${task.json().task.id}/rounds`, { bearer: live, json: {} });
    assert.strictEqual(rr.status, 201, rr.text);
    const roundId = rr.json().round.id;
    const soon = new Date(Date.now() + 3600_000).toISOString();
    const a = await t.get(`/api/v1/rounds/${roundId}/entries`, { bearer: live, json: { cost_usd: 0.002, payload: {
        source: { recording_id: 'vod_5021', start_ms: 60_000, end_ms: 90_000, language: 'ja', genre: 'irl' },
        playback: { url: 'https://media.openvibe.media/p/abc.mp4?sig=x', expires_at: soon },
        policy: { selector: 'moment-picker', version: 'v1', models: ['qwen3-vl-4b'] },
        title: 'The cat walks onto the keyboard',
    } } });
    assert.strictEqual(a.status, 201, a.text);
    const b = await t.get(`/api/v1/rounds/${roundId}/entries`, { bearer: live, json: { cost_usd: 0.0005, payload: {
        source: { recording_id: 'vod_5021', start_ms: 0, end_ms: 1000 },
        policy: { selector: 'moment-picker', version: 'v2', models: ['smolvlm2-500m'] },
        abstained: true, reason: 'Nothing happened worth a clip.',
    } } });
    assert.strictEqual(b.status, 201, b.text);

    await check('the API pair carries the clip, and nothing that names its picker', async () => {
        const pair = await t.get('/api/v1/judgements/next?kind=live.clip', { as: apiVoter });
        assert.strictEqual(pair.status, 200, pair.text);
        const sides = [pair.json().left, pair.json().right];
        for (const sd of sides) assert.ok(Object.keys(sd.payload).every((k) => ALLOWED.has(k)), JSON.stringify(sd.payload));
        assert.ok(sides.some((sd) => sd.payload.playback && sd.payload.playback.url === 'https://media.openvibe.media/p/abc.mp4?sig=x'), 'the voter still sees the clip');
        assert.ok(sides.some((sd) => sd.payload.abstained === true), 'and that the other picker abstained');
        assertBlind(pair.text, 'the API pair');
        assert.strictEqual((await t.get(`/api/v1/rounds/${roundId}`, { as: apiVoter })).status, 404, 'the round stays shut to a voter who has not voted');
    });

    await check('the MCP tool is blind the same way', async () => {
        const r = await t.get('/mcp', { as: mcpVoter, json: rpc('tools/call', { name: 'bench.next_pair', arguments: { kind: 'live.clip' } }) });
        assert.strictEqual(r.status, 200, r.text);
        assert.ok(r.json().result.structuredContent && r.json().result.structuredContent.left, r.text);
        assertBlind(r.text, 'the MCP pair');
    });

    await check('the battle is blind too: its page, its pair, its reveal before the vote, no embed, no share card', async () => {
        const page = await t.get('/battle?kind=live.clip', { as: pageVoter });
        assert.strictEqual(page.status, 200, page.text);
        battleId = (page.text.match(/data-battle="(bbs_[^"]+)"/) || [])[1];
        assert.ok(battleId, 'a clip battle is shown');
        assert.ok(page.text.includes('https://media.openvibe.media/p/abc.mp4?sig=x'), 'with the clip');
        assertBlind(page.text, 'the battle page', NAMES);
        const early = await t.get(`/battle/revealed/${battleId}`, { as: pageVoter });
        assert.strictEqual(early.status, 403, 'no reveal before the vote');
        assertBlind(early.text, 'the early reveal', NAMES);
        const embed = await t.get(`/embed/battle/${battleId}`);
        assert.strictEqual(embed.status, 404, 'a clip battle has no public embed');
        assertBlind(embed.text, 'the embed');
        assert.strictEqual((await t.get(`/battle/card/${battleId}.svg`)).status, 404, 'nor a share card');
        // The pair the page is drawn from carries nothing else either.
        const pair = await t.ctx.battles.pickPair({ subject: battleVoter.subject, kind: 'live.clip', random: () => 0 });
        assert.ok(pair && pair.kind_id === 'live.clip', 'a clip battle is picked');
        for (const sd of [pair.a, pair.b]) assert.ok(Object.keys(sd.payload).every((k) => ALLOWED.has(k)), JSON.stringify(sd.payload));
    });

    await check('never in general discovery, even when asked for by name: the gallery, the showcase, the pick', async () => {
        const gallery = await t.get('/api/v1/gallery?kind=live.clip');
        assert.strictEqual(gallery.status, 200, gallery.text);
        assert.strictEqual(gallery.json().count, 0, 'no clip round in the gallery');
        assertBlind(gallery.text, 'the gallery', NAMES);
        assert.ok(!(await t.get('/api/v1/gallery')).text.includes(roundId), 'nor in the whole gallery');
        assert.ok(!(await t.get('/api/v1/gallery/facets')).text.includes('live.clip'), 'nor in its filters');
        const showcase = await t.get('/api/v1/showcase/rounds?kind=live.clip');
        assert.ok(!showcase.text.includes(roundId), 'nor in the showcase');
        const pick = await t.get('/api/v1/pick?kind=live.clip');
        assertBlind(pick.text, 'the pick', NAMES);
    });

    await check('nor by its id or its model: the showcase round, the showcase vote, the model summary', async () => {
        // The round id is in every voter's pair; the showcase read and vote are open to anyone, and so is a model.
        assert.strictEqual((await t.get(`/api/v1/showcase/rounds/${roundId}`)).status, 404, 'no showcase read signed out');
        assert.strictEqual((await t.get(`/api/v1/showcase/rounds/${roundId}`, { as: apiVoter })).status, 404, 'nor for a voter');
        const anon = await t.get(`/api/v1/showcase/rounds/${roundId}/vote`, { method: 'POST', json: { outcome: 'A' }, secFetchSite: 'same-origin' });
        assert.strictEqual(anon.status, 404, `no signed-out vote through the showcase (${anon.status})`);
        const cookie = String(anon.headers.get('set-cookie') || '').split(';')[0];
        if (cookie) {
            const read = await t.get(`/api/v1/showcase/rounds/${roundId}`, { cookie });
            assert.strictEqual(read.status, 404, 'and nothing opens for that cookie');
            assertBlind(read.text, 'the showcase read after a signed-out vote', NAMES);
        }
        const anonVotes = await t.ctx.s.db.value("SELECT COUNT(*)::int AS n FROM bench_judgements WHERE round_id = $1 AND voter_kind = 'anon'", [roundId]);
        assert.strictEqual(Number(anonVotes), 0, 'no anonymous vote is stored on a clip round');
        for (const model of ['qwen3-vl-4b', 'smolvlm2-500m']) {
            const m = await t.get(`/api/v1/models/${model}`);
            assert.ok(!m.text.includes(roundId), `the model summary of ${model} lists no clip round`);
            assertBlind(m.text, `the model summary of ${model}`, ['moment-picker', 'vod_5021', 'abc.mp4', 'The cat walks onto the keyboard', 'Nothing happened worth a clip']);
        }
    });

    await check('after the vote, the names open for that voter only', async () => {
        const vote = await t.get('/battle', { as: pageVoter, headers: FORM, body: `battle=${battleId}&outcome=A` });
        assert.strictEqual(vote.status, 303, vote.text);
        const open = await t.get(`/battle/revealed/${battleId}`, { as: pageVoter });
        assert.strictEqual(open.status, 200, open.text);
        assert.ok(open.text.includes('moment-picker@v1') && open.text.includes('moment-picker@v2'), 'both pickers named after the vote');
        assert.strictEqual((await t.get(`/battle/revealed/${battleId}`, { as: apiVoter })).status, 404, 'never to someone else');

        const pair = (await t.get('/api/v1/judgements/next?kind=live.clip', { as: apiVoter })).json();
        const cast = await t.get(`/api/v1/rounds/${roundId}/judgements`, { as: apiVoter, json: { judge: 'human_pairwise', pair: { left: pair.left.id, right: pair.right.id }, outcome: 'left' } });
        assert.strictEqual(cast.status, 201, cast.text);
        const round = await t.get(`/api/v1/rounds/${roundId}`, { as: apiVoter });
        assert.strictEqual(round.status, 200, round.text);
        const versions = round.json().round.entries.map((e) => e.payload.policy && e.payload.policy.version).sort();
        assert.deepStrictEqual(versions, ['v1', 'v2'], 'the round read names the pickers for a person who voted');
        assert.ok(round.json().round.entries.every((e) => !e.payload.playback), 'and still serves no playback');
        assert.strictEqual((await t.get(`/api/v1/rounds/${roundId}`, { as: mcpVoter })).status, 404, 'still shut to a person who has not voted');
        const again = await t.get(`/api/v1/rounds/${roundId}/judgements`, { as: apiVoter, json: { judge: 'human_pairwise', pair: { left: pair.left.id, right: pair.right.id }, outcome: 'right' } });
        assert.ok(again.status >= 400 && again.status < 500, `a second vote on the same round is refused (${again.status})`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
