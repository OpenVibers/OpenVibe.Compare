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
 *   execute({ ticket, model, effort, trial, session }) → { passed, failed, cost_usd, model_evidence, ms, tokens, check_output }
 *
 * A trial with `failed: true`, or without a measured time or token count, keeps that value null (unknown), and so
 * does its run's total: an attempt that failed or was not measured never reads as an instant one.
 *
 * `scripts/ticket-executor.js` is the local implementation (an OpenVibe.Codes agent in a fresh checkout); a Codes
 * benchmark runner can implement the same shape. Because the check patch is applied by the executor after the
 * agent stops, the agent never grades its own copy of the test. A verified model_evidence names the models
 * actually observed in responses; an unverified or fallback trial keeps spend but cannot pass the requested lane.
 */
const tickets = require('./tickets');

const PROVIDERS = Object.freeze({ 'deepseek-flash': 'deepseek', local: 'local' });

/** The plan a run would follow: which models, how many trials, which tickets. No money moves. */
function plan(suite, { models, trials, effort = 'high' } = {}) {
    const list = models ?? suite.models ?? tickets.DEFAULT_MODELS;
    if (!Array.isArray(list) || !list.length || list.some((m) => typeof m !== 'string' || !m.trim())
        || new Set(list).size !== list.length) throw new Error('models must be a non-empty, unique list of model ids');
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
    let thePlan;
    try { thePlan = plan(suite, { models, trials, effort }); }
    catch (err) { return { ok: false, code: 'bench.ticket_models', detail: err.message }; }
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
            for (const ticket of suite.tickets) {
                let out;
                try {
                    out = await execute({ ticket, model, effort: thePlan.effort, trial, session: sessionId });
                } catch (err) {
                    out = { passed: false, failed: true, error: (err && err.message) || String(err), cost_usd: null, ms: null, tokens: null, check_output: '' };
                }
                out = out && typeof out === 'object' ? out : { passed: false };
                const expected = model === 'local' ? (process.env.OPENVIBE_CODES_MODEL || 'local') : model;
                const rawModels = Array.isArray(out.model_evidence?.actual_models) ? out.model_evidence.actual_models : [];
                const actual = rawModels.map(tickets.modelId);
                const actualModels = [...new Set(actual.filter(Boolean))];
                const mismatch = out.model_evidence?.status === 'fallback' || actualModels.some((m) => !tickets.modelMatches(expected, m));
                const modelStatus = mismatch ? 'fallback' : out.model_evidence?.status === 'verified' && actual.length > 0
                    && actual.every(Boolean) ? 'verified' : 'unknown';
                const passed = out.passed === true && modelStatus === 'verified';
                const evidence = { requested: model, expected, actual_models: actualModels, status: modelStatus };
                const cost = Number.isFinite(out.cost_usd) && out.cost_usd >= 0 ? out.cost_usd : null;
                // A failed trial's time and tokens, and any the executor did not measure, stay unknown (null), never
                // 0: a failed or unmeasured attempt must not read as an instant one.
                const measured = (v) => (out.failed === true || v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.max(0, Math.round(Number(v))));
                results.push({
                    task_id: ticket.id,
                    score: passed ? 100 : 0,
                    // Absent, invalid or negative cost stays unknown (null), never $0 and never negative-free:
                    // a measured zero is a non-negative number the executor reported; anything else under a
                    // cost cap must fail the gate, not look free.
                    cost_usd: cost,
                    [tickets.USD_ATOMS]: tickets.measuredUsdAtoms(cost, out.cost_usd_atoms),
                    ms: measured(out.ms),
                    tokens: measured(out.tokens),
                    artifacts: [{ kind: 'check', passed, graded_passed: out.passed === true, model_evidence: evidence, output: String(out.check_output == null ? '' : out.check_output).slice(0, 2000) }],
                    ...(out.transcript_url ? { transcript_url: String(out.transcript_url).slice(0, 500) } : {}),
                });
            }
            const costAtoms = tickets.sumUsdAtoms(results.map((r) => r[tickets.USD_ATOMS]));
            const cost = tickets.usdOf(costAtoms);
            const evidence = results.map((r) => ({ task_id: r.task_id, ...r.artifacts[0].model_evidence }));
            const actual = [...new Set(evidence.flatMap((m) => m.actual_models))];
            const modelsVerified = evidence.every((m) => m.status === 'verified');
            const total = (key) => (results.some((r) => r[key] == null) ? null : results.reduce((n, r) => n + r[key], 0));
            const ms = total('ms');
            const tokens = total('tokens');
            const score = results.length ? results.reduce((n, r) => n + r.score, 0) / results.length : 0;
            const runDoc = {
                model,
                provider: PROVIDERS[model] || 'unknown',
                route: { requested: model, ran: actual.length === 1 && evidence.every((m) => m.status !== 'unknown') ? actual[0] : null,
                    effort: thePlan.effort, models_verified: modelsVerified, task_models: evidence },
                harness: { name: 'openvibe-codes', version: '0.4.0' },
                settings: { effort: thePlan.effort },
                executor: { kind: 'codes', id: 'bench-ticket-suite' },
                session: sessionId,
                tasks: results,
                score: Math.round(score * 1000) / 1000,
                cost_usd: cost,
                [tickets.USD_ATOMS]: costAtoms,
                ms,
                tokens,
                created_at: now().toISOString(),
            };
            tasksByRun.set(`trial-${runs.length + 1}`, results.map((r) => ({ task_id: r.task_id, score: r.score, cost_usd: r.cost_usd, [tickets.USD_ATOMS]: r[tickets.USD_ATOMS], ms: r.ms, tokens: r.tokens })));
            runs.push(runDoc);
        }
    }
    // Judge the session from its original measurements, before publication or display rounding.
    const scored = require('./tickets').scoreRuns(runs.map((r, i) => ({ ...r, id: `trial-${i + 1}`, created_at: now().toISOString() })), tasksByRun, { effort: thePlan.effort });
    return { ok: true, ran: true, session: sessionId, plan: thePlan, runs, table: scored.entries };
}

module.exports = { PROVIDERS, plan, runSuite };
