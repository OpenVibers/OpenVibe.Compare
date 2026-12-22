'use strict';

/**
 * Model receipts (plan 275): which model a slot asked OpenVibe.AI for, and which model OpenVibe.AI says answered.
 *
 * OpenVibe.AI may run another model than the one named (11-17: a gpt-4.1-mini hint ran gpt-5-nano, and a panel of
 * "several" critics was one model). So an entry keeps both on its route, and a round claims several models only when
 * OpenVibe.AI reported at least two different ones among its usable answers. A label that came from the request alone,
 * never from OpenVibe.AI's report, is not proof of anything.
 *
 * receipt: 'matched'     the model that answered is the one asked for
 *          'substituted' OpenVibe.AI answered with another model
 *          'unpinned'    no model was named; OpenVibe.AI chose and reported it
 *          'unreported'  OpenVibe.AI did not say which model answered
 *          'no_answer'   the call failed, nothing answered
 */

const clean = (v, n) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** The receipt of one call: the slot it asked for and the model OpenVibe.AI reported (null when it reported none). */
function receiptOf(slot, reported) {
    const pinned = slot && slot.provider && slot.provider !== 'ai';
    const requested = pinned ? { provider: clean(slot.provider, 80), model: clean(slot.model, 120) } : null;
    const r = reported || {};
    const ran = clean(r.model, 120) ? { provider: clean(r.provider, 80), model: clean(r.model, 120) } : null;
    let receipt;
    if (!ran) receipt = 'unreported';
    else if (!requested) receipt = 'unpinned';
    else if ((requested.model == null || same(requested.model, ran.model))
        && (ran.provider == null || same(requested.provider, ran.provider))) receipt = 'matched';
    else receipt = 'substituted';
    return { requested, ran, receipt };
}

/** The receipt of a call that failed: what was asked for, and that nothing answered. */
function failedReceipt(slot) {
    return { ...receiptOf(slot, null), receipt: 'no_answer' };
}

function routeOf(entry) {
    let route = entry && entry.route;
    if (typeof route === 'string') { try { route = JSON.parse(route); } catch { route = null; } }
    return route && typeof route === 'object' ? route : {};
}

/**
 * What a round's answers prove: how many usable answers, how many different models OpenVibe.AI reported among them,
 * how many it substituted or did not report, and whether that is a verified comparison of several models.
 * Entries from before receipts were kept carry no receipt and count as unverified.
 */
function panelOf(entries) {
    const usable = (entries || []).filter((e) => e && !e.error);
    const models = new Set();
    let unverified = 0;
    let substituted = 0;
    for (const e of usable) {
        const route = routeOf(e);
        const ran = route.ran && route.ran.model && route.receipt && route.receipt !== 'unreported' ? route.ran : null;
        if (ran) models.add(String(ran.model).toLowerCase());
        else unverified++;
        if (route.receipt === 'substituted') substituted++;
    }
    return {
        answers: usable.length,
        models_verified: models.size,
        unverified,
        substituted,
        verified_plural: models.size >= 2,
    };
}

/** One sentence when a round is not a verified comparison of several models, or null when it is. */
function panelWarning(panel) {
    if (!panel || panel.verified_plural) return null;
    if (panel.models_verified === 1 && !panel.unverified) {
        return 'Not a comparison of different models: OpenVibe.AI says the same model wrote every answer here.';
    }
    return 'Not proven to be different models: OpenVibe.AI did not confirm which model wrote '
        + (panel.unverified === 1 ? 'one of these answers.' : 'these answers.');
}

module.exports = { receiptOf, failedReceipt, panelOf, panelWarning, routeOf };
