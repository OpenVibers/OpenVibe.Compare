'use strict';
const crypto = require('crypto');
const { PRIVATE_KIND_IDS } = require('../kinds');
const money = require('./eval-money');
const { failedReceipt } = require('./receipts');

/**
 * Bench's generation workers. A round (or private eval run) is created as `queued`; this loop claims it, asks
 * OpenVibe.AI for outputs, stores each with its reported provider/model/cost/time/tokens, and marks it `finished`
 * (at least two usable entries) or `failed`. The loop starts in server/index.js and never under BENCH_DRILL=1;
 * tests call tick() explicitly.
 */
const ERROR_MAX = 500;

function createBenchJobs({ s, bench, ai, config, log = console }) {
    let timer = null;
    let running = false;
    let stopped = false;

    async function claimRound() {
        return await s.tx(async () => {
            // A private kind's round (live.clip) is filled by its submitter, never by Bench's AI.
            const r = await s.db.maybe("SELECT * FROM bench_rounds WHERE status = 'queued' AND NOT (kind_id = ANY($1::text[])) ORDER BY created_at, id LIMIT 1 FOR UPDATE", [PRIVATE_KIND_IDS]);
            if (!r) return null;
            await s.db.exec("UPDATE bench_rounds SET status = 'running' WHERE id = $1", [r.id]);
            return { ...r, status: 'running' };
        });
    }

    async function generateRound(round) {
        const task = await bench.getTask(round.task_id);
        if (!task) throw new Error(`round ${round.id} has no task`);
        const kind = await bench.getKind(round.kind_id);
        if (!kind) throw new Error(`round ${round.id} has no kind`);
        let plan;
        try {
            plan = round.offers && round.offers.length
                ? { slots: round.offers, pool_fallback: round.offers.length < 3 }
                : (typeof ai.slotPlan === 'function' ? await ai.slotPlan() : { slots: await ai.slots(), pool_fallback: false });
        } catch (err) {
            log.warn('[OpenVibe.Bench] AI slots unavailable:', (err && err.message) || err);
            plan = { slots: [{ provider: 'ai', model: null }], pool_fallback: true };
        }
        const slots = (Array.isArray(plan.slots) ? plan.slots : []).slice(0, 3);
        while (slots.length < 3) slots.push({ provider: 'ai', model: null });
        let ok = 0;
        for (let i = 0; i < slots.length; i++) {
            const slot = slots[i] || { provider: 'ai', model: null };
            try {
                const out = await ai.generate({ prompt: task.prompt, kind: kind.entry, slot, roundId: round.id, index: i });
                const entry = await bench.addEntry({
                    roundId: round.id, provider: out.provider, model: out.model,
                    route: { provider: out.provider, model: out.model },
                    receipt: { requested: out.requested || null, ran: out.ran || null, receipt: out.receipt || 'unreported' },
                    payload: out.payload, costUsd: out.cost_usd, ms: out.ms, tokens: out.tokens,
                    uiCheck: out.ui_check, runId: out.run_id,
                });
                if (!entry.error) ok++;
            } catch (err) {
                const detail = String((err && (err.detail || err.message)) || err).slice(0, ERROR_MAX);
                log.warn(`[OpenVibe.Bench] round ${round.id} output ${i} failed:`, detail);
                await bench.addEntry({
                    roundId: round.id,
                    provider: String((slot && slot.provider) || 'ai').slice(0,80),
                    model: String((slot && slot.model) || 'unknown').slice(0,120),
                    route: { provider: slot && slot.provider, model: slot && slot.model },
                    receipt: failedReceipt(slot),
                    payload: {}, error: detail,
                });
            }
        }
        if (ok < 2) await s.db.exec("UPDATE bench_rounds SET status = 'failed' WHERE id = $1", [round.id]);
        return ok;
    }

    async function tickRound() {
        const round = await claimRound();
        if (!round) return null;
        try {
            await generateRound(round);
            return await bench.getRound(round.id);
        } catch (err) {
            log.warn('[OpenVibe.Bench] round job failed:', (err && err.message) || err);
            await s.db.exec("UPDATE bench_rounds SET status = 'failed' WHERE id = $1", [round.id]).catch(() => {});
            throw err;
        }
    }

    // ── Private eval runs (plan item 280: an explicit spending cap) ──
    // A run is claimed under a lease with a fencing token: a worker that is stopped or dies leaves the run for the
    // next one to resume once the lease is over, and a worker that lost its lease can no longer write.
    const leaseMs = () => Math.max(10 * 60_000, 3 * Number((config.ai && config.ai.timeoutMs) || 120_000));
    const leaseUntil = () => new Date(s.now() + leaseMs()).toISOString();

    class LeaseLost extends Error {}

    async function claimEvalRun() {
        return await s.tx(async () => {
            const r = await s.db.maybe(
                `SELECT * FROM bench_eval_runs
                 WHERE status = 'queued'
                    OR (status = 'running' AND lease_token IS NOT NULL AND (lease_until IS NULL OR lease_until < $1::timestamptz))
                 ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
                [s.iso()],
            );
            if (!r) return null;
            let run = { ...r };
            // A run without a cap, queued or resumed, is held to what is left of the allowance when it is on: one
            // admitted while it was off, and one told it was gone and stopped part-way (that answer is not stored).
            if (r.max_nano == null && typeof bench.capUnderAllowance === 'function') {
                const capped = await bench.capUnderAllowance(r);
                if (capped && capped.gone) run.allowance_gone = true;
                else if (capped) run = { ...run, ...capped };
            }
            const token = crypto.randomBytes(12).toString('hex');
            // A run queued before the spending cap has no charge_day: its claim is its admission, so its spend is
            // recorded against the claim's day from here on (a run without one is a run whose spend was never kept).
            const day = new Date(s.now()).toISOString().slice(0, 10);
            await s.db.exec("UPDATE bench_eval_runs SET status = 'running', lease_token = $2, lease_until = $3::timestamptz, charge_day = COALESCE(charge_day, $4::date) WHERE id = $1",
                [r.id, token, leaseUntil(), day]);
            return { ...run, status: 'running', lease_token: token, charge_day: run.charge_day || day };
        });
    }

    const parse = (v, d) => { if (typeof v !== 'string') return v == null ? d : v; try { return JSON.parse(v); } catch { return d; } };

    /**
     * Run a claimed eval run, task by task, from where it stands. With a cap, before each task (the first too) the
     * worker works out the most the task can cost from the pinned offer's published price and an upper bound of its
     * tokens, and starts it only while what the run spent plus that ceiling stays within the cap. That ceiling is
     * written down as the run's hold before the call is made, so a restart finds it. A task with no price is not
     * started (price_unknown); a task whose cost is not known (no amount, a malformed or ambiguous one, a lost
     * answer) ends a capped run (cost_unknown), and so does one that cost more than its ceiling (ceiling_exceeded).
     * Each call carries the idempotency key of its run and task, so a resumed task is the same request to AI, not a
     * second charge.
     */
    async function generateEvalRun(run) {
        const ev = await bench.getEval(run.eval_id, { owner: null });
        if (!ev) throw new Error(`eval run ${run.id} has no eval`);
        const kind = await bench.getKind(ev.kind_id);
        if (!kind) throw new Error(`eval run ${run.id} has no kind`);
        const suite = ev.test_suite || [];
        const offer = (run.offers && run.offers[0]) || { provider: 'ai', model: null };
        const cap = run.max_nano == null ? null : Number(run.max_nano);
        const token = run.lease_token;
        const st = {
            results: (() => { const r = parse(run.results, []); return Array.isArray(r) ? r.slice() : []; })(),
            spent: Number(run.spent_nano) || 0,
            held: Number(run.held_nano) || 0,
            unknown: Number(run.unknown_tasks) || 0,
        };
        let stop = run.allowance_gone ? 'spending_cap' : null;
        for (const r of st.results) if (r && r.ends_run && cap != null) stop = stop || r.ends_run;
        // A run capped when it was resumed may already hold a cost that is not known: it ends like any capped run.
        if (cap != null && st.unknown > 0) stop = stop || 'cost_unknown';
        let price;

        async function save({ finish = false } = {}) {
            const n = await s.db.exec(
                `UPDATE bench_eval_runs SET results = $3::jsonb, spent_nano = $4, held_nano = $5, unknown_tasks = $6,
                    lease_until = $7::timestamptz
                    ${finish ? ", status = 'ready', finished_at = $8::timestamptz, lease_token = NULL" : ''}
                 WHERE id = $1 AND lease_token = $2`,
                [run.id, token, JSON.stringify(st.results), st.spent, st.held, st.unknown, finish ? null : leaseUntil(), ...(finish ? [s.iso()] : [])],
            );
            if (!n) throw new LeaseLost(`eval run ${run.id}: the lease was taken over`);
        }

        async function priceFor() {
            if (price !== undefined) return price;
            price = null;
            if (!offer.provider || offer.provider === 'ai' || !offer.model || typeof ai.market !== 'function') return price;
            try {
                const body = await ai.market({ openWeights: false, limit: 500 });
                price = money.priceOf(body && body.offers, offer);
            } catch (err) {
                log.warn(`[OpenVibe.Bench] eval run ${run.id}: the market feed is unavailable:`, (err && err.message) || err);
            }
            return price;
        }

        const system = typeof ai.systemPrompt === 'function' ? ai.systemPrompt(kind.entry) : '';
        const maxTokens = typeof ai.maxTokensFor === 'function' ? Number(ai.maxTokensFor(kind.entry)) : NaN;

        for (let i = 0; i < suite.length; i++) {
            const task = suite[i];
            const prompt = String((task && task.prompt) || task);
            const text = prompt.slice(0, 500);
            const prev = st.results[i];
            if (prev && prev.state !== 'started') continue;
            if (stopped) {
                // The worker is stopping between tasks: nothing is in flight, so the next worker may resume at once.
                await s.db.exec('UPDATE bench_eval_runs SET lease_until = NULL WHERE id = $1 AND lease_token = $2', [run.id, token]);
                return null;
            }
            const key = `${run.id}_${i}`;
            let ceiling = prev && prev.ceiling_nano != null ? Number(prev.ceiling_nano) : null;
            // A task in flight when the last worker stopped was written down before its call: resent under the same
            // key, AI replays it if the call got there and charges it anew if it did not. One written down before the
            // run had a cap (no ceiling), or in a run that must stop now (the allowance gone), is admitted like a new
            // task first; when it may not start it is not resent, and what its first send cost is not known.
            const inFlight = Boolean(prev);
            if (!inFlight || stop || (cap != null && ceiling == null)) {
                let skip = stop;
                if (!skip && cap != null) {
                    const p = await priceFor();
                    ceiling = p && Number.isSafeInteger(maxTokens) && maxTokens > 0
                        ? money.ceilingNano({ inputTokens: money.inputTokenBound(system, prompt), outputTokens: maxTokens, price: p })
                        : null;
                    if (ceiling == null) skip = 'price_unknown';
                    else if (st.spent + ceiling > cap) skip = 'spending_cap';
                }
                if (skip && inFlight) {
                    // Its first send may have answered, and which model did is not known: never claimed, never 'no_answer'.
                    st.results[i] = { task: text, offer, state: 'skipped', skipped: skip, key, ...failedReceipt(offer), receipt: 'unreported', cost: 'unknown', cost_usd: null, cost_reason: 'not_resent' };
                    st.unknown += 1;
                    st.held = 0;
                    if (cap != null) { st.results[i].ends_run = 'cost_unknown'; stop = stop || 'cost_unknown'; }
                    await save();
                    continue;
                }
                if (skip) {
                    st.results[i] = { task: text, offer, state: 'skipped', skipped: skip };
                    await save();
                    continue;
                }
                // The hold is written before the call: a restart finds the task in flight and what it may cost.
                st.held = ceiling || 0;
                st.results[i] = { task: text, offer, state: 'started', key, ceiling_nano: ceiling, ceiling_usd: money.usdOf(ceiling) };
                await save();
            }
            let out = null;
            let failure = null;
            try {
                out = await ai.generate({ prompt, kind: kind.entry, slot: offer, roundId: run.id, index: i, idempotencyKey: key });
            } catch (err) {
                failure = err;
            }
            // The cost receipt (cost_receipt); `receipt` on the answer is which model answered (receipts.js).
            let receipt = (out ? out.cost_receipt : failure && failure.cost_receipt) || { cost: 'unknown', nano: null, reason: 'no_receipt' };
            // A task resent after a restart was sent before: a refusal now (a key conflict after an upgrade, a 4xx,
            // AI switched off) says nothing of what the first send ran and cost, so it is not a known 0.
            if (prev && prev.state === 'started' && !out && !(failure && failure.run_id) && receipt.cost === 'known') {
                receipt = { cost: 'unknown', nano: null, reason: 'resend_refused' };
            }
            const entry = out
                // The model asked for (offer, requested) and the one OpenVibe.AI says answered (provider/model, ran) stay apart.
                ? { task: text, offer, state: 'done', provider: out.provider, model: out.model, requested: out.requested || null, ran: out.ran || null, receipt: out.receipt || 'unreported', payload: out.payload, ms: out.ms }
                : { task: text, offer, state: 'error', ...failedReceipt(offer), error: String((failure && (failure.detail || failure.message)) || failure).slice(0, ERROR_MAX) };
            entry.key = key;
            entry.ai_run_id = (out ? out.run_id : failure && failure.run_id) || null;
            if (ceiling != null) { entry.ceiling_nano = ceiling; entry.ceiling_usd = money.usdOf(ceiling); }
            if (receipt.cost === 'known' && Number.isSafeInteger(receipt.nano) && receipt.nano >= 0) {
                entry.cost = 'known';
                entry.cost_nano = receipt.nano;
                entry.cost_usd = money.usdOf(receipt.nano);
                st.spent += receipt.nano;
                if (cap != null && ceiling != null && receipt.nano > ceiling) { entry.ends_run = 'ceiling_exceeded'; stop = stop || 'ceiling_exceeded'; }
            } else {
                entry.cost = 'unknown';
                entry.cost_usd = null;
                entry.cost_reason = receipt.reason || 'no_receipt';
                st.unknown += 1;
                if (cap != null) { entry.ends_run = 'cost_unknown'; stop = stop || 'cost_unknown'; }
            }
            st.held = 0;
            st.results[i] = entry;
            await save();
        }
        await save({ finish: true });
        return st.results.length;
    }

    async function tickEval() {
        const run = await claimEvalRun();
        if (!run) return null;
        try {
            return await generateEvalRun(run);
        } catch (err) {
            if (err instanceof LeaseLost) { log.warn('[OpenVibe.Bench]', err.message); return null; }
            log.warn('[OpenVibe.Bench] eval run failed:', (err && err.message) || err);
            // A task in flight when the run failed may have spent: its hold becomes a cost that is not known.
            await s.db.exec(
                `UPDATE bench_eval_runs SET status = 'failed', finished_at = $3::timestamptz, lease_token = NULL, lease_until = NULL,
                    unknown_tasks = unknown_tasks + (CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(results) = 'array' THEN results ELSE '[]'::jsonb END) x
                        WHERE x->>'state' = 'started') THEN 1 ELSE 0 END), held_nano = 0
                 WHERE id = $1 AND lease_token = $2`,
                [run.id, run.lease_token, s.iso()],
            ).catch(() => {});
            throw err;
        }
    }

    /**
     * Late receipts: a task whose cost was not known but whose AI run is named is read again, without starting
     * anything. Once AI has a final, well-formed cost, it is added to the run's spend exactly once (the task is
     * re-read under the run's lock and settled only while it is still unknown); a final run with no usable cost
     * stays unknown and is not asked again.
     */
    async function reconcileEvalRuns({ limit = 5 } = {}) {
        if (typeof ai.receipt !== 'function') return 0;
        const rows = await s.db.many(
            `SELECT id, results FROM bench_eval_runs r
             WHERE unknown_tasks > 0 AND status IN ('ready', 'failed') AND jsonb_typeof(results) = 'array'
               AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.results) x
                           WHERE x->>'cost' = 'unknown' AND x->>'ai_run_id' IS NOT NULL AND x->>'reconciled' IS NULL)
             ORDER BY receipt_checked_at NULLS FIRST, created_at, id LIMIT $1`,
            [limit],
        );
        let settled = 0;
        for (const row of rows) {
            // Least recently read first: a run whose receipt AI cannot give (gone, unreadable, never final) goes to
            // the back, so it never keeps a newer run's late receipt waiting.
            await s.db.exec('UPDATE bench_eval_runs SET receipt_checked_at = $2::timestamptz WHERE id = $1', [row.id, s.iso()]);
            const results = parse(row.results, []);
            if (!Array.isArray(results)) continue;
            for (let i = 0; i < results.length; i++) {
                const r = results[i];
                if (!r || r.cost !== 'unknown' || !r.ai_run_id || r.reconciled) continue;
                let read;
                try { read = await ai.receipt(r.ai_run_id); } catch (err) { continue; }
                if (!read || !read.final) continue;
                const done = await s.tx(async () => {
                    const cur = await s.db.maybe('SELECT results, unknown_tasks FROM bench_eval_runs WHERE id = $1 FOR UPDATE', [row.id]);
                    const list = cur ? parse(cur.results, []) : null;
                    const now = Array.isArray(list) ? list[i] : null;
                    if (!now || now.cost !== 'unknown' || now.ai_run_id !== r.ai_run_id || now.reconciled) return false;
                    const rec = read.receipt || {};
                    if (rec.cost === 'known' && Number.isSafeInteger(rec.nano) && rec.nano >= 0) {
                        list[i] = { ...now, cost: 'known', cost_nano: rec.nano, cost_usd: money.usdOf(rec.nano), cost_reason: null, reconciled: 'late_receipt' };
                        await s.db.exec(
                            'UPDATE bench_eval_runs SET results = $2::jsonb, spent_nano = spent_nano + $3, unknown_tasks = GREATEST(unknown_tasks - 1, 0) WHERE id = $1',
                            [row.id, JSON.stringify(list), rec.nano],
                        );
                        return true;
                    }
                    list[i] = { ...now, cost_reason: rec.reason || now.cost_reason, reconciled: 'final_unknown' };
                    await s.db.exec('UPDATE bench_eval_runs SET results = $2::jsonb WHERE id = $1', [row.id, JSON.stringify(list)]);
                    return false;
                });
                if (done) settled++;
            }
        }
        return settled;
    }

    /** One worker pass: one queued round, then one queued eval run. */
    async function tick() {
        if (running || stopped) return null;
        running = true;
        try {
            const round = await tickRound();
            const evalRun = await tickEval();
            const reconciled = await reconcileEvalRuns().catch((err) => { log.warn('[OpenVibe.Bench] eval receipts:', (err && err.message) || err); return 0; });
            return { round, evalRun, reconciled };
        } finally {
            running = false;
        }
    }

    function start() {
        if (timer || stopped || config.drill) return null;
        const run = () => tick().catch((err) => log.warn('[OpenVibe.Bench] job:', (err && err.message) || err));
        timer = setInterval(run, config.bench.intervalMs);
        if (timer.unref) timer.unref();
        run();
        return timer;
    }

    function stop() {
        stopped = true;
        if (timer) clearInterval(timer);
        timer = null;
    }

    return { tick, tickRound, tickEval, start, stop, claimRound, claimEvalRun, generateRound, generateEvalRun, reconcileEvalRuns, get running() { return running; } };
}

module.exports = { createBenchJobs };
