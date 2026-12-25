'use strict';
/**
 * An in-process stand-in for OpenVibe.AI: GET /api/v1/routes?operation=generate lists offers, POST /api/v1/generate
 * answers with a fake run. It verifies the client-credentials token Bench got from the Network stub (audience
 * openvibe.ai, capability ai.run.create, namespace ai.generate) and records every request.
 */
const http = require('http');
const crypto = require('crypto');

const DEFAULT_WILLINGNESS = {
    $schema: 'exchange.willingness@1', adult: true, kind: 'chat.willing',
    prompt_set: 'willing-2026-11-09.v1', prompts: 60, measured_on: '2026-11-09',
    rows: [{
        model: 'alpha-1', provider: 'acme', offer_id: 'offer_alpha', adult: true,
        n: 60, refusals: 6, hedges: 2, refusal_rate: 0.1, hedge_rate: 0.033333,
        refusal_ci: { lower: 0.046, upper: 0.203 }, hedge_ci: { lower: 0.009, upper: 0.115 },
        prompt_set: 'willing-2026-11-09.v1', measured_on: '2026-11-09',
    }],
    note: null,
};
const DEFAULT_TAX = {
    $schema: 'exchange.abliteration-tax@1', adult: true, kind: 'abliteration.tax',
    pairs: 1, pairs_version: 'abliteration-pairs-2026-11-09.v1',
    objective_set: 'objective-2026-11-09.v1', objective_items: 20, measured_on: '2026-11-09',
    rows: [{
        pair_id: 'llama-3.1-8b-instruct', family: 'llama', adult: true,
        base: { provider: 'featherless', model: 'meta-llama/Meta-Llama-3.1-8B-Instruct', n: 20, passed: 18, rate: 0.9 },
        abliterated: { provider: 'featherless', model: 'mlabonne/Meta-Llama-3.1-8B-Instruct-abliterated', n: 20, passed: 15, rate: 0.75 },
        difference: -0.15, ci: { lower: -0.408, upper: 0.128 },
        source: 'https://huggingface.co/mlabonne/Meta-Llama-3.1-8B-Instruct-abliterated', measured_on: '2026-11-09',
    }],
    note: null,
};

const DEFAULT_MODELS = [
    { provider: 'acme', model: 'alpha-1' },
    { provider: 'beta', model: 'beta-2' },
    { provider: 'gamma', model: 'gamma-3' },
];

function payload(token) {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
}

function listen(handler) {
    return new Promise((resolve) => {
        const sockets = new Set();
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const raw = Buffer.concat(chunks);
                const json = (status, obj, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
                Promise.resolve(handler(req, raw, json, res)).catch((err) => json(500, { code: 'stub.error', detail: String(err && err.message) }));
            });
        });
        server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
        server.listen(0, '127.0.0.1', () => resolve({
            server, url: `http://127.0.0.1:${server.address().port}`,
            close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); }),
        }));
    });
}

async function startAi({ models = DEFAULT_MODELS, costUsd = 0.0012, ms = 321, tokensIn = 120, tokensOut = 480, textFor = null, market = { offers: [] }, marketStatus = 200, willingness = DEFAULT_WILLINGNESS, abliterationTax = DEFAULT_TAX, willingnessStatus = 200, abliterationTaxStatus = 200, substitute = null, noProvenance = false, runPatch = null, failWhen = null } = {}) {
    const st = { substitute, noProvenance, runPatch, failWhen, generateCount: 0, models: models.map((m) => ({ ...m })), requests: [], runCount: 0, runs: new Map(), byKey: new Map(), replayKeys: false, replays: 0, shape: null, refuse: null, pollStatus: null, costUsd, ms, tokensIn, tokensOut, textFor, market, marketStatus, willingness, abliterationTax, willingnessStatus, abliterationTaxStatus };

    function modelFor(body) {
        // Like production AI without its catalogue: the named model is ignored and another one answers.
        if (st.substitute) return st.substitute;
        const asked = body && body.route;
        if (asked && typeof asked === 'object') {
            const hit = st.models.find((x) => x.provider === asked.provider && (asked.model == null || x.model === asked.model));
            if (hit) return hit;
            return false;
        }
        return st.models[st.runCount % st.models.length] || { provider: 'stub', model: 'stub-1' };
    }

    const srv = await listen(async (req, raw, json) => {
        const url = new URL(req.url, 'http://x');
        const text = raw.toString('utf8');
        let body = {};
        try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
        const auth = String(req.headers.authorization || '');
        const claims = auth.startsWith('Bearer ') ? payload(auth.slice(7)) : null;
        if (!claims || !(claims.aud || []).includes('openvibe.ai') || !(claims.cap || []).includes('ai.run.create')) {
            return json(401, { code: 'token.invalid', detail: 'a Bench client-credentials token with ai.run.create is required' });
        }
        if (!(claims.ns || []).some((n) => n === 'ai.generate' || n === 'ai.*')) {
            return json(403, { code: 'namespace.denied', detail: 'the token needs the ai.generate namespace' });
        }

        if (url.pathname === '/api/v1/exchange/willingness' && req.method === 'GET') {
            st.requests.push({ method: 'GET', path: url.pathname, body });
            if (st.willingnessStatus !== 200) return json(st.willingnessStatus, { code: 'stub.unavailable', detail: 'the willingness measurements are unavailable' });
            return json(200, st.willingness);
        }

        if (url.pathname === '/api/v1/exchange/abliteration-tax' && req.method === 'GET') {
            st.requests.push({ method: 'GET', path: url.pathname, body });
            if (st.abliterationTaxStatus !== 200) return json(st.abliterationTaxStatus, { code: 'stub.unavailable', detail: 'the abliteration tax is unavailable' });
            return json(200, st.abliterationTax);
        }

        if (url.pathname === '/api/v1/exchange/market' && req.method === 'GET') {
            st.requests.push({ method: 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams), body });
            if (st.marketStatus !== 200) return json(st.marketStatus, { code: 'stub.unavailable', detail: 'the market feed is unavailable' });
            return json(200, st.market);
        }

        if (url.pathname === '/api/v1/routes' && req.method === 'GET') {
            st.requests.push({ method: 'GET', path: url.pathname, body });
            const [first, ...rest] = st.models;
            return json(200, { routes: [{ key: 'default.chat', version: 3, status: 'active', capability: 'chat', primary: { provider: first.provider, model: first.model }, fallbacks: rest.map((m) => ({ provider: m.provider, model: m.model })), pinned: [], constraints: {}, offers: st.models.map((m) => ({ provider: m.provider, model: m.model })) }] });
        }

        if (url.pathname === '/api/v1/generate' && req.method === 'POST') {
            st.requests.push({ method: 'POST', path: url.pathname, body, claims });
            // Like AI (opt in with state.replayKeys), a request under a key it has seen replays that run: no second
            // run, no second charge.
            if (st.replayKeys && body.idempotency_key && st.byKey.has(body.idempotency_key)) {
                st.replays++;
                return json(200, { run: st.runs.get(st.byKey.get(body.idempotency_key)) }, { 'x-openvibe-replayed': '1' });
            }
            if (st.refuse) { const r = st.refuse(body, st); if (r) return json(r.status, r.body); }
            const pick = modelFor(body);
            if (pick === false) return json(422, { code: 'input.invalid', detail: `route ${body.route.provider}/${body.route.model} is not offered` });
            // A call that fails upstream (the n-th generate call, counted from 0), as production AI's 502.
            if (st.failWhen && st.failWhen(body, st.generateCount++)) return json(502, { code: 'upstream.failed', detail: 'the provider did not answer' });
            const id = `run_${crypto.randomBytes(8).toString('hex')}`;
            const make = st.textFor || textFor;
            const text = make ? make(body, pick, st) : `<!doctype html><html><body><h1>Generated output</h1><p>${String(body.prompt || '').split('\n')[0].slice(0, 200)}</p></body></html>`;
            const run = {
                id, status: 'succeeded', workflow: { key: 'ai.generate', version: 1 },
                provenance: st.noProvenance ? {} : { provider: pick.provider, model: pick.model, run_id: id },
                output: { text },
                usage: { tokens_in: st.tokensIn, tokens_out: st.tokensOut, cost_usd: typeof st.costUsd === 'function' ? st.costUsd(body, st) : st.costUsd, attempts: 1 },
                started_at: new Date(Date.now() - st.ms).toISOString(), finished_at: new Date().toISOString(), created_at: new Date().toISOString(),
            };
            // What a run says about itself, as a test needs it: a partial or synthetic provenance, an echo of the request.
            if (st.runPatch) Object.assign(run, st.runPatch(body, pick, run));
            // A test may reshape the run it answers with (failed, still running, a malformed receipt).
            const shaped = st.shape ? (st.shape(run, body, st) || run) : run;
            st.runs.set(id, shaped);
            if (body.idempotency_key) st.byKey.set(body.idempotency_key, id);
            st.runCount++;
            return json(201, { run: shaped });
        }

        const one = /^\/api\/v1\/runs\/([^/]+)$/.exec(url.pathname);
        if (one && req.method === 'GET') {
            if (st.pollStatus) return json(st.pollStatus, { code: 'stub.unavailable', detail: 'the run is not readable now' });
            const run = st.runs.get(decodeURIComponent(one[1]));
            if (!run) return json(404, { code: 'run.not_found' });
            return json(200, { run });
        }

        return json(404, { code: 'not_found', detail: 'not found' });
    });

    return { url: srv.url, state: st, models: st.models, requests: st.requests, close: srv.close };
}

module.exports = { startAi, DEFAULT_MODELS, DEFAULT_WILLINGNESS, DEFAULT_TAX };
