'use strict';

/**
 * Starting a benchmark on openvibe.codes for a signed-in person (stage B3): the one place that checks the request,
 * estimates the cost, asks for a confirmation above $1 and hands the matrix to Codes. The API
 * (POST /api/v1/benchmarks/:id/run) and the run form (/benchmarks/:id/run) both call it, so the page never promises
 * something the API refuses.
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { canViewBenchmark } = require('./registry');

const CONFIRM_ABOVE_USD = 1;
const HARNESS_TTL_MS = 10 * 60 * 1000;
// A benchmark session id as Codes makes them (`<benchmark>:<ms>:<random>`): printable, short.
const SESSION = /^[\x21-\x7e]{1,300}$/;

function createLauncher({ config, registry, fetchImpl = globalThis.fetch, log = console }) {
    const tokensFor = (scope) => (config.oauth && config.oauth.clientSecret ? createServiceTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret, audience: 'openvibe.codes', scope, fetch: fetchImpl,
    }) : null);
    const codesTokens = tokensFor('codes.task.start');
    // Reading and cancelling a started matrix: Bench's own token, so Codes shows only the matrices Bench admitted for
    // the person named in X-OV-Subject.
    const readTokens = tokensFor('codes.task.read');
    const cancelTokens = tokensFor('codes.task.cancel');
    const sessionPath = (id, session) => `/benchmarks/${encodeURIComponent(String(id))}/sessions/${encodeURIComponent(session)}`;

    /**
     * The cost a run may reach: tasks × models × harnesses × repeats × the benchmark's per-task dollar limit. Null when
     * the benchmark sets no dollar limit: then nobody can say, and the run always asks for a confirmation.
     */
    function estimate(definition, { models, harnesses, repeat }) {
        const tasks = (definition && Array.isArray(definition.tasks) ? definition.tasks : []).length;
        const usd = Number(definition && definition.limits && definition.limits.usd) || 0;
        if (!(usd > 0)) return null;
        return Math.round(tasks * models.length * harnesses.length * repeat * usd * 100) / 100;
    }

    /**
     * Start the run. Returns { status, body }: 202 with Codes' answer, 409 when the estimate needs a confirmation,
     * or a problem ({ code, detail }) for everything else.
     */
    async function launch({ principal, id, models, harnesses, repeat, confirm }) {
        const fail = (status, code, detail) => ({ status, body: { code, detail } });
        if (!principal || principal.kind !== 'user') return fail(403, 'bench.person_required', 'Sign in as the person who will run this benchmark.');
        if (!config.codesRunUrl) return fail(503, 'bench.runner_unavailable', 'Codes benchmark runs are not configured.');
        const clean = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x || '').trim()).filter((x) => /^[\w.:/@-]{1,120}$/.test(x)))];
        models = clean(models); harnesses = clean(harnesses); repeat = Number(repeat);
        if (!models.length || !harnesses.length || models.length > 20 || harnesses.length > 20 || !Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
            return fail(400, 'bench.invalid', 'models and harnesses must be non-empty lists (at most 20 each), and repeat must be 1–20');
        }
        const definition = await registry.getDefinition(String(id), { reveal: false });
        if (!definition) return fail(404, 'bench.benchmark_not_found', 'No such benchmark.');
        // A private benchmark is its owner's: another signed-in person cannot start it, even by knowing its id.
        if (!canViewBenchmark(definition.benchmark, { subject: principal.subject })) {
            return fail(404, 'bench.benchmark_not_found', 'No such benchmark.');
        }
        // A set made from a person's own prompts is compared on 3 to 6 models, as the paste form says.
        if (Array.isArray(definition.benchmark.tags) && definition.benchmark.tags.includes('your-prompts')
            && (models.length < 3 || models.length > 6)) {
            return fail(400, 'bench.prompt_models', 'Pick 3 to 6 models for a benchmark made from your own prompts.');
        }
        const cost = estimate(definition.definition, { models, harnesses, repeat });
        if ((cost == null || cost > CONFIRM_ABOVE_USD) && confirm !== true) {
            return { status: 409, body: { code: 'bench.confirm_cost', cost_estimate_usd: cost, confirm_required: true, ...(cost == null ? { detail: 'This benchmark sets no dollar limit per task, so its cost depends on the models.' } : {}) } };
        }
        if (!codesTokens) return fail(503, 'bench.runner_unavailable', 'Bench has no Network client credentials for Codes.');
        try {
            const url = new URL(`/api/v1/benchmarks/${encodeURIComponent(String(id))}/run`, config.codesRunUrl).toString();
            const response = await fetchImpl(url, {
                method: 'POST',
                headers: { ...(await codesTokens.authHeaders()), 'content-type': 'application/json', 'x-ov-subject': principal.subject, 'x-ov-user-token': principal.token },
                body: JSON.stringify({ benchmark: String(id), models, harnesses, repeat }),
                signal: AbortSignal.timeout(15000),
            });
            const body = await response.json().catch(() => ({}));
            if (!response.ok) {
                return fail(response.status < 500 ? response.status : 502, body.code || 'bench.runner_failed', body.detail || body.message || 'Codes could not start this benchmark.');
            }
            const session = config.codesSessions && typeof body.session === 'string' && SESSION.test(body.session) ? body.session : null;
            return { status: 202, body: { ...body, cost_estimate_usd: cost, tasks_url: new URL('/tasks', config.codesRunUrl).toString(), ...(session ? { session_url: `${config.baseUrl}${sessionPath(id, session)}`, session_path: sessionPath(id, session) } : {}) } };
        } catch (err) {
            log.warn('[OpenVibe.Bench] starting a Codes run failed:', (err && err.message) || err);
            return fail(502, 'bench.runner_failed', 'Codes did not answer. Try again in a minute.');
        }
    }

    /**
     * One started matrix from Codes (GET /api/v1/benchmarks/sessions/:session), or with cancel: true the whole matrix
     * cancelled (POST …/cancel). Returns { status, body }: 200 with the counts, 404 when it is not this person's (or
     * the switch is off), 502/503 when Codes did not answer. A count Codes did not send stays null, never 0.
     */
    async function session({ principal, session: id, cancel = false }) {
        const fail = (status, code, detail) => ({ status, body: { code, detail } });
        if (!config.codesSessions || !config.codesRunUrl) return fail(404, 'bench.session_not_found', 'No such run.');
        if (!principal || principal.kind !== 'user') return fail(403, 'bench.person_required', 'Sign in as the person who started this run.');
        if (!SESSION.test(String(id || ''))) return fail(404, 'bench.session_not_found', 'No such run.');
        const tokens = cancel ? cancelTokens : readTokens;
        if (!tokens) return fail(503, 'bench.runner_unavailable', 'Bench has no Network client credentials for Codes.');
        try {
            const url = new URL(`/api/v1/benchmarks/sessions/${encodeURIComponent(id)}${cancel ? '/cancel' : ''}`, config.codesRunUrl).toString();
            // redirect: 'manual': a Codes without this route moves it elsewhere; that is "no answer", and the token
            // and the person's id are never sent on to another host.
            const response = await fetchImpl(url, {
                method: cancel ? 'POST' : 'GET', redirect: 'manual',
                headers: { ...(await tokens.authHeaders()), 'x-ov-subject': principal.subject },
                signal: AbortSignal.timeout(10000),
            });
            const body = await response.json().catch(() => null);
            if (response.status === 404) return fail(404, 'bench.session_not_found', 'No such run of yours.');
            if (response.status !== 200 || !body || typeof body !== 'object') return fail(502, 'bench.runner_failed', 'Codes did not answer.');
            const n = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
            // A cancel is confirmed only by its counts: a 200 without them (another handler, another shape) is no answer.
            if (cancel && (n(body.cancelled) == null || n(body.stopped) == null)) return fail(502, 'bench.runner_failed', 'Codes did not confirm the cancel.');
            return { status: 200, body: { session: id, total: n(body.total), running: n(body.running), ended: n(body.ended), waiting: n(body.waiting), limit: n(body.limit), ...(cancel ? { cancelled: n(body.cancelled), stopped: n(body.stopped) } : {}) } };
        } catch (err) {
            log.warn(`[OpenVibe.Bench] ${cancel ? 'cancelling' : 'reading'} a Codes benchmark session failed:`, (err && err.message) || err);
            return fail(502, 'bench.runner_failed', 'Codes did not answer.');
        }
    }

    // The harnesses Codes offers, for the run form: read from Codes and kept ten minutes. Unreachable, the form falls
    // back to the benchmark's own matrix.
    let harnessCache = { at: 0, list: null };
    async function harnessList() {
        if (harnessCache.list && Date.now() - harnessCache.at < HARNESS_TTL_MS) return harnessCache.list;
        if (!config.codesRunUrl) return [];
        try {
            const res = await fetchImpl(new URL('/api/v1/harnesses', config.codesRunUrl).toString(), { signal: AbortSignal.timeout(5000) });
            const body = await res.json();
            const rows = Array.isArray(body) ? body : (body.harnesses || body.offers || []);
            const list = rows.map((h) => ({ id: String(h.id || ''), label: String(h.label || h.name || h.id || '') })).filter((h) => h.id);
            harnessCache = { at: Date.now(), list };
            return list;
        } catch (err) {
            log.warn('[OpenVibe.Bench] Codes harness list unavailable:', (err && err.message) || err);
            return harnessCache.list || [];
        }
    }

    return { launch, estimate, harnessList, session, sessionPath, CONFIRM_ABOVE_USD };
}

module.exports = { createLauncher, CONFIRM_ABOVE_USD };
