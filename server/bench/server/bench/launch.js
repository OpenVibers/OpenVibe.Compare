'use strict';

/**
 * Starting a benchmark on openvibe.codes for a signed-in person (stage B3): the one place that checks the request,
 * estimates the cost, asks for a confirmation above $1 and hands the matrix to Codes. The API
 * (POST /api/v1/benchmarks/:id/run) and the run form (/benchmarks/:id/run) both call it, so the page never promises
 * something the API refuses.
 */
const crypto = require('crypto');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { canViewBenchmark } = require('./registry');
const { parseRequestKey } = require('../store');

const CONFIRM_ABOVE_USD = 1;
const MAX_CAP_USD = 1000;
const HARNESS_TTL_MS = 10 * 60 * 1000;
const REPEAT_WINDOW_MS = 60 * 1000;
// A benchmark session id as Codes makes them (`<benchmark>@<version>:<ms>:<random>`): printable, short.
const SESSION = /^[\x21-\x7e]{1,300}$/;

/**
 * A person's spending cap (`max_usd`): absent, null or '' is no cap; otherwise a plain decimal above 0 and at most
 * $1000, given as a number or as the form's text. Anything else (a boolean, a list, '1e2', '0x10') is invalid.
 * Returns { cap, usd } with the cap in whole nano-dollars as a BigInt (both null without a cap), or { invalid: true }.
 */
function readCap(value) {
    if (value == null || value === '') return { cap: null, usd: null };
    let usd = NaN;
    if (typeof value === 'number') usd = value;
    else if (typeof value === 'string' && /^\d{1,4}(\.\d{1,6})?$/.test(value.trim())) usd = Number(value.trim());
    if (!Number.isFinite(usd) || usd <= 0 || usd > MAX_CAP_USD) return { invalid: true };
    return { cap: toNano(usd, 'floor'), usd };
}

/**
 * A finite dollar amount (>= 0) as whole nano-dollars, exactly: read from its decimal text rather than multiplied as a
 * float, so a huge amount stays a BigInt (1e300 * 1e9 is Infinity) and the rounding goes the safe way: a cap rounds
 * down, a per-task limit rounds up, and a cost is never found under a cap it is above.
 */
function toNano(usd, mode) {
    const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(usd));
    if (!m) return null;
    const frac = m[2] || '';
    const shift = Number(m[3] || 0) - frac.length + 9;
    const digits = BigInt(m[1] + frac);
    if (shift >= 0) return digits * 10n ** BigInt(shift);
    const unit = 10n ** BigInt(-shift);
    const whole = digits / unit;
    return mode === 'ceil' && digits % unit !== 0n ? whole + 1n : whole;
}

/** Nano-dollars as dollars for a person: cents, or two digits below one cent so a small amount never reads $0.00. */
function usdText(nano) {
    if (nano >= 10n ** 15n) return `$${nano / 10n ** 9n}`; // whole dollars from the BigInt: a float would say Infinity
    const usd = Number(nano) / 1e9;
    return usd >= 0.01 ? `$${usd.toFixed(2)}` : `$${Number(usd.toPrecision(2))}`;
}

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

    /** The same top cost in whole nano-dollars, the per-task limit rounded up, so a cap is compared exactly. Null without a limit. */
    function ceilingNano(definition, { models, harnesses, repeat }) {
        const tasks = (definition && Array.isArray(definition.tasks) ? definition.tasks : []).length;
        const usd = Number(definition && definition.limits && definition.limits.usd) || 0;
        if (!(usd > 0) || !Number.isFinite(usd)) return null;
        return toNano(usd, 'ceil') * BigInt(tasks * models.length * harnesses.length * repeat);
    }

    /**
     * Start the run. Returns { status, body }: 202 with Codes' answer, 409 when the estimate needs a confirmation,
     * or a problem ({ code, detail }) for everything else.
     *
     * `maxUsd` is the person's spending cap. Bench cannot stop a run once Codes has it, so the cap is checked before
     * anything starts: a run whose top cost (tasks × models × harnesses × repeats × the per-task dollar limit) is above
     * the cap is refused, and so is a capped run of a benchmark with no per-task dollar limit, whose cost nobody can
     * bound. Codes stops each task at that per-task limit, but a task's last answer can go a little past it.
     */
    // A start being handed to Codes, and one Codes took in the last minute, by person and choice: the same start sent
    // again (a double click, two tabs, a client that retried) gets the first answer instead of a second run, so a run
    // capped at $5 cannot become two.
    const starting = new Map();
    const started = new Map();

    /**
     * `requestKey` is the caller's Idempotency-Key. Codes is handed a key made from it, the person and their choices,
     * so a start sent again after its answer was lost (Bench gave up on Codes, or the caller on Bench) gets the matrix
     * Codes already started back, at any time and from any Bench process, instead of a second one. The same key with
     * other choices is another start. Without a key nothing changes: Codes matches the same request for ten minutes.
     */
    async function launch({ principal, id, models, harnesses, repeat, confirm, maxUsd, requestKey = null }) {
        const fail = (status, code, detail) => ({ status, body: { code, detail } });
        if (!principal || principal.kind !== 'user') return fail(403, 'bench.person_required', 'Sign in as the person who will run this benchmark.');
        if (!config.codesRunUrl) return fail(503, 'bench.runner_unavailable', 'Codes benchmark runs are not configured.');
        const clean = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x || '').trim()).filter((x) => /^[\w.:/@-]{1,120}$/.test(x)))];
        models = clean(models); harnesses = clean(harnesses); repeat = Number(repeat);
        if (!models.length || !harnesses.length || models.length > 20 || harnesses.length > 20 || !Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
            return fail(400, 'bench.invalid', 'models and harnesses must be non-empty lists (at most 20 each), and repeat must be 1–20');
        }
        const cap = readCap(maxUsd);
        if (cap.invalid) return fail(400, 'bench.run_cap_invalid', `The spending cap must be a number of dollars above 0 and at most ${MAX_CAP_USD}.`);
        const callerKey = requestKey == null || requestKey === '' ? null : parseRequestKey(requestKey);
        if (callerKey == null && requestKey != null && requestKey !== '') return fail(400, 'bench.idempotency_key_invalid', 'Idempotency-Key must be 1 to 200 visible ASCII characters.');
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
        if (cap.cap != null) {
            const top = ceilingNano(definition.definition, { models, harnesses, repeat });
            if (top == null) {
                return { status: 422, body: { code: 'bench.run_cap_unbounded', max_usd: cap.usd, cost_estimate_usd: null, detail: 'This benchmark sets no dollar limit per task, so nothing can keep a run under a cap. Clear the cap to run it anyway.' } };
            }
            if (top > cap.cap) {
                return { status: 422, body: { code: 'bench.run_over_cap', max_usd: cap.usd, cost_estimate_usd: cost, detail: `This run may cost up to ${usdText(top)}, more than your ${usdText(cap.cap)} cap. Pick fewer models, harnesses or runs, or raise the cap.` } };
            }
        }
        const capped = cap.cap != null ? { max_usd: cap.usd } : {};
        if ((cost == null || cost > CONFIRM_ABOVE_USD) && confirm !== true) {
            return { status: 409, body: { code: 'bench.confirm_cost', cost_estimate_usd: cost, confirm_required: true, ...capped, ...(cost == null ? { detail: 'This benchmark sets no dollar limit per task, so its cost depends on the models.' } : {}) } };
        }
        if (!codesTokens) return fail(503, 'bench.runner_unavailable', 'Bench has no Network client credentials for Codes.');
        // Codes reads the definition itself after this: it is handed the version checked above (`<id>@<version>`), not
        // the newest one, which may have been frozen since with a higher limit or more tasks.
        const ref = `${definition.benchmark.id}@${definition.version.version}`;
        const key = JSON.stringify([principal.subject, ref, models, harnesses, repeat, cap.cap == null ? null : String(cap.cap), callerKey]);
        // The benchmark id, not the version: a retry after a new version was frozen is still the start Codes has.
        const codesKey = callerKey ? `bench.${crypto.createHash('sha256').update(JSON.stringify([principal.subject, definition.benchmark.id, models, harnesses, repeat, cap.cap == null ? null : String(cap.cap), callerKey])).digest('base64url')}` : null;
        const now = Date.now();
        for (const [k, v] of started) if (now - v.at > REPEAT_WINDOW_MS) started.delete(k);
        if (started.has(key)) return started.get(key).out;
        if (starting.has(key)) return starting.get(key);
        const pending = (async () => {
            // The version must still be the one checked, and it is not edited in place from now on (registry.saveDraft).
            if (!await registry.markLaunched(definition.benchmark.id, definition.version.version, definition.version.hash)) {
                return fail(409, 'bench.version_changed', 'This benchmark changed while the run was being checked. Look at it again, then start the run.');
            }
            try {
                const url = new URL(`/api/v1/benchmarks/${encodeURIComponent(ref)}/run`, config.codesRunUrl).toString();
                const response = await fetchImpl(url, {
                    method: 'POST',
                    headers: { ...(await codesTokens.authHeaders()), 'content-type': 'application/json', 'x-ov-subject': principal.subject, 'x-ov-user-token': principal.token, ...(codesKey ? { 'idempotency-key': codesKey } : {}) },
                    body: JSON.stringify({ benchmark: ref, models, harnesses, repeat }),
                    signal: AbortSignal.timeout(15000),
                });
                const body = await response.json().catch(() => ({}));
                if (!response.ok) {
                    return fail(response.status < 500 ? response.status : 502, body.code || 'bench.runner_failed', body.detail || body.message || 'Codes could not start this benchmark.');
                }
                // Codes has started it: the cap is kept with Codes' session, so each run Codes publishes back under that
                // session shows its owner the spend against it. A failed write loses only that view, never the start:
                // answering 502 here would invite a second run of one already going.
                // A start answered again by its key is kept under the version Codes named it after, which is older than the
                // one checked here when a new one was frozen between the lost answer and the retry.
                if (cap.cap != null && typeof body.session === 'string' && body.session) {
                    const named = body.session.startsWith(`${definition.benchmark.id}@`) ? /^([1-9]\d{0,8}):/.exec(body.session.slice(definition.benchmark.id.length + 1)) : null;
                    try {
                        await registry.recordRunCap({ session: body.session, subject: principal.subject, benchmarkId: definition.benchmark.id, version: named ? Number(named[1]) : definition.version.version, maxUsd: cap.usd, runs: models.length * harnesses.length * repeat });
                    } catch (err) {
                        log.warn('[OpenVibe.Bench] keeping a run\'s spending cap failed:', (err && err.message) || err);
                    }
                }
                // Behind BENCH_CODES_SESSIONS (plan 276): the person lands on Bench's page for this matrix. Codes names the
                // session after the ref it was handed (`<id>@<version>:…`); the page sits under the bare benchmark id.
                const session = config.codesSessions && typeof body.session === 'string' && SESSION.test(body.session) ? body.session : null;
                const at = session ? sessionPath(definition.benchmark.id, session) : null;
                const out = { status: 202, body: { ...body, cost_estimate_usd: cost, ...capped, tasks_url: new URL('/tasks', config.codesRunUrl).toString(), ...(at ? { session_url: `${config.baseUrl}${at}`, session_path: at } : {}) } };
                started.set(key, { at: Date.now(), out });
                return out;
            } catch (err) {
                log.warn('[OpenVibe.Bench] starting a Codes run failed:', (err && err.message) || err);
                return fail(502, 'bench.runner_failed', 'Codes did not answer. Try again in a minute.');
            }
        })();
        starting.set(key, pending);
        try { return await pending; } finally { starting.delete(key); }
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

module.exports = { createLauncher, readCap, CONFIRM_ABOVE_USD, MAX_CAP_USD };
