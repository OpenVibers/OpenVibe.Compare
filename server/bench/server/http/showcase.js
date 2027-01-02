'use strict';

/**
 * The showcase surfaces (spec 4 and 5): the gallery of pairs, the live side-by-side compare page, the blind vote and
 * the stats endpoint. The API and the pages read the same data, so a page never promises something the API does
 * not answer. Blindness is the rule: a voter sees two numbered panes (A and B) and no model name until they vote.
 */

const express = require('express');
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { sameOrigin } = require('./same-origin');
const renderLib = require('../bench/render');
const { routeWithReceipt } = require('../bench/receipts');
const { kindById, SHOWCASE_KIND_IDS, isPrivateKind } = require('../kinds');
const { SHOWCASE_TASKS, SHOWCASE_TARGET } = require('../bench/seed-tasks');
const { esc, raw } = require('../render/html');
const { send } = require('../render/layout');
const { namedModel, firstRatedPair } = require('../bench/matchmaker');


const num = (v, d) => (v == null || Number.isNaN(Number(v)) ? d : Number(v));
/** A round that is one of the showcase's pairs: finished, and not a daily round (those are named on the daily page). */
const PAIR_ROUND_SQL = "r.status = 'finished' AND NOT EXISTS (SELECT 1 FROM bench_daily_rounds d WHERE d.round_id = r.id)";

function slotsOf(entries, revealed, kind) {
    return entries.slice(0, 2).map((e, i) => {
        const base = {
            slot: i === 0 ? 'A' : 'B',
            entry_id: e.id,
            render_url: renderLib.RENDER_ORIGIN + '/render/e/' + encodeURIComponent(e.id),
            wrapper_url: renderLib.RENDER_ORIGIN + '/render/w/' + encodeURIComponent(e.id),
            limit_ms: kind ? renderLib.limitMsOf(kind) : renderLib.DEFAULT_LIMIT_MS,
            error: e.error || null,
        };
        if (!revealed) return base;
        return Object.assign({}, base, {
            model: e.model, provider: e.provider, route: e.route || e.receipt ? routeWithReceipt(e.route, e.receipt) : null,
            cost_usd: num(e.cost_usd), ms: num(e.ms), tokens: num(e.tokens),
        });
    });
}

/**
 * The pair a round shows and takes a vote on: the first two good entries, in id order, whose vote a rating counts (the
 * matchmaker's firstRatedPair: two named models, not one model twice). A round without one is no pair: [] (plan 275).
 */
async function entriesOf(db, roundId) {
    const rows = await db.many(
        "SELECT id, provider, model, route, receipt, cost_usd, ms, tokens, error FROM bench_entries WHERE round_id = $1 AND error IS NULL ORDER BY id",
        [roundId]);
    return firstRatedPair(rows) || [];
}

/**
 * Whether a vote is on the pair the voter was shown. A page from this release names it (a and b, the entry ids); a
 * page or client that names none was shown the first two good entries, which is the pair a release before plan 275
 * served: a vote is taken only while that is still the pair, so it is never recorded against an answer nobody saw.
 */
async function shownPair(db, round, body) {
    const b = body && typeof body === 'object' ? body : {};
    const ids = round.slots.map((slot) => slot.entry_id);
    if (b.a != null || b.b != null) return String(b.a || '') === ids[0] && String(b.b || '') === ids[1];
    const legacy = await db.many("SELECT id FROM bench_entries WHERE round_id = $1 AND error IS NULL ORDER BY id LIMIT 2", [round.id]);
    return legacy.length === 2 && legacy[0].id === ids[0] && legacy[1].id === ids[1];
}

async function voteCount(db, roundId) {
    return num(await db.value(
        "SELECT COUNT(*)::int AS n FROM bench_judgements WHERE round_id = $1 AND method = 'human_pairwise'",
        [roundId]));
}

async function loadPairs(ctx, opts) {
    const db = ctx.s.db;
    const kind = opts && opts.kind ? String(opts.kind) : 'all';
    // A private kind (live.clip) is never in the gallery, even when asked for by name.
    const kinds = kind && kind !== 'all' ? (isPrivateKind(kind) ? [] : [kind]) : SHOWCASE_KIND_IDS;
    const limit = Math.min(100, Math.max(1, num(opts && opts.limit, 24)));
    const rows = await db.many(
        "SELECT r.id, r.kind_id, r.created_at, r.created_by, t.prompt, t.task_class FROM bench_rounds r JOIN bench_tasks t ON t.id = r.task_id WHERE " + PAIR_ROUND_SQL + " AND r.kind_id = ANY($1::text[]) ORDER BY r.created_at DESC, r.id LIMIT $2",
        [kinds, limit]);
    const out = [];
    for (const r of rows) {
        const entries = await entriesOf(db, r.id);
        if (entries.length < 2) continue;
        const k = kindById(r.kind_id);
        out.push({
            id: r.id, kind_id: r.kind_id, kind_name: k ? k.name : r.kind_id,
            prompt: r.prompt, task_class: r.task_class, created_at: r.created_at,
            votes: await voteCount(db, r.id), slots: slotsOf(entries, false, k),
        });
    }
    return out;
}

/**
 * The forty showcase tasks and how near each is to a side-by-side vote: its pairs (the pairs list's own rule: a
 * finished, non-daily round whose good outputs hold a pair a vote counts, entriesOf's firstRatedPair), their votes and
 * the newest pair. A round of one model twice is no pair, so it is neither counted nor linked: its page would show no
 * panes. A task with no public row in Bench says so (in_bench: false) instead of passing for one with no pairs yet.
 */
async function loadTasks(ctx) {
    const db = ctx.s.db;
    const rows = await db.many(
        'SELECT id, kind_id, prompt FROM bench_tasks WHERE public = true AND kind_id = ANY($1::text[]) AND prompt = ANY($2::text[])',
        [SHOWCASE_KIND_IDS, SHOWCASE_TASKS.map((t) => t.prompt)]);
    const rounds = rows.length ? await db.many(
        "SELECT r.id, r.task_id, (SELECT COUNT(*)::int FROM bench_judgements j WHERE j.round_id = r.id AND j.method = 'human_pairwise') AS votes FROM bench_rounds r"
        + ' WHERE r.task_id = ANY($1::text[]) AND ' + PAIR_ROUND_SQL
        + ' AND (SELECT COUNT(*) FROM bench_entries e WHERE e.round_id = r.id AND e.error IS NULL) >= 2 ORDER BY r.created_at DESC, r.id',
        [rows.map((r) => r.id)]) : [];
    const good = rounds.length ? await db.many(
        'SELECT id, round_id, model FROM bench_entries WHERE round_id = ANY($1::text[]) AND error IS NULL ORDER BY id',
        [rounds.map((r) => r.id)]) : [];
    const byRound = new Map();
    for (const e of good) { if (!byRound.has(e.round_id)) byRound.set(e.round_id, []); byRound.get(e.round_id).push(e); }
    const pairs = rounds.filter((r) => firstRatedPair(byRound.get(r.id)));
    const tasks = SHOWCASE_TASKS.map((t) => {
        const ids = new Set(rows.filter((r) => r.kind_id === t.kind && r.prompt === t.prompt).map((r) => r.id));
        const mine = pairs.filter((p) => ids.has(p.task_id));
        const k = kindById(t.kind);
        return {
            kind_id: t.kind, kind_name: k ? k.name : t.kind, task_class: t.task_class, prompt: t.prompt,
            in_bench: ids.size > 0, pairs: mine.length, votes: mine.reduce((n, p) => n + num(p.votes, 0), 0),
            newest_round_id: mine.length ? mine[0].id : null,
        };
    });
    const kinds = SHOWCASE_KIND_IDS.map((id) => {
        const of = tasks.filter((t) => t.kind_id === id);
        return { kind_id: id, kind_name: (kindById(id) || {}).name || id, tasks: of.length, with_pairs: of.filter((t) => t.pairs > 0).length, votes: of.reduce((n, t) => n + t.votes, 0) };
    });
    return { target: SHOWCASE_TARGET, count: tasks.length, in_bench: tasks.filter((t) => t.in_bench).length, with_pairs: tasks.filter((t) => t.pairs > 0).length, kinds, tasks };
}

async function loadRound(ctx, id, subject) {
    const db = ctx.s.db;
    const r = await db.maybe(
        "SELECT r.*, t.prompt, t.task_class FROM bench_rounds r JOIN bench_tasks t ON t.id = r.task_id WHERE r.id = $1",
        [String(id || '')]);
    // A daily round is named on the public daily page: the showcase is a blind vote, so it is not one of its pairs.
    // A private kind (live.clip) is never one either, the pairs list's own rule: its round, prompt and vote stay with
    // its submitter and /battle, so the round, its page and its vote answer 404 here as /api/v1/rounds/:id does.
    if (!r || isPrivateKind(r.kind_id) || await db.maybe('SELECT 1 AS one FROM bench_daily_rounds WHERE round_id = $1', [r.id])) return null;
    const entries = await entriesOf(db, r.id);
    if (entries.length < 2) {
        return { id: r.id, kind_id: r.kind_id, kind_name: r.kind_id, prompt: r.prompt, task_class: r.task_class, created_at: r.created_at, votes: 0, voted: false, revealed: false, ready: false, mode: 'script', limit_ms: renderLib.DEFAULT_LIMIT_MS, is_game: r.kind_id === 'games.play', slots: [] };
    }
    const voted = subject
        ? num(await db.value("SELECT COUNT(*)::int AS n FROM bench_judgements WHERE round_id = $1 AND subject = $2", [r.id, subject])) > 0
        : false;
    const revealed = Boolean(voted || (subject && r.created_by === subject));
    const k = kindById(r.kind_id);
    return {
        id: r.id, kind_id: r.kind_id, kind_name: k ? k.name : r.kind_id,
        prompt: r.prompt, task_class: r.task_class, created_at: r.created_at,
        votes: await voteCount(db, r.id), voted, revealed, ready: true,
        mode: k ? renderLib.modeOf(k) : 'script',
        limit_ms: k ? renderLib.limitMsOf(k) : renderLib.DEFAULT_LIMIT_MS,
        is_game: r.kind_id === 'games.play',
        slots: slotsOf(entries, revealed, k),
    };
}

async function loadStats(ctx) {
    const db = ctx.s.db;
    // The same fit as the boards and the shared ratings (store.ratings): eligible games only, a game against an
    // opted-out model taken out of its opponent's record too, and twenty games before a model is listed. The stored
    // incremental Elo still counted the games against opted-out opponents (review #258 (1), (3)).
    const ratings = [];
    for (const kindId of SHOWCASE_KIND_IDS) {
        const board = await ctx.bench.ratings(kindId);
        for (const row of (board && board.rows) || []) ratings.push({ ...row, kind_id: kindId });
    }
    const costs = await db.many(
        "SELECT r.kind_id AS kind_id, e.model AS model, COUNT(*)::int AS entries,"
        + " COUNT(e.cost_usd)::int AS cost_n, SUM(e.cost_usd)::numeric AS total_cost,"
        + " percentile_cont(0.5) WITHIN GROUP (ORDER BY e.cost_usd) AS median_cost,"
        + " percentile_cont(0.5) WITHIN GROUP (ORDER BY e.ms) AS median_ms,"
        + " percentile_cont(0.95) WITHIN GROUP (ORDER BY e.ms) AS p95_ms,"
        + " SUM(e.tokens)::int AS tokens,"
        + " COUNT(*) FILTER (WHERE e.error IS NOT NULL)::int AS errors"
        + " FROM bench_entries e JOIN bench_rounds r ON r.id = e.round_id"
        + " WHERE r.kind_id = ANY($1::text[]) AND e.model IS NOT NULL"
        + " GROUP BY r.kind_id, e.model",
        [SHOWCASE_KIND_IDS]);
    const byKey = new Map();
    for (const c of costs) byKey.set(c.kind_id + '|' + c.model, c);
    const kinds = new Map();
    for (const r of ratings) {
        if (!SHOWCASE_KIND_IDS.includes(r.kind_id)) continue;
        // A counter a release before plan 275 kept for "unknown" (no model named) is no model's rating.
        if (!namedModel(r.subject)) continue;
        const c = byKey.get(r.kind_id + '|' + r.subject) || {};
        const entries = num(c.entries);
        // An unpriced answer leaves the total a marked partial subtotal and every per-entry figure unknown (review #258
        // round 4): [$0.02, unknown] is not a complete $0.02, [$0, unknown] not free.
        const known = Math.min(entries, num(c.cost_n));
        const totalCost = known && c.total_cost != null ? num(c.total_cost) : null;
        const costComplete = entries > 0 && known === entries && totalCost != null;
        const row = {
            kind_id: r.kind_id, model: r.subject, elo: num(r.elo, 1000),
            elo_ci_lower: r.ci_lower == null ? null : num(r.ci_lower),
            elo_ci_upper: r.ci_upper == null ? null : num(r.ci_upper),
            games: num(r.games), wins: num(r.wins), losses: num(r.losses), ties: num(r.ties),
            win_rate: num(r.win_rate), provisional: num(r.games) < 10, entries,
            total_cost_usd: totalCost == null ? null : Math.round(totalCost * 1e6) / 1e6,
            cost_known_entries: known, total_cost_partial: known > 0 && known < entries,
            cost_per_entry_usd: costComplete ? Math.round((totalCost / entries) * 1e6) / 1e6 : null,
            median_cost_usd: costComplete && c.median_cost != null ? num(c.median_cost) : null,
            median_ms: c.median_ms == null ? null : num(c.median_ms),
            p95_ms: c.p95_ms == null ? null : num(c.p95_ms),
            tokens_per_entry: entries && c.tokens != null ? Math.round(num(c.tokens) / entries) : null,
            error_rate: entries ? num(c.errors) / entries : 0,
        };
        if (!kinds.has(r.kind_id)) kinds.set(r.kind_id, []);
        kinds.get(r.kind_id).push(row);
    }
    return { kinds: [...kinds.entries()].map(([id, rows]) => ({ kind_id: id, rows })), generated_at: new Date().toISOString() };
}

function pane(slot, revealed) {
    const frame = '<iframe class="sc-pane-frame" src="' + esc(slot.wrapper_url) + '" title="Output ' + esc(slot.slot) + '"'
        + ' sandbox="' + esc(renderLib.WRAPPER_SANDBOX) + '" referrerpolicy="no-referrer" loading="lazy" data-entry-id="' + esc(slot.entry_id) + '"></iframe>';
    const facts = revealed
        ? '<dl class="sc-pane-facts" data-facts="' + esc(slot.slot) + '">'
        + '<div><dt>Model</dt><dd>' + esc(slot.model) + '</dd></div>'
        + '<div><dt>Provider</dt><dd>' + esc(slot.provider) + '</dd></div>'
        + '<div><dt>Cost</dt><dd>$' + esc(slot.cost_usd) + '</dd></div>'
        + '<div><dt>Time</dt><dd>' + esc(slot.ms) + ' ms</dd></div>'
        + '<div><dt>Tokens</dt><dd>' + esc(slot.tokens) + '</dd></div>'
        + '</dl>'
        : '';
    return '<figure class="sc-pane" data-slot="' + esc(slot.slot) + '" data-entry-id="' + esc(slot.entry_id) + '" data-limit-ms="' + esc(slot.limit_ms) + '">'
        + '<figcaption><span class="sc-pane-label">Pane ' + esc(slot.slot) + '</span>'
        + '<span class="sc-pane-clock" data-clock="' + esc(slot.slot) + '">' + esc(Math.round(slot.limit_ms / 1000)) + 's</span></figcaption>'
        + frame + facts + '</figure>';
}

/**
 * The vote form. A signed-in person votes as themselves. A visitor who has not signed in votes as the anonymous
 * voter their browser holds: one vote per browser, a limit a day, and the pair stays blind until they vote.
 */
function voteForm(round, { signedIn = false, canVote = true } = {}) {
    if (round.revealed) {
        return '<section class="sc-vote sc-vote-done" data-vote-state="revealed">'
            + '<p>Thanks: the identities are open now.</p>'
            + '<p><a href="/showcase/round/' + esc(round.id) + '?share=1">Share this pair</a></p></section>';
    }
    if (!canVote) {
        return '<section class="sc-vote" data-vote-state="signed-out">'
            + '<p><a href="/auth/login?next=' + encodeURIComponent('/showcase/round/' + round.id) + '">Sign in to vote</a></p></section>';
    }
    const note = signedIn
        ? ''
        : '<p class="sc-vote-note" data-vote-note="1">You are voting without signing in: one vote per browser, and a limit a day.</p>';
    const game = round.is_game
        ? '<fieldset class="sc-vote-more"><legend>More fun</legend>'
        + '<label><input type="radio" name="more_fun" value="A"> Pane A</label>'
        + '<label><input type="radio" name="more_fun" value="B"> Pane B</label>'
        + '<label><input type="radio" name="more_fun" value="tie"> Same</label></fieldset>'
        + '<label class="sc-vote-check"><input type="checkbox" name="crashed" value="1"> One of them crashed</label>'
        : '';
    return '<form class="sc-vote" method="post" action="/showcase/round/' + esc(round.id) + '" data-vote-form="1" data-vote-state="' + (signedIn ? 'signed-in' : 'anonymous') + '">'
        + note
        // The pair the voter sees, so the vote is taken on it and no other (shownPair).
        + round.slots.map((slot, i) => '<input type="hidden" name="' + (i === 0 ? 'a' : 'b') + '" value="' + esc(slot.entry_id) + '">').join('')
        + '<fieldset><legend>Which one wins?</legend>'
        + '<label><input type="radio" name="outcome" value="A" required> Pane A</label>'
        + '<label><input type="radio" name="outcome" value="B"> Pane B</label>'
        + '<label><input type="radio" name="outcome" value="tie"> Same</label>'
        + '<label><input type="radio" name="outcome" value="both_bad"> Both bad</label>'
        + '</fieldset>' + game
        + '<button type="submit">Cast the vote</button></form>';
}

function galleryView(pairs) {
    const cards = pairs.map((p) => '<article class="sc-pair" data-round-id="' + esc(p.id) + '" data-kind="' + esc(p.kind_id) + '" data-votes="' + esc(p.votes) + '">'
        + '<h2 class="sc-pair-prompt" data-prompt="1">' + esc(p.prompt) + '</h2>'
        + '<div class="sc-pair-slots">' + p.slots.map((s) => pane(s, false)).join('') + '</div>'
        + '<p class="sc-pair-meta"><span class="sc-kind">' + esc(p.kind_name) + '</span>'
        + '<span class="sc-votes" data-votes="' + esc(p.votes) + '">' + esc(p.votes) + ' votes</span>'
        + '<a class="sc-pair-link" href="/showcase/round/' + esc(p.id) + '">Compare side by side</a></p></article>');
    return '<section class="sc-showcase" data-showcase="pairs">'
        + '<h1>Showcase: two models, the same prompt, side by side</h1>'
        + '<p class="sc-lede">Every pair is one prompt, run on two models. The frames are live and sandboxed: no network, no cookies, and a clock.</p>'
        + (cards.length
            ? '<div class="sc-pairs">' + cards.join('') + '</div>'
            : '<p class="sc-empty">No pairs yet. The first rounds are still generating.</p>')
        + '</section>';
}

function roundView(round, { signedIn = false, canVote = true, note = '' } = {}) {
    const panes = round.slots.map((s) => pane(s, round.revealed)).join('');
    return '<section class="sc-showcase sc-round" data-showcase="round" data-round-id="' + esc(round.id) + '" data-kind="' + esc(round.kind_id) + '">'
        + '<h1 class="sc-round-prompt" data-prompt="1">' + esc(round.prompt) + '</h1>'
        + '<p class="sc-round-meta"><span class="sc-kind">' + esc(round.kind_name) + '</span>'
        + '<span class="sc-votes" data-votes="' + esc(round.votes) + '">' + esc(round.votes) + ' votes</span></p>'
        + (note ? '<p class="sc-vote-note" data-vote-note="1" role="status">' + esc(note) + '</p>' : '')
        + '<div class="sc-round-panes" data-panes="2">' + panes + '</div>'
        + voteForm(round, { signedIn, canVote })
        + '</section>';
}

function createShowcaseRoutes(ctx) {
    const r = asyncRouter();
    const { config, bench, principal } = ctx;
    r.use(express.json({ limit: '64kb' }));
    r.use(principal.middleware);
    const problem = (res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: res.req && res.req.ov });
    const subjectOf = (req) => (req.principal && req.principal.kind === 'user' ? req.principal.subject : null);

    /** Who is looking: the person who is signed in, or the anonymous voter the signed cookie names. */
    async function viewerSubjectOf(req) {
        const person = subjectOf(req);
        if (person) return person;
        try {
            const anon = ctx.anon.resolve(req, req.principal, { mint: false });
            return anon ? anon.subject : null;
        } catch { return null; }
    }

    r.get('/pairs', async (req, res) => {
        try {
            const pairs = await loadPairs(ctx, { kind: req.query.kind, limit: req.query.limit });
            res.set('Cache-Control', 'public, max-age=30');
            return res.json({ count: pairs.length, pairs });
        } catch (err) {
            ctx.log.warn('[OpenVibe.Bench] showcase pairs failed:', (err && err.message) || err);
            return problem(res, 500, 'internal.error', 'Bench could not answer. Try again in a moment.');
        }
    });

    r.get('/tasks', async (req, res) => {
        try {
            const out = await loadTasks(ctx);
            res.set('Cache-Control', 'public, max-age=60');
            return res.json(out);
        } catch (err) {
            ctx.log.warn('[OpenVibe.Bench] showcase tasks failed:', (err && err.message) || err);
            return problem(res, 500, 'internal.error', 'Bench could not answer. Try again in a moment.');
        }
    });

    r.get('/rounds/:id', async (req, res) => {
        try {
            const round = await loadRound(ctx, String(req.params.id || ''), await viewerSubjectOf(req));
            if (!round) return problem(res, 404, 'bench.round_not_found', 'No such round.');
            // The names open per viewer (a voter, or the round's creator): never a shared cache's copy for someone else.
            res.set('Cache-Control', 'private, no-store');
            res.set('Vary', 'Authorization, Cookie');
            return res.json({ round });
        } catch (err) {
            ctx.log.warn('[OpenVibe.Bench] showcase round failed:', (err && err.message) || err);
            return problem(res, 500, 'internal.error', 'Bench could not answer. Try again in a moment.');
        }
    });

    r.post('/rounds/:id/vote', async (req, res) => {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const subject = subjectOf(req);
        const map = { A: 'left', B: 'right', tie: 'tie', both_bad: 'both_bad' };
        const outcome = map[String(b.outcome || '')];
        if (!outcome) return problem(res, 422, 'bench.invalid_outcome', 'The outcome must be A, B, tie or both_bad.');
        const round = await loadRound(ctx, String(req.params.id || ''), null);
        if (!round || !round.ready) return problem(res, 404, 'bench.round_not_found', 'No such round.');
        if (!await shownPair(ctx.s.db, round, b)) {
            return problem(res, 409, 'bench.pair_changed', 'This round shows another pair now. Load it again and vote on what you see.');
        }
        // The voter: the person who is signed in, or the anonymous voter the browser cookie names.
        let voter = null;
        if (subject) {
            if (req.principal.viaSession && !sameOrigin(req, config)) {
                return problem(res, 403, 'bench.cross_site', 'A signed-in request that changes something must come from bench.openvibe.services itself.');
            }
            voter = { subject, voterKind: 'person', extraCreators: [] };
        } else {
            if (!ctx.anon.enabled()) {
                return problem(res, 403, 'bench.anon_disabled', 'Voting without signing in is off at the moment.');
            }
            if (!sameOrigin(req, config)) {
                return problem(res, 403, 'bench.cross_site', 'A vote that changes something must come from bench.openvibe.services itself.');
            }
            const anon = ctx.anon.resolve(req, req.principal);
            if (!anon) return problem(res, 401, 'bench.sign_in_required', 'Sign in at bench.openvibe.services to vote.');
            if (anon.minted) ctx.anon.setCookie(res, anon.opaque);
            voter = {
                subject: anon.subject, voterKind: 'anon', extraCreators: [],
                quota: () => ctx.anon.takeQuota(anon),
            };
        }
        try {
            const out = await bench.castJudgement({
                roundId: round.id,
                judge: 'human_pairwise',
                pair: { left: round.slots[0].entry_id, right: round.slots[1].entry_id },
                outcome,
                subject: voter.subject,
                voterKind: voter.voterKind,
                extraCreators: voter.extraCreators,
                quota: voter.quota || null,
            });
            if (round.is_game && (b.more_fun || b.crashed)) {
                const moreFun = b.more_fun === 'A' ? 1 : b.more_fun === 'B' ? -1 : 0;
                await bench.castJudgement({
                    roundId: round.id,
                    judge: 'rubric',
                    judgeName: b.crashed ? 'crashed' : 'more_fun',
                    score: b.crashed ? 1 : moreFun,
                    subject: voter.subject,
                    voterKind: voter.voterKind,
                });
            }
            res.set('Cache-Control', 'private, no-store');
            return res.status(201).json({ judged: true, revealed: true, judgement: out.judgement });
        } catch (err) {
            if (err && err.status) return problem(res, err.status, err.code || 'bench.invalid', err.detail || 'The vote was not accepted.');
            ctx.log.warn('[OpenVibe.Bench] showcase vote failed:', (err && err.message) || err);
            return problem(res, 500, 'internal.error', 'Bench could not answer. Try again in a moment.');
        }
    });

    r.get('/stats', async (req, res) => {
        try {
            const stats = await loadStats(ctx);
            res.set('Cache-Control', 'public, max-age=60');
            return res.json(stats);
        } catch (err) {
            ctx.log.warn('[OpenVibe.Bench] showcase stats failed:', (err && err.message) || err);
            return problem(res, 500, 'internal.error', 'Bench could not answer. Try again in a moment.');
        }
    });

    return r;
}

function createShowcasePages(ctx) {
    const r = express.Router();
    const { config, principal } = ctx;
    // The vote is a plain form post: the pair is judged without JavaScript.
    r.use(express.urlencoded({ extended: false, limit: '16kb' }));
    r.use(principal.middleware);
    const viewerOf = (req) => (req.principal && req.principal.kind === 'user'
        ? { kind: 'user', subject: req.principal.subject, displayName: req.principal.displayName || req.principal.username }
        : { kind: 'anonymous' });

    r.get('/', async (req, res) => {
        const pairs = await loadPairs(ctx, { kind: req.query.kind, limit: req.query.limit });
        return send(res, 200, {
            config,
            viewer: viewerOf(req),
            path: req.originalUrl,   // the navbar's current link and the canonical URL
            title: 'Showcase: two models side by side',
            description: 'One prompt, two models, live sandboxed frames: the OpenVibe.Bench showcase.',
            body: raw(galleryView(pairs)),
        });
    });

    r.get('/round/:id', async (req, res) => {
        const subject = req.principal && req.principal.kind === 'user' ? req.principal.subject : null;
        // A visitor who has not signed in gets an anonymous voter id in a signed cookie, and may judge with it.
        let anon = null;
        if (!subject && ctx.anon.enabled()) {
            try { anon = ctx.anon.resolve(req, req.principal); } catch { anon = null; }
            if (anon && anon.minted) ctx.anon.setCookie(res, anon.opaque);
        }
        const viewerSubject = subject || (anon ? anon.subject : null);
        const round = await loadRound(ctx, String(req.params.id || ''), viewerSubject);
        if (!round) {
            return send(res, 404, { config, viewer: viewerOf(req), path: req.originalUrl, title: 'No such round', body: raw('<section><h1>No such round</h1></section>') });
        }
        // The vote's own outcome, carried back by the redirect: a limit, an earlier vote that already counts,
        // or a vote that was not saved — never a plain page a person can read as a counted vote.
        const votedFlag = String(req.query.voted || '');
        const note = votedFlag === 'limit' ? 'Sign in to keep voting today.'
            : votedFlag === 'already' ? 'You have already voted on this pair. Your earlier vote counts.'
            : votedFlag === 'failed' ? 'Your vote was not saved. Please try again in a moment.'
            : '';
        return send(res, 200, {
            config,
            viewer: viewerOf(req),
            path: req.originalUrl,   // the navbar's current link and the canonical URL
            title: 'Compare two outputs',
            description: 'Two models, one prompt, side by side.',
            body: raw(roundView(round, { signedIn: Boolean(subject), canVote: Boolean(subject) || Boolean(anon), note })),
        });
    });

    r.post('/round/:id', async (req, res) => {
        const subject = req.principal && req.principal.kind === 'user' ? req.principal.subject : null;
        const round = await loadRound(ctx, String(req.params.id || ''), null);
        if (!round) return res.redirect('/showcase');
        const map = { A: 'left', B: 'right', tie: 'tie', both_bad: 'both_bad' };
        const outcome = map[String((req.body && req.body.outcome) || '')];
        if (!outcome || !round.ready) return res.redirect('/showcase/round/' + round.id);
        // A vote is taken on the pair the page showed, never on one it did not (shownPair).
        if (!await shownPair(ctx.s.db, round, req.body)) return res.redirect('/showcase/round/' + round.id);
        // The voter: the person who is signed in, or the anonymous voter the cookie names.
        let voter = null;
        if (subject) {
            // As the API vote checks: a cookie-signed-in form post must come from this site itself. Without it a
            // same-site post omitting a/b passes shownPair's legacy pair and casts the signed-in person's vote.
            if (req.principal.viaSession && !sameOrigin(req, config)) return res.redirect('/showcase/round/' + round.id);
            voter = { subject, voterKind: 'person' };
        } else {
            const login = '/auth/login?next=' + encodeURIComponent('/showcase/round/' + round.id);
            if (!ctx.anon.enabled() || !sameOrigin(req, config)) return res.redirect(login);
            let anon = null;
            try { anon = ctx.anon.resolve(req, req.principal); } catch { anon = null; }
            if (!anon) return res.redirect(login);
            if (anon.minted) ctx.anon.setCookie(res, anon.opaque);
            voter = { subject: anon.subject, voterKind: 'anon', quota: () => ctx.anon.takeQuota(anon) };
        }
        try {
            await ctx.bench.castJudgement({
                roundId: round.id,
                judge: 'human_pairwise',
                pair: { left: round.slots[0].entry_id, right: round.slots[1].entry_id },
                outcome,
                subject: voter.subject,
                voterKind: voter.voterKind,
                quota: voter.quota || null,
            });
        } catch (err) {
            ctx.log.warn('[OpenVibe.Bench] showcase page vote failed:', (err && err.message) || err);
            if (err && err.status === 429 && err.code === 'bench.limit_anon') {
                return res.redirect('/showcase/round/' + round.id + '?voted=limit');
            }
            if (err && err.code === 'bench.already_judged') {
                return res.redirect('/showcase/round/' + round.id + '?voted=already');
            }
            // Any other failure to save the vote says so on the round page: landing there plain would
            // read as a vote counted.
            return res.redirect('/showcase/round/' + round.id + '?voted=failed');
        }
        return res.redirect('/showcase/round/' + round.id);
    });

    return r;
}

module.exports = { createShowcaseRoutes, createShowcasePages, loadPairs, loadTasks, loadRound, loadStats, SHOWCASE_KIND_IDS };
