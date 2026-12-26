'use strict';

/**
 * The money of a private eval run (plan item 280), in whole nano-US-dollars: the unit OpenVibe.AI settles in, small
 * enough for any real token price and exact as an integer, so a cap, a remainder and a spend never drift.
 *
 *   nanoOf        a typed amount: a finite, non-negative number or decimal string, or null (never a guessed 0)
 *   receiptOf     what an AI run says it cost: known (one well-formed amount, a true 0 included) or unknown
 *                 (no amount, a malformed one, or two fields that disagree)
 *   ceilingNano   the most one task can cost before it is started: the offer's published price per million tokens
 *                 times an upper bound of the tokens it can use
 *   priceOf       the published price of one pinned offer in AI's market feed (the dearest when it is listed twice)
 */

const MAX_NANO = Number.MAX_SAFE_INTEGER;

/** The exact decimal behind a value: digits × 10^-scale, or null when it is not a non-negative finite amount. */
function decimalOf(value) {
    let text;
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value < 0) return null;
        text = String(value);
    } else if (typeof value === 'string') {
        text = value.trim();
        if (!text || text.length > 64) return null;
    } else {
        return null;
    }
    const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,3}))?$/i.exec(text);
    if (!m) return null;
    const fraction = m[2] || '';
    return { digits: BigInt(m[1] + fraction), scale: fraction.length - Number(m[3] || 0) };
}

/** digits × 10^shift as a whole number, rounded up (a spend, a ceiling) or down (a cap, an allowance). */
function shifted(digits, shift, round) {
    if (shift >= 0) {
        if (shift > 30) return null;
        return digits * (10n ** BigInt(shift));
    }
    const d = 10n ** BigInt(-shift);
    const q = digits / d;
    return round === 'up' && digits % d !== 0n ? q + 1n : q;
}

function safe(n) {
    return n != null && n <= BigInt(MAX_NANO) ? Number(n) : null;
}

/** A US-dollar amount in nano-dollars, or null when it is not a typed amount. */
function nanoOf(value, { round = 'up' } = {}) {
    const d = decimalOf(value);
    return d ? safe(shifted(d.digits, 9 - d.scale, round)) : null;
}

/** Nano-dollars as US dollars, for the wire. */
function usdOf(nano) {
    return nano == null ? null : Number(`${nano}e-9`);
}

/**
 * What an AI run says it cost. The fields AI has used are read together: none present, any malformed (text, a
 * boolean, an object, a negative or infinite number) or two that disagree is a cost that is not known.
 */
function receiptOf(run) {
    if (!run || typeof run !== 'object') return { cost: 'unknown', nano: null, reason: 'no_receipt' };
    const usage = run.usage && typeof run.usage === 'object' ? run.usage : {};
    const present = [usage.cost_usd, usage.cost, run.cost_usd, run.cost].filter((v) => v !== undefined && v !== null);
    if (!present.length) return { cost: 'unknown', nano: null, reason: 'not_reported' };
    const amounts = present.map((v) => nanoOf(v, { round: 'up' }));
    if (amounts.some((n) => n == null)) return { cost: 'unknown', nano: null, reason: 'malformed' };
    if (amounts.some((n) => n !== amounts[0])) return { cost: 'unknown', nano: null, reason: 'ambiguous' };
    return { cost: 'known', nano: amounts[0], reason: null };
}

/**
 * The input tokens a prompt can be at most. Byte-level tokenizers make at most one token of every UTF-8 byte, and
 * the chat template adds a few; this bound is never below what a provider can count.
 */
const TEMPLATE_TOKENS = 64;
function inputTokenBound(...texts) {
    return texts.reduce((n, t) => n + Buffer.byteLength(String(t || ''), 'utf8'), TEMPLATE_TOKENS);
}

/** tokens × a price per million tokens, in nano-dollars, rounded up. */
function tokensCost(tokens, price) {
    const d = decimalOf(price);
    if (!d || !Number.isSafeInteger(tokens) || tokens < 0) return null;
    return shifted(BigInt(tokens) * d.digits, 3 - d.scale, 'up');
}

/** The most one task can cost on a priced offer, in nano-dollars; null when the price is not known. */
function ceilingNano({ inputTokens, outputTokens, price }) {
    if (!price || typeof price !== 'object') return null;
    const a = tokensCost(inputTokens, price.in);
    const b = tokensCost(outputTokens, price.out);
    return a == null || b == null ? null : safe(a + b);
}

/** The published price of a pinned offer in the market feed, the dearest of its listings; null when unpriced. */
function priceOf(offers, { provider, model }) {
    if (!provider || provider === 'ai' || !model || !Array.isArray(offers)) return null;
    let best = null;
    for (const o of offers) {
        if (!o || typeof o !== 'object' || String(o.provider || '') !== provider) continue;
        if (String(o.provider_model || '') !== model && String(o.model || '') !== model) continue;
        const p = o.price && typeof o.price === 'object' ? o.price : null;
        const inN = p ? nanoOf(p.in) : null;
        const outN = p ? nanoOf(p.out) : null;
        // A listing without a usable price makes the offer's price unknown: the cheaper listing is not a bound.
        if (inN == null || outN == null) return null;
        if (!best) best = { in: p.in, out: p.out, inN, outN };
        else {
            if (inN > best.inN) { best.in = p.in; best.inN = inN; }
            if (outN > best.outN) { best.out = p.out; best.outN = outN; }
        }
    }
    return best ? { in: best.in, out: best.out } : null;
}

module.exports = { nanoOf, usdOf, receiptOf, inputTokenBound, ceilingNano, priceOf, TEMPLATE_TOKENS };
