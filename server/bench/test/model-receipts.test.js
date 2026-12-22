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
async function roundWith(aiOptions) {
    const t = await boot({ aiOptions });
    const alice = t.network.addUser('alice');
    const task = await t.get('/api/v1/kinds/design.page/tasks', { as: alice, json: { prompt: 'A page for a tiny robot.', public: true } });
    assert.strictEqual(task.status, 201, task.text);
    const queued = await t.get(`/api/v1/tasks/${task.json().task.id}/rounds`, { as: alice, json: {} });
    assert.strictEqual(queued.status, 201, queued.text);
    await t.tick();
    const r = await t.get(`/api/v1/rounds/${queued.json().round.id}`, { as: alice });
    assert.strictEqual(r.status, 200, r.text);
    await t.close();
    return r.json().round;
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
        assert.deepStrictEqual(swapped.ran, { provider: 'acme', model: 'alpha-1' });
        assert.strictEqual(receiptOf(slot, {}).receipt, 'unreported', 'the slot name alone is no proof');
        assert.strictEqual(receiptOf({ provider: 'ai', model: null }, { model: 'gamma-3' }).receipt, 'unpinned');
        assert.strictEqual(receiptOf({ provider: 'beta', model: null }, { provider: 'beta', model: 'beta-9' }).receipt, 'matched');
    });

    await check('entries from before receipts, or failed ones, never make a round look like several models', async () => {
        const old = [{ route: { provider: 'acme', model: 'alpha-1' } }, { route: { provider: 'beta', model: 'beta-2' } }];
        const panel = panelOf(old);
        assert.strictEqual(panel.verified_plural, false);
        assert.strictEqual(panel.unverified, 2);
        assert.match(panelWarning(panel), /Not proven to be different models/);
        const one = panelOf([
            { route: { ran: { model: 'alpha-1' }, receipt: 'matched' } },
            { route: { ran: { model: 'beta-2' }, receipt: 'matched' } },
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
        assert.match(html, /<dt>Asked for<\/dt><dd>(beta-2|gamma-3)<\/dd>/);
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

    done();
})();
