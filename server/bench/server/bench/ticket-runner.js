'use strict';

/**
 * The AL8 gate's runner: a whole ticket over 3 to 5 trials per model and effort, then one row per model and effort.
 *
 * Two rules are code here, not advice:
 *
 *   1. It never runs by itself. Without `run: true` (the CLI's `--run`) it returns the plan and makes no call, so
 *      no timer, scheduler or page start can spend money.
 *   2. It runs only on the cheap lanes unless the caller widens them on purpose: `deepseek-flash` and the local
 *      model (`local`). Anything else is refused before the first trial.
 *
 * The executor is injected. It receives one ticket trial and answers with what the check said:
 *
 *   execute({ ticket, model, effort, trial, session }) → { passed, cost_usd, ms, tokens, check_output, resolved_model?, failed? }
 *
 * A cost, time or token count the executor did not report stays null (unknown), never 0, so a crash cannot make a
 * model look free or fast. An attempt that threw, answered nothing or says `failed: true` (the executor never got a
 * result) is a failed attempt: it counts as not solved and the table counts it apart. `resolved_model` is the model
 * the provider says actually ran; the run's `route.ran` is that model when every task agrees, else null (unknown).
 *
 * `scripts/ticket-executor.js` is the local implementation (an OpenVibe.Codes agent in a fresh checkout); a Codes
 * benchmark runner can implement the same shape. Because the check patch is applied by the executor after the
 * agent stops, the agent never grades its own copy of the test.
 */
const tickets = require('./tickets');

const PROVIDERS = Object.freeze({ 'deepseek-flash': 'deepseek', local: 'local' });

/** A measurement the executor reported, or null: missing, negative or not a number is unknown, never 0. */
function measured(value, whole = false) {
    if (value == null || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return whole ? Math.round(n) : n;
}

/** The plan a run would follow: which models, how many trials, which tickets. No money moves. */
function plan(suite, { models, trials, effort = 'high' } = {}) {
    const list = Array.isArray(models) && models.length ? models.map((m) => String(m)) : (suite.models || tickets.DEFAULT_MODELS).map((m) => String(m));
    const k = trials == null ? suite.trials : Number(trials);
    return {
        suite: suite.suite,
        models: list,
        trials: k,
        effort: effort == null ? 'high' : String(effort),
        tickets: (suite.tickets || []).map((t) => ({ id: t.id, check: t.check && t.check.value })),
        calls: list.length * (suite.tickets || []).length * k,
    };
}

/**
 * Run the suite, or say what it would do. `execute` is required only when `run` is true. Returns the trial runs
 * (ready for POST /api/v1/runs) and the gate table (the same rows the results API computes).
 */
async function runSuite({ suite, execute = null, run = false, models = null, trials = null, effort = 'high', session = null, now = () => new Date() } = {}) {
    const checked = tickets.validateSuite(suite);
    if (!checked.valid) return { ok: false, code: 'bench.ticket_suite_invalid', detail: checked.detail };
    const thePlan = plan(suite, { models, trials, effort });
    if (thePlan.models.some((m) => !tickets.DEFAULT_MODELS.includes(m))) {
        return { ok: false, code: 'bench.ticket_model_not_allowed', detail: `the gate runs only on ${tickets.DEFAULT_MODELS.join(' and ')} unless a person widens it` };
    }
    if (!Number.isInteger(thePlan.trials) || thePlan.trials < tickets.TRIAL_MIN || thePlan.trials > tickets.TRIAL_MAX) {
        return { ok: false, code: 'bench.ticket_trials', detail: `trials must be ${tickets.TRIAL_MIN}-${tickets.TRIAL_MAX}` };
    }
    if (!run) return { ok: true, ran: false, plan: thePlan };
    if (typeof execute !== 'function') return { ok: false, code: 'bench.ticket_executor_missing', detail: 'a run needs an executor' };

    const sessionId = session || `ticket-${thePlan.suite}-${now().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
    const runs = [];
    const tasksByRun = new Map();
    for (const model of thePlan.models) {
        for (let trial = 1; trial <= thePlan.trials; trial++) {
            const results = [];
            const attempts = [];
            for (const ticket of suite.tickets) {
                let out;
                let failed = false;
                try {
                    out = await execute({ ticket, model, effort: thePlan.effort, trial, session: sessionId });
                } catch (err) {
                    failed = true;
                    out = { passed: false, check_output: `the executor failed: ${(err && err.message) || String(err)}` };
                }
                if (!out || typeof out !== 'object') { failed = true; out = { passed: false }; }
                if (out.failed === true) failed = true;
                const resolved = typeof out.resolved_model === 'string' && out.resolved_model.trim() ? out.resolved_model.trim().slice(0, 120) : null;
                attempts.push({ failed, resolved });
                results.push({
                    task_id: ticket.id,
                    score: out.passed === true && !failed ? 100 : 0,
                    cost_usd: measured(out.cost_usd),
                    ms: measured(out.ms, true),
                    tokens: measured(out.tokens, true),
                    artifacts: [{ kind: 'check', passed: out.passed === true && !failed, output: String(out.check_output == null ? '' : out.check_output).slice(0, 2000) }],
                    ...(out.transcript_url ? { transcript_url: String(out.transcript_url).slice(0, 500) } : {}),
                });
            }
            const cost = tickets.sumMeasured(results.map((r) => r.cost_usd));
            const ms = tickets.sumMeasured(results.map((r) => r.ms));
            const tokens = tickets.sumMeasured(results.map((r) => r.tokens));
            const score = results.length ? results.reduce((n, r) => n + r.score, 0) / results.length : 0;
            const ran = new Set(attempts.map((a) => a.resolved));
            const runDoc = {
                model,
                provider: PROVIDERS[model] || 'unknown',
                route: { requested: model, ran: ran.size === 1 && !ran.has(null) ? [...ran][0] : null, effort: thePlan.effort },
                harness: { name: 'openvibe-codes', version: '0.4.0' },
                settings: { effort: thePlan.effort },
                executor: { kind: 'codes', id: 'bench-ticket-suite' },
                session: sessionId,
                tasks: results,
                score: Math.round(score * 1000) / 1000,
                cost_usd: cost == null ? null : Math.round(cost * 1e6) / 1e6,
                ms,
                tokens,
                created_at: now().toISOString(),
            };
            tasksByRun.set(`trial-${runs.length + 1}`, results.map((r, i) => ({ task_id: r.task_id, score: r.score, cost_usd: r.cost_usd, ms: r.ms, tokens: r.tokens, failed: attempts[i].failed })));
            runs.push(runDoc);
        }
    }
    // The table is computed from the same shape the database will store, so a published run reads back identically.
    const scored = tickets.scoreRuns(runs.map((r, i) => ({ ...r, id: `trial-${i + 1}`, created_at: now().toISOString() })), tasksByRun, { effort: thePlan.effort });
    return { ok: true, ran: true, session: sessionId, plan: thePlan, runs, table: scored.entries };
}

module.exports = { PROVIDERS, measured, plan, runSuite };
