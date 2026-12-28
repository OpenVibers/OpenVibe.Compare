'use strict';

/**
 * Model receipts (plan 275): every generated entry keeps the model it asked OpenVibe.AI for beside the model
 * OpenVibe.AI says answered, and a round claims several models only when OpenVibe.AI reported two different ones.
 * The case behind it: production AI ignored a named model (11-17) and a "panel" was one model several times.
 */

const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { receiptOf, panelOf, panelWarning } = require('../server/bench/receipts');
const { revealView } = require('../server/http/battle');

/** A round of three generated answers, read back by the person who made it (the names are open to them). */
async function roundWith(aiOptions, { keep = false } = {}) {
    const t = await boot({ aiOptions });
    const alice = t.network.addUser('alice');
    const task = await t.get('/api/v1/kinds/design.page/tasks', { as: alice, json: { prompt: 'A page for a tiny robot.', public: true } });
    assert.strictEqual(task.status, 201, task.text);
    const queued = await t.get(`/api/v1/tasks/${task.json().task.id}/rounds`, { as: alice, json: {} });
    assert.strictEqual(queued.status, 201, queued.text);
    await t.tick();
    const r = await t.get(`/api/v1/rounds/${queued.json().round.id}`, { as: alice });
    assert.strictEqual(r.status, 200, r.text);
    if (keep) return { t, alice, round: r.json().round };
    await t.close();
    return r.json().round;
}

/** A private eval's runs over a two-prompt suite, each asking for beta/beta-2, read back by their owner. */
async function evalRunsWith(aiOptions, runs = 1) {
    const t = await boot({ aiOptions, env: { BENCH_EVALS_PER_DAY: '5' } });
    const alice = t.network.addUser('alice');
    const created = await t.get('/api/v1/evals', { as: alice, json: { kind_id: 'vision.answer', name: 'Held-out suite', test_suite: [{ prompt: 'What is 2 + 2?' }, { prompt: 'What is 3 + 3?' }] } });
    assert.strictEqual(created.status, 201, created.text);
    const evalId = created.json().eval.id;
    for (let i = 0; i < runs; i++) {
        const run = await t.get(`/api/v1/evals/${evalId}/run`, { as: alice, json: { offers: [{ provider: 'beta', model: 'beta-2' }] } });
        assert.strictEqual(run.status, 202, run.text);
        await t.tick();
    }
    const r = await t.get(`/api/v1/evals/${evalId}/results`, { as: alice });
    assert.strictEqual(r.status, 200, r.text);
    await t.close();
    return r.json().runs;
}

/** The reveal page of the first two answers of a round. */
function revealOf(round) {
    const [a, b] = round.entries;
    return revealView({
        id: 'btl_x', round_id: round.id, kind_id: round.kind_id, prompt: 'A page for a tiny robot.',
        question: { text: 'Better' }, vote: { outcome: 'left' }, a: { ...a, payload: {} }, b: { ...b, payload: {} },
    });
}

(async () => {
    await check('a receipt says whether the model that answered is the one asked for', async () => {
        const slot = { provider: 'beta', model: 'beta-2' };
        assert.strictEqual(receiptOf(slot, { provider: 'beta', model: 'beta-2' }).receipt, 'matched');
        const swapped = receiptOf(slot, { provider: 'acme', model: 'alpha-1' });
        assert.strictEqual(swapped.receipt, 'substituted');
        assert.deepStrictEqual(swapped.requested, { provider: 'beta', model: 'beta-2' });
        assert.deepStrictEqual(swapped.ran, { provider: 'acme', model: 'alpha-1', id: 'acme/alpha-1' });
        assert.strictEqual(receiptOf(slot, {}).receipt, 'unreported', 'the slot name alone is no proof');
        assert.strictEqual(receiptOf({ provider: 'ai', model: null }, { provider: 'gamma', model: 'gamma-3' }).receipt, 'unpinned');
        assert.strictEqual(receiptOf({ provider: 'beta', model: null }, { provider: 'beta', model: 'beta-9' }).receipt, 'matched');
    });

    await check('entries from before receipts, or failed ones, never make a round look like several models', async () => {
        const old = [{ route: { provider: 'acme', model: 'alpha-1' } }, { route: { provider: 'beta', model: 'beta-2' } }];
        const panel = panelOf(old);
        assert.strictEqual(panel.verified_plural, false);
        assert.strictEqual(panel.unverified, 2);
        assert.match(panelWarning(panel), /Not proven to be different models/);
        const one = panelOf([
            { route: { ran: { provider: 'acme', model: 'alpha-1' }, receipt: 'matched' } },
            { route: { ran: { provider: 'beta', model: 'beta-2' }, receipt: 'matched' } },
            { error: 'it failed', route: { requested: { model: 'gamma-3' }, ran: null, receipt: 'no_answer' } },
        ]);
        assert.strictEqual(one.answers, 2, 'a failed entry is not an answer');
        assert.strictEqual(one.verified_plural, true);
        assert.strictEqual(panelWarning(one), null);
    });

    await check('when OpenVibe.AI answers as named, each entry is matched and the round is several verified models', async () => {
        const round = await roundWith({});
        assert.strictEqual(round.entries.length, 3);
        for (const e of round.entries) {
            assert.strictEqual(e.route.receipt, 'matched', JSON.stringify(e.route));
            assert.strictEqual(e.route.ran.model, e.route.requested.model);
        }
        assert.strictEqual(round.panel.models_verified, 3);
        assert.strictEqual(round.panel.verified_plural, true);
        const html = revealOf(round);
        assert.ok(!html.includes('data-panel-warning'), 'no warning on a real comparison');
        assert.ok(!html.includes('Asked for'), 'nothing to add when the model is the one asked for');
    });

    await check('when OpenVibe.AI ignores the named model, the entry keeps both names and the round says it is one model', async () => {
        const round = await roundWith({ substitute: { provider: 'acme', model: 'alpha-1' } });
        assert.strictEqual(round.entries.length, 3);
        const swapped = round.entries.filter((e) => e.route.receipt === 'substituted');
        assert.strictEqual(swapped.length, 2, 'the two slots that named another model');
        for (const e of swapped) {
            assert.strictEqual(e.model, 'alpha-1', 'the label is the model that answered');
            assert.notStrictEqual(e.route.requested.model, 'alpha-1', 'the model asked for is kept');
        }
        assert.deepStrictEqual(
            { models: round.panel.models_verified, substituted: round.panel.substituted, plural: round.panel.verified_plural },
            { models: 1, substituted: 2, plural: false });
        const html = revealOf(round);
        assert.match(html, /data-panel-warning="1">Not a comparison of different models/);
        assert.match(html, /<dt>Asked for<\/dt><dd>(beta \/ beta-2|gamma \/ gamma-3)<\/dd>/);
    });

    await check('when OpenVibe.AI does not say which model answered, nothing is claimed', async () => {
        const round = await roundWith({ noProvenance: true });
        for (const e of round.entries) assert.strictEqual(e.route.receipt, 'unreported');
        assert.strictEqual(round.panel.models_verified, 0);
        assert.strictEqual(round.panel.verified_plural, false);
        const html = revealOf(round);
        assert.match(html, /Not proven to be different models/);
        assert.match(html, /<dt>Confirmed<\/dt><dd>No, not by OpenVibe.AI<\/dd>/);
    });

    await check('verified-source-and-alias: only a full, real provenance is a receipt, and aliases of one model are one model', async () => {
        const slot = { provider: 'beta', model: 'beta-2' };
        // A partial report (a model without its provider) is not a verified identity.
        const partial = receiptOf(slot, { model: 'beta-2' });
        assert.deepStrictEqual({ receipt: partial.receipt, ran: partial.ran }, { receipt: 'unreported', ran: null });
        // OpenVibe.AI's synthetic stand-in is no model at all, whatever it calls itself.
        const synthetic = receiptOf(slot, { provider: 'beta', model: 'beta-2', synthetic: true });
        assert.deepStrictEqual({ receipt: synthetic.receipt, ran: synthetic.ran }, { receipt: 'synthetic', ran: null });
        // A placeholder or a routing alias says who routed the call, not which model answered.
        for (const reported of [{ provider: 'ai', model: 'unknown' }, { provider: 'beta', model: 'unknown' }, { provider: 'beta', model: 'openvibe/auto' }]) {
            assert.strictEqual(receiptOf(slot, reported).receipt, 'unreported', JSON.stringify(reported));
        }
        // The canonical identity: case and a router's vendor path do not make another model; a named alias may answer
        // as its dated snapshot, a named snapshot may not answer as another one.
        const alias = receiptOf({ provider: 'openai', model: 'gpt-4o' }, { provider: 'OpenAI', model: 'openai/gpt-4o-2024-08-06' });
        assert.strictEqual(alias.receipt, 'matched');
        assert.strictEqual(alias.ran.id, 'openai/gpt-4o-2024-08-06');
        assert.strictEqual(receiptOf({ provider: 'openai', model: 'gpt-4o-2024-05-13' }, { provider: 'openai', model: 'gpt-4o-2024-08-06' }).receipt, 'substituted');
        // Two spellings of one model are one model, not a panel of two.
        const spelled = panelOf([
            { route: { ran: { provider: 'openai', model: 'gpt-4o' }, receipt: 'matched' } },
            { route: { ran: { provider: 'openrouter', model: 'openai/GPT-4o-2024-08-06' }, receipt: 'substituted' } },
        ]);
        assert.deepStrictEqual({ models: spelled.models_verified, plural: spelled.verified_plural }, { models: 1, plural: false });
        // An unknown identity is kept apart: it is never counted as one more model.
        const unknown = panelOf([
            { route: { ran: { provider: 'ai', model: 'unknown' }, receipt: 'matched' } },
            { route: { ran: { provider: 'acme', model: 'alpha-1' }, receipt: 'matched' } },
            { route: { ran: { model: 'beta-2' }, receipt: 'matched' } },
        ]);
        assert.deepStrictEqual({ models: unknown.models_verified, unverified: unknown.unverified, plural: unknown.verified_plural }, { models: 1, unverified: 2, plural: false });
    });

    await check('verified-source-and-alias: one model under two route labels is one model, not a panel of two', async () => {
        // A router's labels (dummy:free, dummy:nitro, dummy@economy, "dummy (fast)") say how a call was routed, not which model answered.
        const labelled = panelOf([
            { route: { ran: { provider: 'dummy', model: 'dummy:free' }, receipt: 'matched' } },
            { route: { ran: { provider: 'openrouter', model: 'openrouter/dummy:nitro' }, receipt: 'substituted' } },
            { route: { ran: { provider: 'dummy', model: 'dummy@economy' }, receipt: 'matched' } },
            { route: { ran: { provider: 'dummy', model: 'Dummy (fast)' }, receipt: 'matched' } },
        ]);
        assert.deepStrictEqual({ models: labelled.models_verified, plural: labelled.verified_plural }, { models: 1, plural: false });
        assert.match(panelWarning(labelled), /Not a comparison of different models/);
        assert.strictEqual(receiptOf({ provider: 'dummy', model: 'dummy' }, { provider: 'dummy', model: 'dummy:nitro' }).receipt, 'matched');
        // A label alone is no model, and a size tag is not a route label: qwen:7b and qwen:72b stay two models.
        assert.strictEqual(receiptOf({ provider: 'dummy', model: 'dummy' }, { provider: 'dummy', model: 'free' }).receipt, 'unreported');
        const sizes = panelOf([
            { route: { ran: { provider: 'local', model: 'qwen:7b' }, receipt: 'matched' } },
            { route: { ran: { provider: 'local', model: 'qwen:72b' }, receipt: 'matched' } },
        ]);
        assert.strictEqual(sizes.verified_plural, true);
        // The round and its reveal: OpenVibe.AI reports the one model under a different route label for each slot.
        let n = 0;
        const round = await roundWith({ runPatch: () => ({ provenance: { provider: 'dummy', model: ['dummy:free', 'dummy:nitro', 'dummy@economy'][n++ % 3] } }) });
        assert.deepStrictEqual({ models: round.panel.models_verified, plural: round.panel.verified_plural }, { models: 1, plural: false });
        assert.match(revealOf(round), /data-panel-warning="1">Not a comparison of different models/);
    });

    await check('typed-identity: only a name in text is a model or a provider; a boolean, a number or an object is Unknown', async () => {
        const slot = { provider: 'beta', model: 'beta-2' };
        for (const reported of [{ provider: 'beta', model: true }, { provider: true, model: 'beta-2' }, { provider: 'beta', model: 42 }, { provider: 'beta', model: ['beta-2'] }, { provider: 'beta', model: false }]) {
            const r = receiptOf(slot, reported);
            assert.deepStrictEqual({ receipt: r.receipt, ran: r.ran }, { receipt: 'unreported', ran: null }, JSON.stringify(reported));
        }
        // A stored row with such a label proves nothing either.
        const odd = panelOf([
            { route: { ran: { provider: 'acme', model: true }, receipt: 'matched' } },
            { route: { ran: { provider: 'beta', model: 'beta-2' }, receipt: 'matched' } },
        ]);
        assert.deepStrictEqual({ models: odd.models_verified, unverified: odd.unverified, plural: odd.verified_plural }, { models: 1, unverified: 1, plural: false });
        // Through the job: OpenVibe.AI's provenance carries a boolean model label; the entry says unknown, not "true".
        const round = await roundWith({ runPatch: (body, pick) => ({ provenance: { provider: pick.provider, model: true } }) });
        for (const e of round.entries) {
            assert.deepStrictEqual([e.model, e.provider, e.route.receipt, e.route.ran], ['unknown', 'ai', 'unreported', null], JSON.stringify(e.route));
        }
        assert.deepStrictEqual({ models: round.panel.models_verified, plural: round.panel.verified_plural }, { models: 0, plural: false });
        assert.match(revealOf(round), /<dt>Model<\/dt><dd>unknown<\/dd>/);
    });

    await check('verified-source-and-alias: an echo of the request, a partial or a synthetic run is never the model that answered', async () => {
        // The run echoes the model it was asked for, but its provenance names nothing: the request is no proof.
        const echoed = await roundWith({ runPatch: (body) => ({ provenance: {}, model: body.route ? body.route.model : null, provider: body.route ? body.route.provider : null, output: { text: '<p>hi</p>', model: body.route ? body.route.model : null } }) });
        for (const e of echoed.entries) {
            assert.strictEqual(e.route.receipt, 'unreported', JSON.stringify(e.route));
            assert.strictEqual(e.route.ran, null);
            assert.deepStrictEqual([e.model, e.provider], ['unknown', 'ai'], 'the label is not the model asked for');
            assert.ok(e.route.requested && e.route.requested.model, 'what was asked for is kept apart');
        }
        assert.deepStrictEqual({ models: echoed.panel.models_verified, plural: echoed.panel.verified_plural }, { models: 0, plural: false });
        // A provenance that names the model but not the provider: the slot's provider is not put in its place.
        const partial = await roundWith({ runPatch: (body, pick) => ({ provenance: { model: pick.model } }) });
        for (const e of partial.entries) {
            assert.strictEqual(e.route.receipt, 'unreported');
            assert.notStrictEqual(e.provider, e.route.requested.provider, 'the requested provider is not the one that answered');
        }
        assert.strictEqual(partial.panel.verified_plural, false);
        // OpenVibe.AI's synthetic stand-in answered.
        const synthetic = await roundWith({ runPatch: () => ({ synthetic: true }) });
        for (const e of synthetic.entries) assert.strictEqual(e.route.receipt, 'synthetic');
        assert.strictEqual(synthetic.panel.verified_plural, false);
        assert.match(revealOf(synthetic), /synthetic stand-in/);
    });

    await check('verified-source-and-alias: a submitted entry cannot carry a receipt of its own', async () => {
        const { t, alice, round } = await roundWith({ noProvenance: true }, { keep: true });
        try {
            const svc = t.network.serviceToken({ sub: 'svc:games', audience: 'openvibe.bench', cap: ['bench.entry.create'] });
            const forged = await t.get(`/api/v1/rounds/${round.id}/entries`, {
                bearer: svc, json: {
                    provider: 'zeta', model: 'zeta-9', payload: { html: '<p>x</p>' },
                    route: { provider: 'zeta', model: 'zeta-9', ran: { provider: 'zeta', model: 'zeta-9' }, receipt: 'matched', requested: { provider: 'zeta', model: 'zeta-9' } },
                },
            });
            assert.strictEqual(forged.status, 201, forged.text);
            const back = (await t.get(`/api/v1/rounds/${round.id}`, { as: alice })).json().round;
            const entry = back.entries.find((e) => e.model === 'zeta-9');
            assert.ok(entry, 'the submitted entry is there');
            assert.deepStrictEqual([entry.route.ran, entry.route.receipt, entry.route.requested], [undefined, undefined, undefined]);
            assert.strictEqual(back.panel.models_verified, 0, 'a caller-written receipt proves nothing');
        } finally { await t.close(); }
    });

    await check('verified-source-and-alias: a receipt sent inside a route written as JSON text is dropped too', async () => {
        const { t, alice, round } = await roundWith({ noProvenance: true }, { keep: true });
        try {
            const svc = t.network.serviceToken({ sub: 'svc:games', audience: 'openvibe.bench', cap: ['bench.entry.create'] });
            const forge = (model) => ({ provider: model, model, ran: { provider: model, model }, receipt: 'matched', requested: { provider: model, model } });
            // Once as text, and as text inside text: a reader that parses a route must still find no receipt.
            for (const [model, route] of [['zeta-9', JSON.stringify(forge('zeta-9'))], ['omega-7', JSON.stringify(JSON.stringify(forge('omega-7')))]]) {
                const sent = await t.get(`/api/v1/rounds/${round.id}/entries`, { bearer: svc, json: { provider: model, model, payload: { html: '<p>x</p>' }, route } });
                assert.strictEqual(sent.status, 201, sent.text);
            }
            const back = (await t.get(`/api/v1/rounds/${round.id}`, { as: alice })).json().round;
            for (const model of ['zeta-9', 'omega-7']) {
                const entry = back.entries.find((e) => e.model === model);
                assert.ok(entry, 'the submitted entry is there');
                assert.ok(entry.route && typeof entry.route === 'object', 'the route reads back as an object');
                assert.deepStrictEqual([entry.route.ran, entry.route.receipt, entry.route.requested], [undefined, undefined, undefined]);
            }
            assert.strictEqual(back.panel.models_verified, 0, 'a caller-written receipt proves nothing');
            assert.strictEqual(back.panel.verified_plural, false);
        } finally { await t.close(); }
    });

    await check('verified-source-and-alias: Bench\'s own receipts read back on the round, the battle reveal and the showcase', async () => {
        const { t, alice, round } = await roundWith({}, { keep: true });
        try {
            const bob = t.network.addUser('bob');
            assert.strictEqual(round.panel.verified_plural, true, round.panel);
            const battle = await t.ctx.battles.pickPair({ subject: bob.subject, kind: 'design.page', random: () => 0 });
            assert.ok(battle, 'a battle over the round');
            const shown = await t.ctx.battles.battleOf(battle.id);
            assert.deepStrictEqual([shown.a.route.receipt, shown.b.route.receipt], ['matched', 'matched']);
            assert.doesNotMatch(revealView(shown), /data-panel-warning/);
            const showcase = (await t.get(`/api/v1/showcase/rounds/${round.id}`, { as: alice })).json().round;
            assert.deepStrictEqual(showcase.slots.map((x) => x.route.receipt), ['matched', 'matched']);
        } finally { await t.close(); }
    });

    await check('verified-source-and-alias: a route the previous release stored as sent proves nothing, on any read', async () => {
        const { t, alice, round } = await roundWith({ noProvenance: true }, { keep: true });
        try {
            const db = t.store.db;
            // Two submitted entries as the release before this one wrote them: the route kept as sent, receipt keys and all.
            const ids = [];
            for (const model of ['zeta-1', 'zeta-2']) {
                const id = t.store.newId('bte');
                const route = { provider: 'zeta', model, ran: { provider: 'zeta', model }, receipt: 'matched', requested: { provider: 'zeta', model } };
                await db.exec(`INSERT INTO bench_entries (id, round_id, provider, model, route, payload, cost_usd, ms, tokens, error, ui_check, run_id, created_at, style_length, style_markup)
                     VALUES ($1, $2, 'zeta', $3, $4::jsonb, '{}'::jsonb, 0, 0, 0, NULL, NULL, NULL, $5::timestamptz, 0, 0)`, [id, round.id, model, JSON.stringify(route), t.store.iso()]);
                ids.push(id);
            }
            const back = (await t.get(`/api/v1/rounds/${round.id}`, { as: alice })).json().round;
            const old = back.entries.filter((e) => ids.includes(e.id));
            assert.strictEqual(old.length, 2);
            assert.ok(old.every((e) => e.route.receipt === undefined && e.route.ran === undefined), 'no receipt read from a route');
            assert.deepStrictEqual([back.panel.models_verified, back.panel.verified_plural], [0, false]);
            // The battle reveal of exactly those two.
            const seen = t.store.newId('bbs');
            await db.exec(`INSERT INTO bench_battle_seen (id, subject, pair_key, round_id, kind_id, a_entry, b_entry, net_hash, at)
                 VALUES ($1, 'usr_x', $2, $3, $4, $5, $6, NULL, $7::timestamptz)`, [seen, ids.join('|'), round.id, round.kind_id, ids[0], ids[1], t.store.iso()]);
            const battle = await t.ctx.battles.battleOf(seen);
            assert.deepStrictEqual([battle.a.route.receipt, battle.b.route.receipt], [undefined, undefined]);
            assert.match(revealView(battle), /Not proven to be different models/);
        } finally { await t.close(); }
    });

    await check('battle-eval-receipts: a switched or unreported provider keeps the request and the answer apart on the reveal', async () => {
        // OpenVibe.AI answers with the model asked for, through another provider.
        const switched = await roundWith({ runPatch: (body, pick) => ({ provenance: { provider: 'other', model: pick.model } }) });
        const sw = switched.entries.find((e) => e.route.requested && e.route.requested.provider === 'beta');
        assert.strictEqual(sw.route.receipt, 'substituted');
        assert.deepStrictEqual([sw.provider, sw.model], ['other', 'beta-2'], 'the label is what answered');
        assert.deepStrictEqual(sw.route.requested, { provider: 'beta', model: 'beta-2' }, 'the request is kept apart');
        const swRound = { ...switched, entries: [sw, switched.entries.find((e) => e !== sw)] };
        assert.match(revealOf(swRound), /data-receipt="substituted"><dt>Asked for<\/dt><dd>beta \/ beta-2<\/dd>/);
        // OpenVibe.AI names the model but not the provider: the reveal does not claim the request ran.
        const partial = await roundWith({ runPatch: (body, pick) => ({ provenance: { model: pick.model } }) });
        const pa = partial.entries.find((e) => e.route.requested && e.route.requested.provider === 'beta');
        const paRound = { ...partial, entries: [pa, partial.entries.find((e) => e !== pa)] };
        const html = revealOf(paRound);
        assert.match(html, /<dt>Model<\/dt><dd>unknown<\/dd><\/div><div data-requested="1"><dt>Asked for<\/dt><dd>beta \/ beta-2<\/dd><\/div><div data-receipt="unreported"><dt>Confirmed<\/dt>/);
        assert.match(html, /Not proven to be different models/);
    });

    await check('battle-eval-receipts: an eval keeps what it asked for and what answered, also for a failed call and a retry', async () => {
        // The first call fails upstream, the second answers through another provider; then the run is retried.
        const runs = await evalRunsWith({
            failWhen: (body, n) => n === 0,
            runPatch: (body, pick) => ({ provenance: { provider: 'other', model: pick.model } }),
        }, 2);
        assert.strictEqual(runs.length, 2);
        const byTime = runs.slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
        const all = byTime.flatMap((r) => r.results);
        assert.strictEqual(all.length, 4);
        const failed = all.filter((x) => x.error);
        assert.strictEqual(failed.length, 1, 'one call failed');
        assert.deepStrictEqual([failed[0].receipt, failed[0].ran, failed[0].requested], ['no_answer', null, { provider: 'beta', model: 'beta-2' }]);
        for (const x of all.filter((y) => !y.error)) {
            assert.strictEqual(x.receipt, 'substituted', JSON.stringify(x));
            assert.deepStrictEqual(x.requested, { provider: 'beta', model: 'beta-2' });
            assert.deepStrictEqual([x.ran.provider, x.ran.model, x.provider, x.model], ['other', 'beta-2', 'other', 'beta-2']);
        }
        // The failed run's receipts are still there after the retry: each run keeps its own.
        assert.ok(byTime.every((r) => r.status === 'ready' && r.results.length === 2));
    });

    await check('per-viewer-no-store: a revealed round is never kept by a shared cache', async () => {
        const { t, alice, round } = await roundWith({}, { keep: true });
        try {
            assert.ok(round.panel, 'the creator sees the names and the panel');
            const api = await t.get(`/api/v1/rounds/${round.id}`, { as: alice });
            assert.strictEqual(api.status, 200, api.text);
            assert.ok(!api.json().round.blind);
            assert.strictEqual(api.headers.get('cache-control'), 'private, no-store');
            const showcase = await t.get(`/api/v1/showcase/rounds/${round.id}`, { as: alice });
            assert.strictEqual(showcase.status, 200, showcase.text);
            assert.strictEqual(showcase.json().round.revealed, true);
            assert.strictEqual(showcase.headers.get('cache-control'), 'private, no-store');
            const anon = await t.get(`/api/v1/rounds/${round.id}`);
            assert.strictEqual(anon.json().round.blind, true);
            assert.strictEqual(anon.headers.get('cache-control'), 'private, no-store');
        } finally { await t.close(); }
    });

    await check('latest-alias: a "latest" alias answered by its dated snapshot is the model asked for, not a substitute', async () => {
        const latest = { provider: 'anthropic', model: 'claude-3-5-sonnet-latest' };
        assert.strictEqual(receiptOf(latest, { provider: 'anthropic', model: 'claude-3-5-sonnet-20241022' }).receipt, 'matched');
        assert.strictEqual(receiptOf(latest, { provider: 'anthropic', model: 'anthropic/Claude-3-5-Sonnet-2024-10-22' }).receipt, 'matched');
        assert.strictEqual(receiptOf(latest, { provider: 'anthropic', model: 'claude-3-5-sonnet-latest' }).receipt, 'matched');
        assert.strictEqual(receiptOf({ provider: 'openai', model: 'gpt-4o' }, { provider: 'openai', model: 'gpt-4o-2024-08-06' }).receipt, 'matched');
        // Still a substitute: another model, another provider, or a named snapshot answering as another snapshot.
        assert.strictEqual(receiptOf(latest, { provider: 'anthropic', model: 'claude-3-5-haiku-20241022' }).receipt, 'substituted');
        assert.strictEqual(receiptOf(latest, { provider: 'other', model: 'claude-3-5-sonnet-20241022' }).receipt, 'substituted');
        assert.strictEqual(receiptOf({ provider: 'openai', model: 'gpt-4o' }, { provider: 'openai', model: 'gpt-4o-mini-2024-07-18' }).receipt, 'substituted');
        assert.strictEqual(receiptOf({ provider: 'openai', model: 'gpt-4o-2024-05-13' }, { provider: 'openai', model: 'gpt-4o-2024-08-06' }).receipt, 'substituted');
        assert.strictEqual(receiptOf({ provider: 'openai', model: 'gpt-4o-2024-05-13' }, { provider: 'openai', model: 'gpt-4o-latest' }).receipt, 'substituted');
    });

    done();
})();
