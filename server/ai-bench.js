'use strict';

/**
 * OpenVibe.Bench's public reads, as Report reads them and through openvibe-sdk/compare:
 *   GET /api/v1/kinds                        every benchmark kind
 *   GET /api/v1/boards/:kind?type=elo|pareto|cost
 *   GET /api/v1/models/:model(/summary)      one model across every kind
 *   GET /api/v1/benchmarks[/:id]             public benchmarks and their definitions
 *   GET /api/v1/rankings?benchmark=&metric=  verified per-model medians
 *   GET /api/v1/runs?benchmark=&model=&kind= public runs newest first
 *   GET /api/v1/overview                     public counts and the newest runs
 *   GET /api/v1/showcase/tasks               the forty showcase tasks, their pairs and votes
 *
 * Reads are public and held for sixty seconds; a read that answered once keeps its last good copy while
 * Bench is down, marked stale with the moment it was read. A read that never answered is null.
 */
const { trim, requestJson, TIMEOUT_MS } = require('./ai-source');
const { createClient } = require('openvibe-sdk/core');
const { createCompareClient: createSdkBench } = require('openvibe-sdk/compare');

const TTL_MS = 60_000;
const STALE_AFTER_MS = 5 * TTL_MS;   // a last copy older than this, with no fresh answer since, reads as stale
const KIND_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const BENCHMARK_RE = /^bmk_[0-9A-HJKMNP-TV-Z]{26}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:+\/~\-]{0,119}$/;
const BOARD_TYPES = Object.freeze(['elo', 'pareto', 'cost']);
const METRICS = Object.freeze(['score', 'value', 'speed', 'consistency', 'horizon']);
// `tickets` is the whole-ticket table (codes.ticket): read for a ticket suite's page, never a sort a visitor picks.
const RANKING_METRICS = Object.freeze([...METRICS, 'tickets']);
const FACTOR_KINDS = Object.freeze(['chat', 'code', 'design', 'image', 'speech', 'search', 'computer', 'game']);
const FACTOR_DAYS = Object.freeze([7, 30, 90, 365]);

const isKindId = (value) => typeof value === 'string' && KIND_RE.test(value);
const isBenchmarkId = (value) => typeof value === 'string' && BENCHMARK_RE.test(value);
const isModelName = (value) => typeof value === 'string' && MODEL_RE.test(value);

function normaliseFactorKind(value) {
    const raw = Array.isArray(value) ? value[0] : value;
    return FACTOR_KINDS.includes(raw) ? raw : 'code';
}

function normaliseFactorDays(value) {
    const n = Number(Array.isArray(value) ? value[0] : value);
    return FACTOR_DAYS.includes(n) ? n : 90;
}

function normaliseMetric(value) {
    const raw = Array.isArray(value) ? value[0] : value;
    return METRICS.includes(raw) ? raw : 'score';
}

function normaliseLimit(value) {
    const n = parseInt(Array.isArray(value) ? value[0] : value, 10);
    return Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 20;
}

function normaliseTab(value) {
    const raw = Array.isArray(value) ? value[0] : value;
    return BOARD_TYPES.includes(raw) ? raw : 'elo';
}

function createBenchClient({ config = {}, fetchImpl = globalThis.fetch, log = console, now = () => Date.now(), timeoutMs = TIMEOUT_MS, optOuts = null } = {}) {
    // OV_BENCH_INTERNAL_URL (plan §X step 2c): Bench runs in Compare's own process, so its reads go over loopback
    // instead of through the edge (whose bench_api rate limit answered Compare's cold start with 429s).
    const baseUrl = trim(config.benchUrl || process.env.OV_BENCH_INTERNAL_URL || 'https://openvibe.compare');
    const clock = typeof now === 'function' ? now : () => Date.now();
    const shared = createSdkBench(createClient({ fetch: fetchImpl, retries: 0 }), { baseUrl });

    const boards = new Map();
    const models = new Map();
    const catalog = new Map();
    const results = new Map();

    function keep(store, key, data, cap) {
        store.set(key, data);
        while (store.size > cap) store.delete(store.keys().next().value);
    }

    // One refresh per key at a time (11-13): stale while revalidating.
    const refreshing = new Map();

    // The board policy (item 73, review #258 (1)): every copy is kept with the model opt-outs it was read under. When
    // Bench rides in this process, `optOuts` reads them; a copy read under other opt-outs is dropped, warm or stale, so
    // an opted-out model never lingers on a cached board. A failed policy read keeps the last one seen.
    let policySeen = '';
    async function policy() {
        if (typeof optOuts !== 'function') return '';
        try { policySeen = [...(await optOuts() || [])].map(String).sort().join('\n'); }
        catch (err) { log.warn(`[OpenVibe.Compare] bench opt-outs unavailable: ${String(err && err.message || err).slice(0, 160)}`); }
        return policySeen;
    }

    // `revalidate`: a copy past its minute is not served as fresh; the caller waits for the refresh (shared with any
    // already running), and a refresh that fails, or failed within the minute, answers stale. For a decision a cached
    // copy must not make alone: a suite's visibility, which Bench's 404 for a private one would otherwise keep (12-24).
    // `accept`: an answer it turns down is a failed read, so it never replaces the last good copy (plan 278).
    async function read(store, key, path, label, cap, loader = null, { revalidate = false, accept = null } = {}) {
        const sig = await policy();
        const atMs = clock();
        let hit = store.get(key);
        if (hit && hit.sig !== sig) { store.delete(key); hit = null; }
        // A refresh started under other opt-outs is not joined: its answer belongs to that policy.
        const rk = `${sig}\u0000${key}`;
        if (hit && hit.atMs + TTL_MS > atMs) return { data: hit.data, at: hit.at, stale: false };
        if (hit && hit.retryAtMs > atMs) return { data: hit.data, at: hit.at, stale: true };
        if (hit && revalidate) {
            if (!refreshing.has(rk)) refreshing.set(rk, fetchInto(store, key, path, label, cap, loader, hit, sig, accept).catch(() => null).finally(() => refreshing.delete(rk)));
            const fresh = await refreshing.get(rk);
            return fresh && !fresh.stale ? fresh : { data: hit.data, at: hit.at, stale: true };
        }
        if (hit) {
            // Past its minute, the last good answer serves at once and a fresh one is fetched behind it, so a visitor
            // never waits on Bench's timeout (a page took 11 s when a board read was aborted). A refresh that failed
            // marks it stale (retryAtMs, above); the age is only a backstop for a refresh that never answers. At two
            // minutes it fired on every rebuild of /ai's comparison (cached two minutes itself), so the page said
            // "OpenVibe.Bench is unavailable" while every read succeeded (11-14).
            if (!refreshing.has(rk)) {
                refreshing.set(rk, fetchInto(store, key, path, label, cap, loader, hit, sig, accept).catch(() => null).finally(() => refreshing.delete(rk)));
            }
            return { data: hit.data, at: hit.at, stale: atMs - hit.atMs > STALE_AFTER_MS };
        }
        if (refreshing.has(rk)) return refreshing.get(rk);
        const first = fetchInto(store, key, path, label, cap, loader, null, sig, accept).finally(() => refreshing.delete(rk));
        refreshing.set(rk, first);
        return first;
    }

    async function fetchInto(store, key, path, label, cap, loader, hit, sig = '', accept = null) {
        const atMs = clock();
        let data = null;
        if (loader) {
            try { data = await loader(); }
            catch (err) { log.warn(`[OpenVibe.Compare] ${label} unavailable: ${String(err && err.message || err).slice(0, 160)}`); }
        } else data = await requestJson(`${baseUrl}${path}`, { fetchImpl, log, timeoutMs, label });
        if (data !== null && typeof accept === 'function' && !accept(data)) {
            log.warn(`[OpenVibe.Compare] ${label} unavailable: an answer with nothing usable in it`);
            data = null;
        }
        if (data === null) {
            if (hit) hit.retryAtMs = atMs + TTL_MS;
            return hit ? { data: hit.data, at: hit.at, stale: true } : null;
        }
        const entry = { data, atMs, at: new Date(atMs).toISOString(), sig };
        keep(store, key, entry, cap);
        return { data, at: entry.at, stale: false };
    }

    function kinds() {
        return read(boards, 'kinds', '/api/v1/kinds', 'bench kinds', 500);
    }

    async function board(kindId, type = 'elo') {
        if (!isKindId(kindId) || !BOARD_TYPES.includes(type)) return null;
        return read(
            boards,
            `board:${kindId}:${type}`,
            `/api/v1/boards/${encodeURIComponent(kindId)}?type=${type}`,
            `bench board (${kindId}, ${type})`,
            500,
            type === 'elo' ? async () => {
                let data;
                try {
                    data = await shared.ratings.get(kindId, { signal: AbortSignal.timeout(timeoutMs) });
                } catch (err) {
                    // A kind with no public rating yet is an empty board, not Bench being away: on 11-14 chat.willing's
                    // 404 kept /ai saying "OpenVibe.Bench is unavailable" while Bench answered everything else.
                    if (err && err.code === 'bench.kind_not_found') return { board: { kind_id: kindId, type: 'elo', rows: [] }, no_public_rating: true };
                    throw err;
                }
                return { ...data, board: { ...data.board, rows: (data.board && data.board.rows || []).filter((row) => row.games >= 20) } };
            } : null,
        );
    }

    async function modelSummary(model) {
        if (!isModelName(model)) return null;
        return read(models, `model:${model}`, `/api/v1/models/${encodeURIComponent(model)}`, `bench model (${model})`, 200);
    }

    // Bench lists at most 200 benchmarks, newest first. A kind board names its kind, so Bench filters before that cap:
    // filtered here afterwards, 200 newer benchmarks of other kinds pushed an older suite off its board (12-24).
    // `revalidate` (see read): a kind board shows a suite's rows only on a list Bench answered this minute.
    async function benchmarks({ kind = null, revalidate = false } = {}) {
        if (kind != null && !isKindId(kind)) return null;
        const query = kind ? `kind=${encodeURIComponent(kind)}&limit=200` : 'limit=200';
        return read(catalog, kind ? `benchmarks:${kind}` : 'benchmarks', `/api/v1/benchmarks?${query}`, kind ? `bench benchmarks (${kind})` : 'bench benchmarks', 100, null, { revalidate });
    }

    async function benchmark(id, { revalidate = false } = {}) {
        if (!isBenchmarkId(id)) return null;
        return read(catalog, `benchmark:${id}`, `/api/v1/benchmarks/${encodeURIComponent(id)}`, `bench benchmark (${id})`, 500, null, { revalidate });
    }

    function overview({ revalidate = false } = {}) {
        return read(catalog, 'overview', '/api/v1/overview', 'bench overview', 20, null, { revalidate });
    }

    async function rankings(benchmarkId, metric = 'score') {
        if (!isBenchmarkId(benchmarkId) || !RANKING_METRICS.includes(metric)) return null;
        return read(results, `rankings:${benchmarkId}:${metric}`, `/api/v1/rankings?benchmark=${encodeURIComponent(benchmarkId)}&metric=${metric}`, `bench rankings (${benchmarkId}, ${metric})`, 500);
    }

    async function runs({ benchmark = null, model = null, kind = null, limit = 20, offset = 0, before = null } = {}) {
        if (benchmark != null && !isBenchmarkId(benchmark)) return null;
        if (model != null && !isModelName(model)) return null;
        if (kind != null && !isKindId(kind)) return null;
        const params = new URLSearchParams();
        if (benchmark) params.set('benchmark', benchmark);
        if (model) params.set('model', model);
        if (kind) params.set('kind', kind);
        params.set('limit', String(normaliseLimit(limit)));
        const off = Math.max(0, Math.floor(Number(offset) || 0));
        if (off) params.set('offset', String(off));
        if (before && before.ts != null && before.id != null) { params.set('before_ts', String(before.ts)); params.set('before_id', String(before.id)); }
        const query = params.toString();
        return read(results, `runs:${query}`, `/api/v1/runs?${query}`, `bench runs (${query})`, 500);
    }

    async function modelDetail(model) {
        if (!isModelName(model)) return null;
        return read(models, `detail:${model}`, `/api/v1/models/${encodeURIComponent(model)}/summary`, `bench model detail (${model})`, 200);
    }

    // Model and harness apart (bench.rating@1 1.1.0 factors): one fit per task kind, category and window.
    /** One day's daily prompts and their answers (bench.dailyFor), as read. Null on a bad date. */
    async function daily(date) {
        const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : null;
        const t = d ? Date.parse(`${d}T00:00:00.000Z`) : NaN;
        if (!d || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== d) return null;
        return read(results, `daily:${d}`, `/api/v1/daily?date=${d}`, `bench daily (${d})`, 50);
    }

    /**
     * Bench's forty showcase tasks and how near each is to a side-by-side vote (GET /api/v1/showcase/tasks, plan 278).
     * `accept` is the caller's test of a usable list: an answer it turns down is a failed read, never the cached copy.
     */
    function showcaseTasks({ accept = null } = {}) {
        return read(results, 'showcase:tasks', '/api/v1/showcase/tasks', 'bench showcase tasks', 50, null, { accept });
    }

    async function factors({ taskKind = 'code', category = null, days = 90 } = {}) {
        const kind = normaliseFactorKind(taskKind);
        const span = normaliseFactorDays(days);
        const cat = category ? String(category).slice(0, 64) : null;
        const params = new URLSearchParams({ task_kind: kind, days: String(span) });
        if (cat) params.set('category', cat);
        const query = params.toString();
        return read(results, `factors:${query}`, `/api/v1/factors?${query}`, `bench factors (${query})`, 500);
    }

    return {
        kinds, board, modelSummary, benchmarks, benchmark, overview, rankings, runs, modelDetail, factors, daily, showcaseTasks, policy,
        baseUrl, ttlMs: TTL_MS, isKindId, isBenchmarkId, isModelName, normaliseTab, normaliseMetric, normaliseLimit,
        normaliseFactorKind, normaliseFactorDays,
    };
}

module.exports = {
    createBenchClient, TTL_MS, BOARD_TYPES, METRICS, FACTOR_KINDS, FACTOR_DAYS,
    isKindId, isBenchmarkId, isModelName, normaliseTab, normaliseMetric, normaliseLimit, normaliseFactorKind, normaliseFactorDays,
};
