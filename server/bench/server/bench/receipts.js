'use strict';

/**
 * Model receipts (plan 275): which model a slot asked OpenVibe.AI for, and which model OpenVibe.AI says answered.
 *
 * OpenVibe.AI may run another model than the one named (11-17: a gpt-4.1-mini hint ran gpt-5-nano, and a panel of
 * "several" critics was one model). So an entry keeps both on its route, and a round claims several models only when
 * OpenVibe.AI reported at least two different ones among its usable answers.
 *
 * Only a run's own `provenance` is a report, and only when it names both the provider and the model, is not a
 * synthetic stand-in (OpenVibe.AI's stub) and does not name a routing alias (openvibe/auto, economy, …) or a
 * placeholder. The request, the run's echo of it and the answer's own text are never proof of which model answered.
 *
 * receipt: 'matched'     the model that answered is the one asked for
 *          'substituted' OpenVibe.AI answered with another model or another provider
 *          'unpinned'    no model was named; OpenVibe.AI chose and reported it
 *          'unreported'  OpenVibe.AI did not say (in full) which provider and model answered
 *          'synthetic'   OpenVibe.AI's synthetic stand-in answered, not a model
 *          'no_answer'   the call failed, nothing answered
 */

const VERIFIED = new Set(['matched', 'substituted', 'unpinned']);
/** Names that say who routed the call, not which model answered. */
const PLACEHOLDER_MODELS = new Set(['', 'unknown', 'none', 'null', 'undefined', 'ai', 'auto', 'default', 'openvibe', 'router', 'stub', 'synthetic', 'economy', 'balanced', 'fast', 'private', 'cheapest', 'fastest']);
const PLACEHOLDER_PROVIDERS = new Set(['', 'unknown', 'none', 'null', 'undefined', 'ai', 'auto', 'default', 'openvibe', 'router', 'stub', 'synthetic']);

/**
 * Labels a router puts on a model id to say how it routed the call, not which model answered (openrouter's dummy:free and
 * dummy:nitro, an OpenVibe tier as dummy@economy or "dummy (fast)"): one model under two labels is one model.
 */
const ROUTE_LABELS = new Set(['free', 'nitro', 'floor', 'online', 'extended', 'thinking', 'beta', 'exacto', 'economy', 'balanced', 'fast', 'private', 'cheapest', 'fastest', 'auto', 'default']);
const LABELLED = /^(.+?)(?:\s*[:@]\s*([a-z]+)|\s*[([]\s*([a-z]+)\s*[)\]])$/;

/** A name as text, or null: only a non-empty string names anything (a boolean, a number or an object is no identity). */
const clean = (v, n) => (typeof v !== 'string' || v.trim() === '' ? null : v.trim().slice(0, n));

/** A provider's canonical key: lower case, or null for a placeholder. */
function canonProvider(p) {
    const v = clean(p, 80);
    if (!v) return null;
    const k = v.toLowerCase();
    return PLACEHOLDER_PROVIDERS.has(k) ? null : k;
}

/**
 * A model's canonical key: lower case, without the vendor path a router puts before it (openai/gpt-4o → gpt-4o) and
 * without the route labels after it (gpt-4o:free → gpt-4o), or null for a placeholder or one of OpenVibe.AI's routing
 * aliases (openvibe/auto, openvibe/economy, …).
 */
function canonModel(m) {
    const v = clean(m, 120);
    if (!v) return null;
    const k = v.toLowerCase().replace(/\s+/g, ' ');
    if (k === 'openvibe' || k.startsWith('openvibe/')) return null;
    let bare = k.slice(k.lastIndexOf('/') + 1).trim();
    for (let m = bare.match(LABELLED); m && ROUTE_LABELS.has(m[2] || m[3]); m = bare.match(LABELLED)) bare = m[1].trim();
    return PLACEHOLDER_MODELS.has(bare) || ROUTE_LABELS.has(bare) ? null : bare;
}

/** The model a canonical key names, without a dated snapshot or a "latest" tag: two snapshots are one model. */
function familyOf(key) {
    return String(key || '').replace(/[-@_:](?:20\d{2}-?\d{2}-?\d{2}|latest)$/, '');
}

/**
 * Whether the model that answered (a canonical key) is the one asked for: the same name, or a named alias (gpt-4o, or a
 * "latest" tag) answered by its dated snapshot (gpt-4o → gpt-4o-2024-08-06, claude-3-5-sonnet-latest →
 * claude-3-5-sonnet-20241022). A named snapshot must answer as itself.
 */
function answersAs(want, got) {
    if (!want || !got) return false;
    if (want === got) return true;
    const alias = familyOf(want) === want || /[-@_:]latest$/.test(want);
    return alias && familyOf(got) === familyOf(want);
}

/** answersAs for two model names as sent (a vendor path, a route label, any case); a placeholder matches nothing. */
function sameModelAs(asked, answered) {
    return answersAs(canonModel(asked), canonModel(answered));
}

/** The verified identity OpenVibe.AI reported for a run, or null (and why) when it did not report one in full. */
function reportedOf(reported) {
    const r = reported && typeof reported === 'object' ? reported : {};
    if (r.synthetic === true) return { ran: null, why: 'synthetic' };
    const provider = canonProvider(r.provider);
    const model = canonModel(r.model);
    if (!provider || !model) return { ran: null, why: 'unreported' };
    return { ran: { provider: clean(r.provider, 80), model: clean(r.model, 120), id: provider + '/' + model }, why: null };
}

/** The receipt of one call: the slot it asked for and the identity OpenVibe.AI reported (`{ provider, model, synthetic }`). */
function receiptOf(slot, reported) {
    const pinned = slot && canonProvider(slot.provider);
    const requested = pinned ? { provider: clean(slot.provider, 80), model: clean(slot.model, 120) } : null;
    const { ran, why } = reportedOf(reported);
    let receipt;
    if (!ran) receipt = why;
    else if (!requested) receipt = 'unpinned';
    else {
        const wantModel = canonModel(requested.model);
        const gotModel = canonModel(ran.model);
        const sameModel = wantModel == null || answersAs(wantModel, gotModel);
        receipt = sameModel && canonProvider(requested.provider) === canonProvider(ran.provider) ? 'matched' : 'substituted';
    }
    return { requested, ran, receipt };
}

/** The receipt of a call that failed: what was asked for, and that nothing answered. */
function failedReceipt(slot) {
    return { ...receiptOf(slot, null), receipt: 'no_answer' };
}

/** The receipt fields only Bench's own generation writes; a caller-supplied route never carries them. */
const RECEIPT_KEYS = ['requested', 'ran', 'receipt'];
/** A JSON value that may arrive as its text once (a caller's route, a jsonb column read as text). */
const parsed = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/**
 * A route as caller data: an object (a route sent as JSON text is read once; anything else is {}) without the receipt
 * keys, so neither a submitter nor a row a release before receipts wrote verbatim can carry a receipt in it.
 */
function withoutReceipt(route) {
    const r = parsed(route);
    if (!isPlain(r)) return {};
    const out = { ...r };
    for (const k of RECEIPT_KEYS) delete out[k];
    return out;
}

/** The receipt Bench's own generation stores in an entry's `receipt` column, as a column value, or null. */
function receiptColumn(receipt) {
    if (!isPlain(receipt)) return null;
    return { requested: receipt.requested || null, ran: receipt.ran || null, receipt: receipt.receipt || 'unreported' };
}

/** An entry's route as read: the caller's route without receipt keys, and the receipt only from Bench's own column. */
function routeWithReceipt(route, column) {
    const out = withoutReceipt(route);
    const rc = receiptColumn(parsed(column));
    // A stored label may predate today's alias matching. Recompute the two pinned, reported-model labels on read,
    // without changing the saved identities or making an unreported, synthetic or failed receipt verified.
    if (rc && (rc.receipt === 'matched' || rc.receipt === 'substituted')) {
        const label = receiptOf(rc.requested, rc.ran).receipt;
        if (label === 'matched' || label === 'substituted') rc.receipt = label;
    }
    return rc ? { ...out, ...rc } : out;
}

function routeOf(entry) {
    let route = entry && entry.route;
    if (typeof route === 'string') { try { route = JSON.parse(route); } catch { route = null; } }
    return route && typeof route === 'object' ? route : {};
}

/** The identity an entry's receipt verifies (re-checked, so an old or odd row proves nothing), or null. */
function verifiedOf(entry) {
    const route = routeOf(entry);
    if (!VERIFIED.has(route.receipt) || !route.ran) return null;
    return reportedOf(route.ran).ran;
}

/**
 * What a round's answers prove: how many usable answers, how many different models OpenVibe.AI reported among them,
 * how many it substituted or did not report, and whether that is a verified comparison of several models.
 * Entries from before receipts were kept, and any whose identity is unknown, count as unverified and never as a model.
 */
function panelOf(entries) {
    const usable = (entries || []).filter((e) => e && !e.error);
    const models = new Set();
    let unverified = 0;
    let substituted = 0;
    for (const e of usable) {
        const ran = verifiedOf(e);
        if (ran) models.add(familyOf(canonModel(ran.model)));
        else unverified++;
        if (ran && routeOf(e).receipt === 'substituted') substituted++;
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

module.exports = { receiptOf, failedReceipt, reportedOf, verifiedOf, withoutReceipt, receiptColumn, routeWithReceipt, panelOf, panelWarning, routeOf, canonModel, canonProvider, familyOf, sameModelAs };
