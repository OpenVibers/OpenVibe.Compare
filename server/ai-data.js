'use strict';

// The AI pages' data: OpenVibe.Bench's boards (through openvibe-sdk/compare), the AI catalogue and Exchange
// market, and Report's measured model rows. Missing evidence is not zero: a source that does not answer
// leaves its part with a worded status and a dash, never a made-up value.
const { createAiCatalogue } = require('./ai-catalogue');
const { comparisonCatalogue } = require('./ai-market');
const { catalogIndex, makerOf } = require('./ai-join');
const { createBenchClient, isKindId, isModelName, normaliseTab, normaliseFactorKind, normaliseFactorDays, FACTOR_KINDS } = require('./ai-bench');
const { requestJson } = require('./ai-source');
const { measuredRows, measuredOf, ENDPOINTS } = require('./data');

const TTL_MS = 120_000;
const PERF_URL = 'https://openvibe.report/api/v1/ai/performance?group=model&days=30';

const number = (v) => v == null || !Number.isFinite(Number(v)) ? null : Number(v);
const iso = (v) => v && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const measuredAt = (perf) => iso(perf && perf.range && perf.range.to ? `${perf.range.to}T00:00:00.000Z` : null);

function measuredRow(feed, row, at) {
    if (!row) return null;
    const ttft = number(row.ttft_ms && row.ttft_ms.p50);
    const tps = number(row.tps && row.tps.p50);
    const success = number(row.success_rate);
    if (ttft == null && tps == null && success == null) return null;
    return { ttft, tps, success, calls: number(row.calls), as_of: at, source_url: PERF_URL };
}

/**
 * The ranks a rated row could hold: from the best to the worst position of every row whose interval overlaps its own
 * (itself included). One pass over the rated rows, nothing allocated (11-18: a map of every row for every row made
 * millions of objects each refresh and Compare's event loop stalled about 1 s every two minutes).
 */
function overlapRanks(list, intervalOf) {
    const iv = [];
    list.forEach((x, j) => { const r = intervalOf(x); if (r && r[0] != null && r[1] != null) iv.push([r[0], r[1], j + 1]); });
    return (lo, hi) => {
        let min = Infinity, max = -Infinity;
        for (const [a, b, rank] of iv) if (a <= hi && b >= lo) { if (rank < min) min = rank; if (rank > max) max = rank; }
        return min === Infinity ? null : { min, max };
    };
}

function buildComparison({ kindsRead = null, boards = [], catalogue = null, perf = null, now = new Date().toISOString() } = {}) {
    const kinds = kindsRead && kindsRead.data && Array.isArray(kindsRead.data.kinds) ? kindsRead.data.kinds : [];
    const perfRows = measuredRows(perf);
    const perfAt = measuredAt(perf) || iso(now);
    const catModels = (catalogue && catalogue.models || []).map((model) => ({ ...model, offers: (model.offers || []).map((offer) => ({ ...offer, source: offer.source || { name: 'OpenVibe.AI', date: catalogue.generated_at || null, sample_size: offer.requests_7d != null ? offer.requests_7d : null } })) }));
    const findCat = catalogIndex(catModels);   // one index per build, not a scan per row (11-18)
    const measuredFor = (id, offers = []) => {
        const row = measuredOf(perfRows, id, { provider_model: offers.map((o) => o.provider_model).find(Boolean) });
        if (row) return measuredRow(perf, row, perfAt);
        for (const offer of offers) {
            const match = measuredOf(perfRows, id, offer);
            if (match) return measuredRow(perf, match, perfAt);
        }
        return null;
    };
    const rows = [];
    for (let i = 0; i < boards.length; i += 1) {
        const board = boards[i];
        if (!kinds[i] || !board) continue;
        const list = board.data && board.data.board && Array.isArray(board.data.board.rows) ? board.data.board.rows : [];
        for (const entry of list) {
            const id = entry.subject || entry.model || entry.name;
            if (!id) continue;
            const cat = findCat(id);
            const offers = cat && Array.isArray(cat.offers) ? cat.offers : [];
            rows.push({ id, routed: cat ? cat.routed !== false : false, kind: kinds[i].id, model_kind: cat && cat.kind || 'chat', maker: makerOf(cat, id), weights: cat && (cat.weights || (cat.open_weights == null ? null : cat.open_weights ? 'open' : 'closed')), status: cat && cat.status || 'current', uncensored: Boolean(cat && cat.uncensored), community: Boolean(cat && cat.community), rating: { value: entry.elo == null || Number(entry.games) === 0 ? null : Number(entry.elo), interval: Number(entry.games) === 0 ? [null, null] : [entry.ci_lower == null ? null : entry.ci_lower, entry.ci_upper == null ? null : entry.ci_upper], source: 'OpenVibe.Bench', date: board.at || null, sample_size: entry.games == null ? null : entry.games }, benchmark: { value: entry.score == null ? null : Number(entry.score), reason: entry.score == null ? 'No benchmark score.' : undefined }, provider_offers: offers, measured: measuredFor(id, offers), source: { name: 'OpenVibe.Bench', date: board.at || null, sample_size: entry.games == null ? null : entry.games } });
        }
    }
    const grouped = new Map();
    for (const row of rows) {
        const existing = grouped.get(row.id);
        if (existing) existing.task_ratings.push({ kind: row.kind, rating: row.rating, benchmark: row.benchmark });
        else grouped.set(row.id, { ...row, task_ratings: [{ kind: row.kind, rating: row.rating, benchmark: row.benchmark }] });
    }
    rows.length = 0;
    rows.push(...grouped.values());
    // Every model the Exchange sells is listed with its prices: a model without Bench games yet shows as
    // not rated, never as missing.
    const ratedCats = new Set(rows.map((row) => findCat(row.id)).filter(Boolean));
    for (const cat of catModels) {
        if (ratedCats.has(cat)) continue;
        const id = cat.slug || cat.canonical || cat.id;
        if (!id) continue;
        const offers = Array.isArray(cat.offers) ? cat.offers : [];
        rows.push({ id, routed: cat.routed !== false, kind: cat.kind || null, model_kind: cat.kind || 'chat', maker: makerOf(cat, id), weights: cat.weights || (cat.open_weights == null ? null : cat.open_weights ? 'open' : 'closed'), status: cat.status || 'current', uncensored: Boolean(cat.uncensored), community: Boolean(cat.community), rating: { value: null, interval: [null, null], source: 'OpenVibe.Bench', date: null, sample_size: 0 }, benchmark: { value: null, reason: 'Not rated yet.' }, provider_offers: offers, measured: measuredFor(id, offers), source: { name: 'OpenVibe.AI', date: catalogue.generated_at || null, sample_size: null }, task_ratings: [], unrated: true });
    }
    for (const kind of kinds) {
        const ranked = rows.map((row) => ({ row, task: row.task_ratings.find((rating) => rating.kind === kind.id) })).filter((x) => x.task).sort((a, b) => (b.task.rating.value == null ? -Infinity : b.task.rating.value) - (a.task.rating.value == null ? -Infinity : a.task.rating.value));
        const kindRanks = overlapRanks(ranked, (x) => x.task.rating.interval);
        ranked.forEach(({ task }, i) => {
            const [lo, hi] = task.rating.interval || [];
            if (lo == null || hi == null) return;
            const span = kindRanks(lo, hi);
            task.rank = span ? { min: span.min, max: span.max, position: i + 1 } : null;
        });
    }
    const priceOf = (r) => Math.min(...(r.provider_offers || []).map((o) => o.price && o.price.out != null ? Number(o.price.out) : NaN).filter(Number.isFinite), Infinity);
    const prices = new Map(rows.map((r) => [r, priceOf(r)]));
    const outPrice = (r) => prices.get(r);
    rows.sort((a, b) => (b.rating.value == null ? -Infinity : b.rating.value) - (a.rating.value == null ? -Infinity : a.rating.value)
        || (b.routed === true) - (a.routed === true)
        || outPrice(a) - outPrice(b)
        || String(a.id).localeCompare(String(b.id)));
    const rowRanks = overlapRanks(rows, (r) => r.rating.interval);
    rows.forEach((row, i) => {
        const [lo, hi] = row.rating.interval || [];
        if (lo == null || hi == null) row.rank = null;
        else {
            const span = rowRanks(lo, hi);
            row.rank = span ? { min: span.min, max: span.max, position: i + 1 } : null;
        }
    });
    const tasks = kinds.map((kind) => ({ id: kind.id, name: kind.name }));
    const catOffers = catModels.flatMap((m) => (m.offers || []).map((o) => ({ ...o, routed: o.routed !== false, model: m.slug })));
    const stale = [kindsRead, ...boards].filter((r) => r && r.stale).map((r) => r.at).filter(Boolean).sort()[0] || null;
    const availability = [];
    if (!kinds.length) availability.push({ id: 'bench', text: 'OpenVibe.Bench is unavailable; ratings show as not rated.' });
    if (!catalogue) availability.push({ id: 'catalogue', text: "The AI catalogue and Exchange market are unavailable; only Bench's ratings are listed." });
    else if (catalogue.stale) availability.push({ id: 'market', text: 'The Exchange market is unavailable; showing the last good copy.' });
    if (!perf) availability.push({ id: 'perf', text: "OpenVibe.Report's measured AI performance is unavailable; the measured columns show a dash." });
    const dates = rows.map((r) => r.source && r.source.date).filter(iso).concat([perfAt, catalogue && catalogue.generated_at].filter(iso));
    return { rows, providers: catOffers, tasks, catalogue, availability, stale, measured_at: perfAt, updated_at: dates.sort().at(-1) || iso(now) };
}

// ── What each harness says it can do (OpenVibe.Codes' harness list, platform.harness-offer@1 rows) ──
// Declared, not measured: kept as read. A flag that is not a boolean is "not stated" (null), never "no"; a limit that
// is not a positive number is not stated, never zero. A body without a list, or with rows of which none can be read,
// is a failed read, not an empty list.
const HARNESS_ABILITIES = ['edit', 'review', 'tools', 'vision', 'browser', 'computer_use', 'mcp', 'resume', 'long_autonomy', 'host_access'];
const plainObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const positive = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : null;
function harnessFacts(h) {
    if (!plainObject(h) || typeof h.id !== 'string' || !h.id.trim()) return null;
    const caps = plainObject(h.capabilities) ? h.capabilities : {};
    const limits = plainObject(h.limits) ? h.limits : {};
    return {
        id: h.id, name: typeof h.name === 'string' && h.name.trim() ? h.name : h.id, provider: typeof h.provider === 'string' && h.provider.trim() ? h.provider : null,
        abilities: Object.fromEntries(HARNESS_ABILITIES.map((k) => [k, typeof caps[k] === 'boolean' ? caps[k] : null])),
        runtimes: Array.isArray(caps.runtimes) ? caps.runtimes.filter((x) => typeof x === 'string' && /^[a-z]{1,20}$/.test(x)) : null,
        address: plainObject(h.address) && ['cli', 'api', 'mcp'].includes(h.address.kind) ? h.address.kind : null,
        byo_key: typeof h.byo_key === 'boolean' ? h.byo_key : null,
        context_tokens: positive(limits.max_context_tokens), max_seconds: positive(limits.max_duration_seconds),
    };
}
function normaliseHarnessCatalog(body) {
    if (!plainObject(body) || !Array.isArray(body.harnesses)) return null;
    const rows = body.harnesses.map(harnessFacts).filter(Boolean);
    if (body.harnesses.length && !rows.length) return null;
    return { harnesses: rows, unreadable: body.harnesses.length - rows.length };
}

// ── Model and harness, apart ──
// Bench's factor fit (bench.rating@1 1.1.0 `factors`) is the only source that can say which half of an agent's
// score is the model and which is the harness. Its numbers are kept as read; a missing fit is null, never zero.
const factorList = (x) => (Array.isArray(x) ? x : []);
const factorNumber = (x) => x == null || !Number.isFinite(Number(x)) ? null : Number(x);
const agentLabel = (id) => String(id || '').replace(/^agent:/, '').replace(/#.*$/, '');
const looksLikeAgent = (id) => String(id || '').includes('+');
const round1 = (x) => factorNumber(x) == null ? null : Math.round(factorNumber(x) * 10) / 10;

function normaliseFactors(read) {
    const raw = read && read.data && typeof read.data === 'object' ? read.data : null;
    if (!raw) return null;
    const models = factorList(raw.models).map((m) => ({
        model: String(m.model || ''), score: factorNumber(m.score), ci_lower: factorNumber(m.ci_lower), ci_upper: factorNumber(m.ci_upper), games: factorNumber(m.games),
    })).filter((m) => m.model);
    const harnesses = factorList(raw.harnesses).map((h) => ({
        harness: String(h.harness || ''), effect: factorNumber(h.effect), ci_lower: factorNumber(h.ci_lower), ci_upper: factorNumber(h.ci_upper), games: factorNumber(h.games),
    })).filter((h) => h.harness);
    const agents = factorList(raw.agents).map((a) => {
        const f = a.factors && typeof a.factors === 'object' ? a.factors : {};
        const part = (p) => ({ score: factorNumber(p && p.score) });
        return {
            id: String(a.id || ''), model: String(a.model || ''), harness: String(a.harness || ''),
            score: factorNumber(a.score), ci_lower: factorNumber(a.ci_lower), ci_upper: factorNumber(a.ci_upper),
            factors: { model: part(f.model), harness: part(f.harness), interaction: part(f.interaction) },
        };
    }).filter((a) => a.id && a.model && a.harness);
    return {
        task_kind: raw.task_kind || null, category: raw.category || null, days: factorNumber(raw.days),
        matches: factorNumber(raw.matches) || 0, games: factorNumber(raw.games) || 0, style_control: raw.style_control !== false,
        models, harnesses, agents, method: typeof raw.method === 'string' ? raw.method : null,
    };
}

function pairAgent(fit, side) {
    const wanted = String(side || '');
    if (!fit || !wanted) return null;
    return fit.agents.find((a) => a.id === wanted || a.id === `agent:${wanted}` || agentLabel(a.id) === wanted || `${a.harness}+${a.model}` === wanted) || null;
}

/** The gap between two agents in one fit, split into its model, harness and interaction parts (Elo points). */
function splitOf(fit, a, b, taskKind) {
    const A = pairAgent(fit, a);
    const B = pairAgent(fit, b);
    if (!A || !B || A.score == null || B.score == null) return null;
    const d = (part) => round1((A.factors[part].score == null ? 0 : A.factors[part].score) - (B.factors[part].score == null ? 0 : B.factors[part].score));
    return {
        task_kind: taskKind || fit.task_kind, days: fit.days, games: fit.games, matches: fit.matches, method: fit.method,
        a: A, b: B, gap: round1(A.score - B.score),
        parts: { model: d('model'), harness: d('harness'), interaction: d('interaction') },
    };
}


/** A YYYY-MM-DD day (real calendar date) or null; the daily page falls back to today on anything else. */
function normaliseDay(value) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : null;
    if (!d) return null;
    const t = Date.parse(`${d}T00:00:00.000Z`);
    // Date.parse rolls 2026-02-30 over to March; only a date that round-trips is a real day.
    return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== d ? null : d;
}

/**
 * One kind of a Bench daily read, kept only in the shape the page can draw (FIX round 3): a row that is
 * not an object or has no kind id is dropped (the caller counts it), and every field is reduced to what
 * it is allowed to be, so a malformed row can never throw the page into a 503 or print raw junk.
 */
const DAILY_STATUS = new Set(['created', 'skipped', 'failed', 'pending', 'not_run']);
const finiteOrNull = (v) => (v == null || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v)) ? null : Number(v));
const textOrNull = (v) => (typeof v === 'string' && v.trim() ? v : null);
const countOrNull = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
/**
 * A round's model proof as Bench reports it (plan 275, Bench's `panelOf`): over how many answers, how many different
 * models OpenVibe.AI confirmed among them, how many answers it did not confirm, and how many came from another model
 * than the one asked for. Null, so no model counts as confirmed, when Bench sent none, a count is not a whole number,
 * the panel covers other answers than the ones shown, or its counts cannot all be true together (more models or
 * swaps than confirmed answers): a panel that does not add up proves nothing. The plural claim is made here, never
 * taken from a flag.
 */
function dailyPanel(p, answers) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    const [said, models, unverified, substituted] = [p.answers, p.models_verified, p.unverified, p.substituted].map(countOrNull);
    if (said == null || models == null || unverified == null || substituted == null || said !== answers || unverified > answers) return null;
    const confirmedAnswers = answers - unverified;
    if (models > confirmedAnswers || substituted > confirmedAnswers || (models === 0) !== (confirmedAnswers === 0)) return null;
    return { models_verified: models, unverified, substituted, verified_plural: models >= 2 };
}
function dailyKind(k) {
    if (!k || typeof k !== 'object' || Array.isArray(k) || !textOrNull(k.kind_id)) return null;
    const errored = finiteOrNull(k.errored);
    const entries = (Array.isArray(k.entries) ? k.entries : []).filter((e) => e && typeof e === 'object' && !Array.isArray(e));
    return {
        kind_id: k.kind_id,
        prompt: textOrNull(k.prompt),
        status: DAILY_STATUS.has(k.status) ? k.status : null,
        reason: k.reason === 'no_models' || k.reason === 'budget' ? k.reason : null,
        round_id: textOrNull(k.round_id),
        errored: errored != null && errored > 0 ? Math.floor(errored) : 0,
        panel: dailyPanel(k.panel, entries.length),
        entries: entries.map((e) => ({
            id: textOrNull(e.id), provider: textOrNull(e.provider), model: textOrNull(e.model),
            ms: finiteOrNull(e.ms), cost_usd: finiteOrNull(e.cost_usd), tokens: finiteOrNull(e.tokens),
            render_url: typeof e.render_url === 'string' && /^https:\/\//.test(e.render_url) ? e.render_url : null,
        })),
    };
}

/** A YYYY-MM month or null. */
function normaliseMonth(value) {
    const m = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || '')) ? String(value) : null;
    return m;
}

const dayShift = (day, days) => {
    const t = new Date(`${day}T00:00:00.000Z`);
    t.setUTCDate(t.getUTCDate() + days);
    return t.toISOString().slice(0, 10);
};
const monthShift = (month, months) => {
    const [y, m] = month.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1 + months, 1));
    return t.toISOString().slice(0, 7);
};

/**
 * The monthly digest from public runs, newest first as read: per model and per benchmark, this month's
 * run count against the month before's. "New" means no runs in the month before *in the runs read* —
 * the caller says how many were read and whether the read reached the month before's start, so a
 * truncated read can never dress itself up as a complete month.
 */
function buildChanges({ runs = [], month, truncated = false } = {}) {
    const [ry, rm] = String(month).split('-').map(Number);
    const start = Date.UTC(ry, rm - 1, 1);
    const prevStart = Date.UTC(ry, rm - 2, 1);
    const nextStart = Date.UTC(ry, rm, 1);
    const byModel = new Map();
    const byBenchmark = new Map();
    let thisCount = 0, prevCount = 0;
    let malformedRows = 0;
    let readFrom = null;
    for (const run of runs) {
        const at = run && typeof run === 'object' ? Date.parse(run.created_at) : NaN;
        if (!Number.isFinite(at)) { malformedRows += 1; continue; }
        readFrom = readFrom == null ? at : Math.min(readFrom, at);
        if (at < prevStart || at >= nextStart) continue;
        const cur = at >= start;
        if (cur) thisCount += 1; else prevCount += 1;
        const model = String((run && run.model) || '');
        if (model) {
            const m = byModel.get(model) || { model, this: 0, prev: 0, firstThis: null, lastThis: null };
            if (cur) { m.this += 1; m.firstThis = m.firstThis == null ? at : Math.min(m.firstThis, at); m.lastThis = m.lastThis == null ? at : Math.max(m.lastThis, at); }
            else m.prev += 1;
            byModel.set(model, m);
        }
        const benchId = String((run && run.benchmark_id) || '');
        if (benchId) {
            const b = byBenchmark.get(benchId) || { benchmark: benchId, this: 0, prev: 0 };
            if (cur) b.this += 1; else b.prev += 1;
            byBenchmark.set(benchId, b);
        }
    }
    const models = [...byModel.values()].map((m) => ({ ...m, delta: m.this - m.prev }));
    const byDelta = (a, b) => b.delta - a.delta || b.this - a.this || a.model.localeCompare(b.model);
    // "New" is only provable when the read actually covers all of last month; otherwise a model that
    // merely ran before the read window (or in the unread part of last month) would be mislabeled.
    const prevCovered = !truncated && readFrom != null && readFrom <= prevStart;
    const newModels = models.filter((m) => m.this > 0 && m.prev === 0).sort((a, b) => a.firstThis - b.firstThis);
    const gainers = models.filter((m) => m.delta > 0).sort(byDelta).slice(0, 8);
    const quieter = models.filter((m) => m.delta < 0).sort((a, b) => a.delta - b.delta || b.prev - a.prev).slice(0, 8);
    const mostActive = models.filter((m) => m.this > 0).sort((a, b) => b.this - a.this || a.model.localeCompare(b.model)).slice(0, 10);
    const benchmarks = [...byBenchmark.values()].sort((a, b) => b.this - a.this || a.benchmark.localeCompare(b.benchmark));
    return {
        month, prevMonth: monthShift(month, -1), nextMonth: monthShift(month, 1),
        totals: { this: thisCount, prev: prevCount, read: runs.length, truncated: Boolean(truncated), prevCovered, malformedRows },
        readFrom: readFrom == null ? null : new Date(readFrom).toISOString(),
        newModels, gainers, quieter, mostActive,
        newBenchmarks: benchmarks.filter((b) => b.this > 0 && b.prev === 0),
        topBenchmarks: benchmarks.filter((b) => b.this > 0).slice(0, 10),
    };
}

/**
 * One of Bench's forty showcase tasks (GET /api/v1/showcase/tasks, plan 278), kept only in the shape the tasks page
 * draws. A row without a kind, a prompt or whole counts is left out (the caller counts it), never read as "no pairs".
 * The vote link is a pair's own round: an id Bench named, on a task Bench still has, with a pair to vote on.
 */
const ROUND_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
function showcaseTask(t) {
    if (!t || typeof t !== 'object' || Array.isArray(t) || !textOrNull(t.kind_id) || !textOrNull(t.prompt)) return null;
    const [pairs, votes] = [t.pairs, t.votes].map(countOrNull);
    if (pairs == null || votes == null || typeof t.in_bench !== 'boolean') return null;
    const round = t.in_bench && pairs > 0 && typeof t.newest_round_id === 'string' && ROUND_ID_RE.test(t.newest_round_id) ? t.newest_round_id : null;
    return { kind_id: t.kind_id, kind_name: textOrNull(t.kind_name) || t.kind_id, prompt: t.prompt, in_bench: t.in_bench, pairs, votes, round_id: round };
}
/** Bench's answer is a usable list: a tasks array that is empty or has a row the page can draw. Anything else is a failed read. */
function showcaseList(data) {
    const raw = data && Array.isArray(data.tasks) ? data.tasks : null;
    return Boolean(raw && (!raw.length || raw.some((t) => showcaseTask(t))));
}

function createAi({ fetchImpl = globalThis.fetch, log = console, now = () => new Date().toISOString(), ttl = TTL_MS, bench = null, catalogue = null, benchOptOuts = null } = {}) {
    const clock = typeof now === 'function' ? now : () => new Date().toISOString();
    // benchOptOuts: Bench's model opt-outs when Bench rides in this process (server/index.js), so no cached board
    // outlives an opt-out (review #258 (1)).
    const benchClient = bench || createBenchClient({ fetchImpl, log, now: () => Date.parse(clock()) || Date.now(), optOuts: benchOptOuts });
    const catClient = catalogue || createAiCatalogue({ fetchImpl, log, now: () => Date.parse(clock()) || Date.now() });
    let cached = null;
    let cachedPolicy = '';
    let expires = 0;
    let pending = null;

    async function comparison() {
        const at = clock();
        // The comparison is built from the boards: one built under other model opt-outs is not served.
        const policy = typeof benchClient.policy === 'function' ? await benchClient.policy() : '';
        if (cached && cachedPolicy === policy && Date.parse(at) < expires) return cached;
        if (pending) return pending;
        pending = (async () => {
            const [kindsRead, cat, perf] = await Promise.all([
                benchClient.kinds(),
                comparisonCatalogue(catClient),
                requestJson(PERF_URL, { fetchImpl, log, label: 'Report AI performance', timeoutMs: 3000 }),
            ]);
            const kinds = kindsRead && kindsRead.data && Array.isArray(kindsRead.data.kinds) ? kindsRead.data.kinds : [];
            const boards = await Promise.all(kinds.map((kind) => benchClient.board(kind.id, 'elo')));
            const data = buildComparison({ kindsRead, boards, catalogue: cat, perf, now: at });
            cached = data;
            cachedPolicy = policy;
            expires = Date.parse(at) + ttl;
            return data;
        })().finally(() => { pending = null; });
        return pending;
    }

    const readRows = (read) => read && read.data && read.data.board && Array.isArray(read.data.board.rows) ? read.data.board.rows : [];

    async function kindBoard(kindId, tab) {
        if (!benchClient.isKindId(kindId)) return null;
        const [kinds, board, cost, benchmarks, runs, overview] = await Promise.all([
            benchClient.kinds(),
            benchClient.board(kindId, tab),
            // The ranking's own rows carry no price or time (Bench's ratings), so the elo tab reads the measured
            // medians from the cost board as the pareto tab does (review #258 (4)).
            tab === 'pareto' || tab === 'elo' ? benchClient.board(kindId, 'cost') : Promise.resolve(null),
            benchClient.benchmarks({ kind: kindId, revalidate: true }),
            benchClient.runs({ kind: kindId, limit: 8 }),
            benchClient.overview(),
        ]);
        const kind = kinds && kinds.data && Array.isArray(kinds.data.kinds) ? kinds.data.kinds.find((k) => k.id === kindId) : null;
        if (kinds && !kind) return null;
        const kindBenchmarks = benchmarks && benchmarks.data && Array.isArray(benchmarks.data.benchmarks)
            ? benchmarks.data.benchmarks.filter((b) => b.kind === kindId) : [];
        // Only a list Bench answered this minute (revalidated above) names the public suites: a copy kept because its
        // refresh failed is the suites as they were, and Bench's 404 for one made private since keeps that suite's last
        // rows too (12-24). So both a suite's score rows (Verified runs on this task kind) and, on the codes.ticket board
        // (plan 71 CMP-02), its whole-ticket table are read only on such a list; without one they are null, which the
        // page says, never "no suites" and never the cached rows. Other kinds get tickets undefined and read none.
        const ticketKind = kindId === 'codes.ticket';
        const listed = !!(benchmarks && !benchmarks.stale && benchmarks.data && Array.isArray(benchmarks.data.benchmarks));
        const [scoreReads, ticketReads] = await Promise.all([
            listed ? Promise.all(kindBenchmarks.map((b) => benchClient.rankings(b.id, 'score'))) : [],
            ticketKind && listed ? Promise.all(kindBenchmarks.map((b) => benchClient.rankings(b.id, 'tickets'))) : [],
        ]);
        const rankings = listed ? scoreReads : null;
        const tickets = !ticketKind ? undefined : !listed ? null : kindBenchmarks.map((b, i) => ({ id: b.id, title: b.title, read: ticketReads[i] }));
        return { kindId, kind, tab, board, cost, kinds, benchmarks, rankings, tickets, runs, overview, stale: [kinds, board, cost, benchmarks, runs, overview, ...ticketReads].filter((r) => r && r.stale).map((r) => r.at).filter(Boolean).sort()[0] || null };
    }

    async function benchmarkPage(benchmarkId) {
        if (!benchClient.isBenchmarkId(benchmarkId)) return null;
        const [first, rankings, runs, listing] = await Promise.all([
            benchClient.benchmark(benchmarkId), benchClient.rankings(benchmarkId, 'score'), benchClient.runs({ benchmark: benchmarkId, limit: 20 }), benchClient.overview(),
        ]);
        // Public only. Bench's overview lists at most its 200 newest public benchmarks, so an older public suite is
        // absent from it: a lookup that says public is enough (12-24). An unlisted or private one is a 404.
        // Only a revalidated lookup says anything: a copy past its minute is the suite as it was, and Bench's 404 for one
        // made private since is a failed refresh that keeps the old "public". Every copy is revalidated, a stale one too
        // (after six idle minutes the copy read as stale was never revalidated: 404 first, 200 on retry). Within its
        // minute this is the same copy; past it, the refresh the first read started (one lookup).
        const benchmark = first && first.data ? await benchClient.benchmark(benchmarkId, { revalidate: true }) : first;
        const visibility = (r) => { const m = r && !r.stale && r.data && r.data.benchmark; return m && typeof m.visibility === 'string' ? m.visibility : null; };
        const said = visibility(benchmark);
        if (said && said !== 'public') return null;
        // A lookup that failed, or names no visibility, falls back to the overview's list. A kept copy (the lookup's
        // refresh failed) is shown only on an overview Bench answered this minute that lists it: with that refresh
        // failing too, the page is Bench's unavailable state, never the cached suite.
        const kept = said !== 'public' && !!(benchmark && benchmark.data && benchmark.data.benchmark);
        const overview = kept ? await benchClient.overview({ revalidate: true }) : listing;
        const list = overview && overview.data && Array.isArray(overview.data.list) ? overview.data.list : null;
        const listedHere = !list || list.some((b) => b.id === benchmarkId);
        if (said !== 'public' && !listedHere) return null;
        if (kept && (!list || overview.stale)) return { benchmarkId, benchmark: null, rankings: null, tickets: undefined, runs: null, overview, stale: overview && overview.at || benchmark.at || null };
        const meta = benchmark && benchmark.data && benchmark.data.benchmark;
        // A whole-ticket suite also gets its ticket table: pass rate, cost per solved, failed tries, cold and warm time.
        const tickets = meta && meta.kind === 'codes.ticket' ? await benchClient.rankings(benchmarkId, 'tickets') : undefined;
        return { benchmarkId, benchmark, rankings, tickets, runs, overview, stale: [benchmark, rankings, tickets, runs, overview].filter((r) => r && r.stale).map((r) => r.at).filter(Boolean).sort()[0] || null };
    }

    async function method() {
        const [overview, kinds] = await Promise.all([benchClient.overview(), benchClient.kinds()]);
        return { overview, kinds, stale: [overview, kinds].filter((r) => r && r.stale).map((r) => r.at).filter(Boolean).sort()[0] || null };
    }

    async function feed() {
        const [runs, overview] = await Promise.all([benchClient.runs({ limit: 20 }), benchClient.overview()]);
        return { runs, overview };
    }

    /**
     * An offer's figures over a window (24h, 30d, all): `${model}|${provider}` → { uptime, error_rate, requests, speed },
     * keyed by both the model's slug and its registry name, as the two offer lists name it. null for the week (the
     * comparison's own figures) or when the window could not be read (the page then says the week).
     */
    async function windowFigures(window) {
        if (!window || window === '7d' || !catClient.catalog) return null;
        const cat = await catClient.catalog(window).catch(() => null);
        if (!cat || !Array.isArray(cat.models)) return null;
        const out = new Map();
        for (const m of cat.models) {
            for (const o of m.offers || []) {
                const f = { uptime: o.uptime, error_rate: o.error_rate, requests: o.requests, speed: o.speed };
                out.set(`${m.slug}|${o.provider}`, f);
                if (o.model) out.set(`${o.model}|${o.provider}`, f);
            }
        }
        return out;
    }

    async function modelPage(id) {
        if (!benchClient.isModelName(id)) return null;
        const [data, detail] = await Promise.all([comparison(), benchClient.modelDetail(id)]);
        const row = data.rows.find((x) => x.id === id) || null;
        return { id, detail, row, providers: data.providers, availability: data.availability, sourceDate: detail && detail.at, stale: detail && detail.stale ? detail.at : null };
    }

    async function compare(models = []) {
        const [data, agentPair] = await Promise.all([
            comparison(),
            models.length === 2 ? agentSplit(models[0], models[1]) : Promise.resolve(null),
        ]);
        return { models: models.map((id) => data.rows.find((x) => x.id === id) || { id, reason: 'No public model data.' }), options: data.rows.map((x) => x.id), availability: data.availability, stale: data.stale, measured_at: data.measured_at, agentPair };
    }

    // The harness board and the matrix read the same fit; the pair page reads it only when both sides look like
    // agents (`harness+model`). One failed first read stops the search: Bench is down, not merely missing a pair.
    async function factorFit(taskKind, days) {
        const read = await benchClient.factors({ taskKind, days });
        return { fit: normaliseFactors(read), read };
    }

    async function factorBoard(query = {}) {
        const taskKind = normaliseFactorKind(query.task_kind);
        const days = normaliseFactorDays(query.days);
        const { fit, read } = await factorFit(taskKind, days);
        return { taskKind, days, fit, unavailable: !read, stale: read && read.stale ? read.at : null };
    }

    // Codes' harness list for /ai/harnesses: 3 s, like Report; held as long as the pages, one read in flight at a time. Once a good
    // list is held, a visitor never waits on Codes (as Bench's reads, 11-13): past its time the last good copy answers at once and a
    // fresh one is read behind it; a refresh that failed marks the copy stale (with its read time) and Codes is asked again a page
    // lifetime later, not on every request. Never read: null, and the page says so.
    let codesLast = null;
    let codesAt = 0;
    let codesRetryAt = 0;
    let codesPending = null;
    function readCodes(at) {
        if (codesPending) return codesPending;
        codesPending = (async () => {
            const read = normaliseHarnessCatalog(await requestJson(ENDPOINTS.harnesses, { fetchImpl, log, label: 'Codes harnesses', timeoutMs: 3000 }));
            if (read) {
                codesLast = { ...read, read_at: new Date(at).toISOString(), source_url: ENDPOINTS.harnesses };
                codesAt = at;
                codesRetryAt = 0;
                return { ...codesLast, stale: null };
            }
            if (codesLast) {
                codesRetryAt = at + ttl;
                return { ...codesLast, stale: codesLast.read_at };
            }
            return { harnesses: null, unreadable: 0, read_at: null, source_url: ENDPOINTS.harnesses, stale: null };
        })().finally(() => { codesPending = null; });
        return codesPending;
    }
    async function harnessCatalog() {
        const at = Date.parse(clock()) || Date.now();
        if (!codesLast) return readCodes(at);
        if (at < codesAt + ttl) return { ...codesLast, stale: null };
        if (at < codesRetryAt) return { ...codesLast, stale: codesLast.read_at };
        readCodes(at).catch(() => null);
        return { ...codesLast, stale: at - codesAt > 5 * ttl ? codesLast.read_at : null };
    }

    async function agentSplit(a, b) {
        if (!looksLikeAgent(a) || !looksLikeAgent(b)) return null;
        const first = await factorFit('code', 365);
        if (!first.read) return null;
        const direct = first.fit ? splitOf(first.fit, a, b, 'code') : null;
        if (direct) return direct;
        const rest = FACTOR_KINDS.filter((kind) => kind !== 'code');
        const fits = await Promise.all(rest.map(async (kind) => ({ kind, ...(await factorFit(kind, 365)) })));
        const found = fits.filter((x) => x.fit && pairAgent(x.fit, a) && pairAgent(x.fit, b)).sort((x, y) => (y.fit.games || 0) - (x.fit.games || 0))[0];
        return found ? splitOf(found.fit, a, b, found.kind) : null;
    }

    async function leaderboard(query = {}) {
        const data = await comparison();
        const nz = (x) => x == null || x === '' ? NaN : Number(x);
        let rows = data.rows;
        if (query.kind) rows = rows.map((x) => {
            const task = x.task_ratings.find((rating) => rating.kind === query.kind);
            return task ? { ...x, kind: query.kind, rating: task.rating, benchmark: task.benchmark } : x.kind === query.kind ? x : null;
        }).filter(Boolean);
        const type = ['chat', 'embedding', 'stt', 'all'].includes(query.type) ? query.type : 'chat';
        if (type !== 'all') rows = rows.filter((x) => (x.model_kind || 'chat') === type);
        if (query.maker) rows = rows.filter((x) => String(x.maker || '').toLowerCase() === String(query.maker).toLowerCase());
        if (query.weights) rows = rows.filter((x) => x.weights === query.weights || (query.weights === 'open' && x.weights === 'open_weights'));
        if (query.status !== 'all') rows = rows.filter((x) => x.status === (query.status || 'current'));
        if (query.uncensored) rows = rows.filter((x) => x.uncensored);
        if (query.community) rows = rows.filter((x) => x.community);
        if (query.price) rows = rows.filter((x) => x.provider_offers.some((o) => {
            const p = nz(o.price && o.price.out);
            return query.price === 'free' ? (o.free === true || o.free_now === true || p === 0) : !Number.isFinite(p) ? false : query.price === 'low' ? p <= 1 : query.price === 'mid' ? p > 1 && p <= 10 : query.price === 'high' ? p > 10 : true;
        }));
        if (query.q) rows = rows.filter((x) => `${x.id} ${x.maker || ''}`.toLowerCase().includes(String(query.q).toLowerCase()));
        if (query.sort === 'name') rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
        if (query.sort === 'price') rows.sort((a, b) => Math.min(...a.provider_offers.map((o) => nz(o.price && o.price.out)).filter(Number.isFinite), Infinity) - Math.min(...b.provider_offers.map((o) => nz(o.price && o.price.out)).filter(Number.isFinite), Infinity));
        if (query.sort === 'speed') rows.sort((a, b) => Math.min(...a.provider_offers.filter((o) => Number(o.requests_7d) > 0).map((o) => nz(o.speed && o.speed.p50_ms)).filter(Number.isFinite), Infinity) - Math.min(...b.provider_offers.filter((o) => Number(o.requests_7d) > 0).map((o) => nz(o.speed && o.speed.p50_ms)).filter(Number.isFinite), Infinity));
        if (query.sort === 'rating') rows.sort((a, b) => (b.rating.value == null ? -Infinity : b.rating.value) - (a.rating.value == null ? -Infinity : a.rating.value));
        return { rows, filters: query, availability: data.availability, stale: data.stale, measured_at: data.measured_at };
    }


    /** One day's prompts and answers (the daily page). An unusable date falls back to today, flagged. */
    async function daily(query = {}) {
        const today = clock().slice(0, 10);
        const wanted = normaliseDay(query.date);
        const date = wanted || today;
        const read = await benchClient.daily(date);
        const raw = read && read.data && Array.isArray(read.data.kinds) ? read.data.kinds : null;
        // Rows that cannot be drawn are left out and counted; a read with rows but none usable is a failed
        // read, never an empty day.
        const kept = raw ? raw.map(dailyKind).filter(Boolean) : null;
        const kinds = kept && (kept.length || !raw.length) ? kept : null;
        return {
            date, prev: dayShift(date, -1), next: dayShift(date, 1),
            fellBack: Boolean(query.date) && !wanted,
            day: kinds ? { date, kinds, unreadable: raw.length - kinds.length } : null,
            unavailable: !kinds,
            stale: read && read.stale ? read.at : null,
        };
    }

    /** The forty showcase tasks page. A read that failed, or whose rows none can be drawn, is unavailable, not empty. */
    async function showcaseTasks() {
        // The list is tested before the client caches it: a junk answer keeps the last good copy, marked stale.
        const read = typeof benchClient.showcaseTasks === 'function' ? await benchClient.showcaseTasks({ accept: showcaseList }) : null;
        const raw = read && read.data && Array.isArray(read.data.tasks) ? read.data.tasks : null;
        const kept = raw ? raw.map(showcaseTask).filter(Boolean) : null;
        const tasks = kept && (kept.length || !raw.length) ? kept : null;
        const target = read && read.data ? countOrNull(read.data.target) : null;
        return { tasks, target, unreadable: tasks ? raw.length - tasks.length : 0, unavailable: !tasks, stale: read && read.stale ? read.at : null };
    }

    /**
     * The monthly digest (the what-changed page): public runs read newest-first in pages of 100, up to
     * 500, stopping once the read reaches past the month before's start. `truncated` says the cap was
     * hit before that, so "no runs last month" below is only ever as strong as the read behind it.
     */
    async function changes(query = {}) {
        const month = normaliseMonth(query.month) || clock().slice(0, 7);
        const [ry, rm] = month.split('-').map(Number);
        const prevStart = Date.UTC(ry, rm - 2, 1);
        const runs = [];
        const seenRun = new Set();
        let stale = null;
        let truncated = false;
        let malformed = false;
        let firstRead = true;
        // Cursor paging, not offsets (FIX round 2): each next page asks for runs strictly older than the
        // last row of the page before, so inserts between pages cannot shift a run across a boundary and
        // silently skip it. Dedupe remains as a guard for cached/overlapping pages.
        let before = null;
        let fetched = 0;
        for (; fetched < 500;) {
            const read = await benchClient.runs(before ? { limit: 100, before } : { limit: 100 });
            if (!read) {
                if (firstRead) return { month, prevMonth: monthShift(month, -1), nextMonth: monthShift(month, 1), fellBack: Boolean(query.month) && !normaliseMonth(query.month), digest: null, unavailable: true, stale: null };
                truncated = true;
                break;
            }
            // A malformed page is a failed read, not an empty one: presenting it as zero runs would
            // fabricate a month with no activity (FIX Compare#252).
            if (!read.data || !Array.isArray(read.data.runs)) {
                if (firstRead) return { month, prevMonth: monthShift(month, -1), nextMonth: monthShift(month, 1), fellBack: Boolean(query.month) && !normaliseMonth(query.month), digest: null, unavailable: true, stale: null };
                truncated = true;
                malformed = true;
                break;
            }
            firstRead = false;
            if (read.stale && !stale) stale = read.at;
            const page = read.data.runs;
            // Offset paging over a list that moves between pages can serve the same run twice; dedupe by
            // id so no model is double-counted (runs without an id fall back to their full identity).
            for (const run of page) {
                // Real runs carry an id; an id-less record has no safe identity to dedupe on, so it passes
                // through (the digest's own shape checks still apply downstream).
                if (run && run.id != null) {
                    const key = `id:${run.id}`;
                    if (seenRun.has(key)) continue;
                    seenRun.add(key);
                }
                runs.push(run);
            }
            fetched += page.length;
            let oldest = NaN;
            let oldestRow = null;
            for (let i = page.length - 1; i >= 0; i--) {
                const row = page[i];
                const at = row && typeof row === 'object' ? Date.parse(row.created_at) : NaN;
                if (Number.isFinite(at)) { oldest = at; oldestRow = row; break; }
            }
            if (page.length < 100) break;
            if (Number.isFinite(oldest) && oldest < prevStart) break;
            if (fetched >= 500) truncated = Number.isFinite(oldest) && oldest >= prevStart;
            if (!oldestRow || oldestRow.id == null) { truncated = true; break; }
            before = { ts: oldestRow.created_at, id: String(oldestRow.id) };
        }
        const fellBack = Boolean(query.month) && !normaliseMonth(query.month);
        const digest = buildChanges({ runs, month, truncated });
        if (malformed) digest.totals.malformed = true;
        // Rows were read but not one of them was a run (FIX round 3): that is a failed read, not a month of
        // zero runs. A read that returned no rows at all is Bench saying there are none, and stays a zero.
        if (digest.totals.read > 0 && digest.totals.malformedRows === digest.totals.read) {
            return { month, prevMonth: monthShift(month, -1), nextMonth: monthShift(month, 1), fellBack, digest: null, unavailable: true, stale };
        }
        return {
            month, prevMonth: monthShift(month, -1), nextMonth: monthShift(month, 1), fellBack,
            digest, unavailable: false, stale,
        };
    }

    return {
        comparison, kindBoard, benchmarkPage, method, feed, modelPage, windowFigures, compare, leaderboard, factorBoard, harnessCatalog, agentSplit, daily, showcaseTasks, changes,
        bench: benchClient, catalogue: catClient, readRows, ttlMs: ttl,
        isKindId: benchClient.isKindId, isBenchmarkId: benchClient.isBenchmarkId, isModelName: benchClient.isModelName, normaliseTab: benchClient.normaliseTab,
    };
}

module.exports = { createAi, buildComparison, buildChanges, normaliseDay, normaliseMonth, dayShift, monthShift, overlapRanks, measuredRow, normaliseFactors, normaliseHarnessCatalog, splitOf, agentLabel, TTL_MS, PERF_URL };
