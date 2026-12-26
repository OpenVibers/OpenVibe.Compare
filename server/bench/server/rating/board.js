'use strict';

/**
 * The board the votes make (spec 3).
 *
 * Every human pairwise vote in Bench is one game between two models. The board is fitted twice over those games:
 * once on the votes alone (raw) and once with the style of each output as covariates (controlled), so a reader can
 * see how much of the ranking is style. The intervals come from a bootstrap of the votes, and models whose
 * intervals overlap share a band.
 *
 * The board is a pure function of the votes, so it is cached on the shape of the vote set and recomputed when a
 * new vote lands. The open dump (/api/v1/datasets/votes.jsonl) carries the same weights, so the board can be
 * re-derived from the file alone.
 *
 * A vote on two answers OpenVibe.AI reported as the same model (exact, or the same id under another provider's prefix,
 * the matchmaker's sameModel) is not a game: it stays in bench_judgements, but not in the board, its vote counts, the
 * voter weights or the open dump. Nor is a vote where one side is "unknown": OpenVibe.AI did not say which model
 * wrote it (the matchmaker's ratedPair).
 */

const style = require('./style');
// Private kinds' votes (live.clip) are never in the open vote dump or the public ratings.
const { PRIVATE_KIND_IDS } = require('../kinds');
const { ratedPair } = require('../bench/matchmaker');
// k>=20 (item 73): the bootstrap board ranks only models with at least this many votes.
const MIN_GAMES = 20;

const num = (v, d = 0) => (v == null || Number.isNaN(Number(v)) ? d : Number(v));

/** The human votes, with the two models and the two styles of each vote. */
async function loadVotes(db) {
    const rows = await db.many(
        `SELECT j.id, j.at, j.kind_id, j.round_id, j.outcome, j.subject, j.question, j.answer,
            l.model AS left_model, l.style_length AS left_length, l.style_markup AS left_markup, l.payload AS left_payload,
            r.model AS right_model, r.style_length AS right_length, r.style_markup AS right_markup, r.payload AS right_payload
          FROM bench_judgements j
          JOIN bench_entries l ON l.id = (j.pair->>'left')
          JOIN bench_entries r ON r.id = (j.pair->>'right')
          WHERE j.judge = 'human_pairwise' AND j.outcome IS NOT NULL AND NOT (j.kind_id = ANY($1::text[]))
          ORDER BY j.at, j.id`, [PRIVATE_KIND_IDS]);
    // Opted-out models (item 73) take every vote they touch out of the board and the open dump.
    const optedOut = new Set((await db.many('SELECT model FROM bench_model_optouts')).map((r) => r.model));
    const out = [];
    for (const row of rows) {
        if (!ratedPair(row.left_model, row.right_model)) continue;
        if (optedOut.has(row.left_model) || optedOut.has(row.right_model)) continue;
        const left = styleOf(row.left_payload, row.left_length, row.left_markup);
        const right = styleOf(row.right_payload, row.right_length, row.right_markup);
        out.push({
            id: row.id,
            at: row.at instanceof Date ? row.at.toISOString() : String(row.at),
            kind_id: row.kind_id,
            round_id: row.round_id,
            outcome: row.outcome,
            question: row.question || null,
            answer: row.answer || null,
            voter: row.subject || null,
            a: { model: row.left_model, length: left.length, markup: left.markup },
            b: { model: row.right_model, length: right.length, markup: right.markup },
        });
    }
    return out;
}

/** The style of an output: the columns when they are there, the payload when they are not (older entries). */
function styleOf(payload, length, markup) {
    if (length != null && markup != null) return { length: num(length), markup: num(markup) };
    let p = payload;
    if (typeof p === 'string') { try { p = JSON.parse(p); } catch { p = {}; } }
    const features = style.styleFeatures(p || {});
    return { length: length == null ? features.length : num(length), markup: markup == null ? features.markup : num(markup) };
}

/** The games the fit reads. */
function gamesOf(votes) {
    const out = [];
    for (const v of votes) {
        const outcome = v.outcome === 'left' ? 'a' : v.outcome === 'right' ? 'b' : v.outcome === 'tie' ? 'tie' : 'both_bad';
        out.push({ id: v.id, a: v.a.model, b: v.b.model, outcome, fa: v.a, fb: v.b, voter: v.voter });
    }
    return out;
}

let cached = null;
const kindCache = new Map();

/** The board, with the fit and the per-vote weights. Cached on the shape of the vote set. */
async function board(ctx, { bootstrap = style.BOOTSTRAP, force = false } = {}) {
    const db = ctx.s.db;
    const votes = await loadVotes(db);
    const sig = (await db.many('SELECT model FROM bench_model_optouts ORDER BY model')).map((r) => r.model).join(',');
    const key = votes.length + ':' + (votes.length ? votes[votes.length - 1].id : '') + ':' + num(bootstrap) + ':' + sig;
    if (!force && cached && cached.key === key && Date.now() - cached.at < 5 * 60_000) return cached.value;
    const games = gamesOf(votes);
    const fit = style.fitRatings(games, { bootstrap, minGames: MIN_GAMES });
    const weights = new Map((fit.vote_weights || []).map((w) => [w.id, w.weight]));
    const enriched = votes.map((v) => ({ ...v, weight: weights.has(v.id) ? weights.get(v.id) : 1 }));
    const value = { fit, votes: enriched, generated_at: new Date().toISOString() };
    cached = { key, at: Date.now(), value };
    return value;
}

/**
 * The board of one kind: the votes of that kind alone, fitted the same way as the whole board. A pick and a watch both
 * ask about one kind at a time, and the band a model sits in there is the band that kind gives it.
 *
 * The votes can be handed in by a caller that needs the boards of several kinds at once (the matchmaker does), so the
 * votes are read once and shared. The cache is the same either way: it is keyed on the votes of the kind, not on
 * where they came from.
 */
async function boardForKind(ctx, kindId, { bootstrap = style.BOOTSTRAP, force = false, votes = null } = {}) {
    const db = ctx.s.db;
    const all = Array.isArray(votes) ? votes : await loadVotes(db);
    const kindVotes = all.filter((v) => String(v.kind_id) === String(kindId));
    const sig = (await db.many('SELECT model FROM bench_model_optouts ORDER BY model')).map((r) => r.model).join(',');
    const key = String(kindId) + ':' + kindVotes.length + ':' + (kindVotes.length ? kindVotes[kindVotes.length - 1].id : '') + ':' + num(bootstrap) + ':' + sig;
    const hit = kindCache.get(String(kindId));
    if (!force && hit && hit.key === key && Date.now() - hit.at < 5 * 60_000) return hit.value;
    const fit = style.fitRatings(gamesOf(kindVotes), { bootstrap, minGames: MIN_GAMES });
    const value = { fit, votes: kindVotes, generated_at: new Date().toISOString() };
    kindCache.set(String(kindId), { key, at: Date.now(), value });
    return value;
}

/**
 * The open dump: one line per vote, with no voter id anywhere. The weight the fit gave the vote is in the line,
 * so the board can be re-derived from the file alone.
 */
function dumpJsonl(result) {
    const lines = result.votes.map((v) => JSON.stringify({
        id: v.id,
        at: v.at,
        kind_id: v.kind_id,
        round_id: v.round_id,
        left: { model: v.a.model, length: v.a.length, markup: v.a.markup },
        right: { model: v.b.model, length: v.b.length, markup: v.b.markup },
        outcome: v.outcome,
        question: v.question,
        answer: v.answer,
        weight: v.weight,
    }));
    return lines.join('\n') + (lines.length ? '\n' : '');
}

/** The board as the page and the API show it. */
function boardView(result) {
    const fit = result.fit;
    return {
        models: fit.models,
        bands: fit.bands,
        effects: fit.effects,
        dropped_covariates: fit.dropped_covariates || [],
        voters: fit.voters,
        votes: fit.votes,
        bootstrap: fit.bootstrap,
        min_games: fit.min_games || 0,
        seed: fit.seed,
        generated_at: result.generated_at,
    };
}

module.exports = { loadVotes, gamesOf, board, boardForKind, dumpJsonl, boardView, styleOf, MIN_GAMES };
