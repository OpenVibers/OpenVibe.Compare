'use strict';

/**
 * Whole-ticket benchmarks (AL8, plan 2026-11-10): a ticket is a goal, its check and a budget, drawn from a real
 * merged pull request. The worker gets the goal; the check runs only after it stops, so a test added by the pull
 * request measures the work instead of the worker's copy of it.
 *
 * The goal and check are AL1's `agent.goal@1` shape (Contracts 0.389.0, still in review when this landed): the
 * goal is the condition in words, the check is a command, a URL assertion or a rubric, and the budget bounds the
 * tokens, turns and active minutes a trial may spend (the local executor in scripts/ticket-executor.js enforces
 * turns and active minutes; a token cap is carried for executors that can stop on usage). This module defines the
 * suite file Bench reads and the scoring every run is judged by; the runner that spends money lives in
 * server/bench/ticket-runner.js.
 *
 * A suite is `bench.codes-ticket-suite@1`:
 *
 *   {
 *     "format": "bench.codes-ticket-suite@1",
 *     "suite": "openvibe-merged-2026-11",
 *     "title": "Twelve merged OpenVibe tickets",
 *     "kind": "codes.ticket",
 *     "models": ["deepseek-flash", "local"],
 *     "trials": 3,
 *     "tickets": [{
 *       "id": "actor-390-prompt-prefix",
 *       "goal": "The coding agent's request prefix stays byte-identical …",
 *       "check": { "kind": "command", "value": "node test/runtime-prompt-prefix.test.js" },
 *       "budget": { "tokens": 80000, "turns": 40, "active_minutes": 8 },
 *       "no_progress_limit": 4,
 *       "fixture": {
 *         "repo": "https://github.com/OpenVibers/OpenVibe.Actor",
 *         "ref": "<the merge commit's parent>",
 *         "check_patch": "<unified diff of the pull request's test files>",
 *         "check_timeout_ms": 180000
 *       },
 *       "source": { "repository": "OpenVibers/OpenVibe.Actor", "pull_request": 390,
 *                   "merge_commit": "…", "merged_at": "2026-11-10T…" }
 *     }]
 *   }
 *
 * Only `deepseek-flash` and `local` are allowed by default: the gate is meant to run often and must not spend on
 * the dear models. A suite runs only when a caller says `--run`; nothing here is scheduled.
 */

const { sameModel } = require('./matchmaker');
const { sameModelAs } = require('./receipts');

const TRIAL_MIN = 3;
const TRIAL_MAX = 5;
const FORMAT = 'bench.codes-ticket-suite@1';
const KIND = 'codes.ticket';
const DEFAULT_MODELS = Object.freeze(['deepseek-flash', 'local']);
const CHECK_KINDS = Object.freeze(['command', 'url', 'rubric']);
const REPO = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;

const isStr = (v) => typeof v === 'string';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const num = (v, d = 0) => (v == null || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
/** A measurement a run did not record is null, never 0. */
const numOrNull = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
/** The sum of measurements, or null when any part is unmeasured. */
function sumMeasured(values) {
    const list = Array.isArray(values) ? values : [];
    if (!list.length) return null;
    let total = 0;
    for (const value of list) {
        const n = numOrNull(value);
        if (n == null) return null;
        total += n;
    }
    return Number.isFinite(total) ? total : null;
}

/** R-7 linear quantile, rounded to the same millisecond as the reported samples. */
function quantile(sorted, q) {
    const at = (sorted.length - 1) * q;
    const lo = Math.floor(at);
    return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (at - lo);
}

/** Keep cold and warm counts separate; fewer than TRIAL_MIN observed times does not support a spread. */
function timeSpread(values) {
    const known = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
    const enough = known.length >= TRIAL_MIN;
    const q1 = enough ? Math.round(quantile(known, 0.25)) : null;
    const q3 = enough ? Math.round(quantile(known, 0.75)) : null;
    return { n: known.length, unmeasured: values.length - known.length, median: enough ? Math.round(quantile(known, 0.5)) : null, q1, q3, iqr: enough ? q3 - q1 : null };
}

// Fixed decimal scale representing every finite base-10 Number spelling, including subnormal spend.
const USD_ATOMS = Symbol('ticket USD atoms');
function usdAtoms(value) {
    return Number.isFinite(value) && value >= 0 ? decimalUsdAtoms(String(value)) : null;
}
function decimalUsdAtoms(value) {
    if (typeof value !== 'string' || value.length > 640 || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:e[+-]?[0-9]{1,3})?$/i.test(value)) return null;
    const [coefficient, exponent = '0'] = value.toLowerCase().split('e');
    const [whole, fraction = ''] = coefficient.split('.');
    const scale = 324 + Number(exponent) - fraction.length;
    return scale < 0 || scale > 632 ? null : BigInt(whole + fraction) * (10n ** BigInt(scale));
}
/** A CLI price keeps its decimal spelling; the Number is retained only for compatible report consumers. */
function parseCostCap(raw) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text.length > 640) return null;
    const parts = /^\+?(?:(\d+)(?:\.(\d*))?|\.(\d+))(e[+-]?\d{1,3})?$/i.exec(text);
    if (!parts) return null;
    // Support ordinary CLI spellings (.3, 1., +1, 01), without rounding the coefficient or exponent.
    const whole = (parts[1] || '0').replace(/^0+(?=\d)/, '');
    const fraction = (parts[2] ?? parts[3] ?? '').replace(/0+$/, '');
    const atoms = decimalUsdAtoms(whole + (fraction ? '.' + fraction : '') + (parts[4] || ''));
    const number = Number(text);
    return atoms != null && Number.isFinite(number) ? { text, atoms, number } : null;
}
function measuredUsdAtoms(cost, claimed) {
    const atoms = typeof claimed === 'string' && /^(?:0|[1-9][0-9]{0,632})$/.test(claimed) ? BigInt(claimed) : null;
    return cost != null && usdOf(atoms) === cost ? atoms : usdAtoms(cost);
}
function exactUsd(atoms) {
    if (atoms == null) return null;
    if (atoms === 0n) return '0';
    const digits = String(atoms).padStart(325, '0');
    const fraction = digits.slice(-324).replace(/0+$/, '');
    return digits.slice(0, -324) + (fraction ? '.' + fraction : '');
}
function sumUsdAtoms(values) {
    if (!values.length) return null;
    let sum = 0n;
    for (const value of values) {
        const atoms = typeof value === 'bigint' ? value : usdAtoms(value);
        if (atoms == null) return null;
        sum += atoms;
    }
    return sum;
}
function usdOf(atoms) {
    const value = atoms == null ? null : Number(`${atoms}e-324`);
    return Number.isFinite(value) ? value : null;
}
function sumUsd(values) { return usdOf(sumUsdAtoms(values)); }
function modelId(value) {
    const model = typeof value === 'string' ? value.trim() : '';
    return model.length <= 300 && /^[a-z0-9][a-z0-9._:+@/-]*$/i.test(model)
        && !/^(?:unknown|undefined|default|none|null|n\/a|auto|openvibe(?:\/(?:auto|balanced|economy|fast|private))?)$/i.test(model)
        ? model : null;
}
function modelMatches(expected, actual) {
    return expected === actual || (expected === 'deepseek-flash' && typeof actual === 'string'
        && /^(?:deepseek(?:-ai)?\/)?deepseek-flash(?:@[a-z0-9._:+-]+)?$/i.test(actual));
}

class Problems {
    constructor() { this.list = []; }
    add(path, message) { this.list.push({ path, message }); return this; }
    get valid() { return this.list.length === 0; }
    get detail() { return this.list.map((e) => `${e.path} ${e.message}`).join('; '); }
}

/** AL1's goal and check: the goal in words, a typed check, optional budgets and a no-progress limit. */
function validateGoal(goal, path = '') {
    const e = new Problems();
    if (!isObj(goal)) return e.add(path || '/', 'must be an object');
    if (!isStr(goal.goal) || !goal.goal.trim() || goal.goal.length > 4000) e.add(`${path}/goal`, 'must be 1-4000 characters');
    if (!isObj(goal.check)) e.add(`${path}/check`, 'must be an object');
    else {
        if (!CHECK_KINDS.includes(goal.check.kind)) e.add(`${path}/check/kind`, `must be one of ${CHECK_KINDS.join(', ')}`);
        if (!isStr(goal.check.value) || !goal.check.value.trim() || goal.check.value.length > 4000) e.add(`${path}/check/value`, 'must be 1-4000 characters');
    }
    if (goal.budget != null) {
        if (!isObj(goal.budget)) e.add(`${path}/budget`, 'must be an object');
        else {
            for (const key of ['tokens', 'turns', 'active_minutes']) {
                if (goal.budget[key] != null && (!Number.isInteger(goal.budget[key]) || goal.budget[key] < 1)) e.add(`${path}/budget/${key}`, 'must be a positive integer');
            }
            if (!Object.keys(goal.budget).some((k) => ['tokens', 'turns', 'active_minutes'].includes(k))) e.add(`${path}/budget`, 'needs tokens, turns or active_minutes');
        }
    }
    if (goal.no_progress_limit != null && (!Number.isInteger(goal.no_progress_limit) || goal.no_progress_limit < 1 || goal.no_progress_limit > 20)) {
        e.add(`${path}/no_progress_limit`, 'must be an integer 1-20');
    }
    return e;
}

/** One ticket in a suite: the AL1 goal and check, plus where the base checkout comes from and how it is graded. */
function validateTicket(ticket, path = '') {
    const e = new Problems();
    if (!isObj(ticket)) return e.add(path || '/', 'must be an object');
    if (!isStr(ticket.id) || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(ticket.id)) e.add(`${path}/id`, 'must be 2-80 lowercase letters, digits and dashes');
    const goal = validateGoal(ticket, path);
    for (const p of goal.list) e.add(p.path, p.message);
    if (!isObj(ticket.fixture)) e.add(`${path}/fixture`, 'must be an object');
    else {
        if (!isStr(ticket.fixture.repo) || !REPO.test(ticket.fixture.repo)) e.add(`${path}/fixture/repo`, 'must be an https GitHub repository URL');
        if (!isStr(ticket.fixture.ref) || !SHA.test(ticket.fixture.ref)) e.add(`${path}/fixture/ref`, 'must be a 40-character commit sha');
        if (!isStr(ticket.fixture.check_patch) || !ticket.fixture.check_patch.trim()) e.add(`${path}/fixture/check_patch`, 'must be the unified diff the check is applied from');
        if (ticket.fixture.check_timeout_ms != null && (!Number.isInteger(ticket.fixture.check_timeout_ms) || ticket.fixture.check_timeout_ms < 1000 || ticket.fixture.check_timeout_ms > 900000)) {
            e.add(`${path}/fixture/check_timeout_ms`, 'must be 1000-900000 milliseconds');
        }
        if (ticket.check && ticket.check.kind === 'command' && !ticket.fixture.check_patch.trim().startsWith('diff --git ') && !ticket.fixture.check_patch.trim().startsWith('--- ')) {
            e.add(`${path}/fixture/check_patch`, 'must be a unified diff (diff --git …)');
        }
    }
    if (!isObj(ticket.source)) e.add(`${path}/source`, 'must be an object');
    else {
        if (!isStr(ticket.source.repository) || !/^OpenVibers\/[A-Za-z0-9_.-]+$/.test(ticket.source.repository)) e.add(`${path}/source/repository`, 'must be an OpenVibers/Repo name');
        if (!Number.isInteger(ticket.source.pull_request) || ticket.source.pull_request < 1) e.add(`${path}/source/pull_request`, 'must be a positive pull request number');
        if (!isStr(ticket.source.merge_commit) || !SHA.test(ticket.source.merge_commit)) e.add(`${path}/source/merge_commit`, 'must be a 40-character commit sha');
    }
    return e;
}

/** The whole suite file, checked before a single model call is made. */
function validateSuite(doc) {
    const e = new Problems();
    if (!isObj(doc)) return e.add('/', 'must be an object');
    if (doc.format !== FORMAT) e.add('/format', `must be ${FORMAT}`);
    if (!isStr(doc.suite) || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(doc.suite)) e.add('/suite', 'must be 2-80 lowercase letters, digits and dashes');
    if (!isStr(doc.title) || !doc.title.trim() || doc.title.length > 160) e.add('/title', 'must be 1-160 characters');
    if (doc.kind != null && doc.kind !== KIND) e.add('/kind', `must be ${KIND}`);
    if (doc.models != null) {
        if (!Array.isArray(doc.models) || !doc.models.length) e.add('/models', 'must be a non-empty array');
        else if (new Set(doc.models).size !== doc.models.length) e.add('/models', 'must not repeat model ids');
        else doc.models.forEach((m, i) => {
            if (!isStr(m) || !m.trim()) e.add(`/models/${i}`, 'must be a model id');
            else if (!DEFAULT_MODELS.includes(m)) e.add(`/models/${i}`, `only ${DEFAULT_MODELS.join(' and ')} may run by default`);
        });
    }
    if (!Number.isInteger(doc.trials) || doc.trials < TRIAL_MIN || doc.trials > TRIAL_MAX) e.add('/trials', `must be an integer ${TRIAL_MIN}-${TRIAL_MAX}`);
    if (!Array.isArray(doc.tickets) || !doc.tickets.length) e.add('/tickets', 'must be a non-empty array');
    else {
        const ids = new Set();
        doc.tickets.forEach((ticket, i) => {
            const one = validateTicket(ticket, `/tickets/${i}`);
            for (const p of one.list) e.add(p.path, p.message);
            if (isObj(ticket) && isStr(ticket.id)) {
                if (ids.has(ticket.id)) e.add(`/tickets/${i}/id`, 'is used twice');
                ids.add(ticket.id);
            }
        });
    }
    return { valid: e.valid, errors: e.list };
}

/** The benchmark definition a suite freezes: one task per ticket, the check kept as the task's expected result. */
function benchmarkDefinition(suite, { owner = 'openvibe', visibility = 'unlisted' } = {}) {
    const tickets = Array.isArray(suite.tickets) ? suite.tickets : [];
    return {
        owner,
        title: String(suite.title || suite.suite || 'Ticket suite').slice(0, 160),
        description: String(suite.description || 'A whole ticket: a goal and its check, scored over repeated trials.').slice(0, 4000),
        kind: KIND,
        tags: ['tickets', 'gate', `suite:${suite.suite}`],
        visibility,
        tasks: tickets.map((t) => ({
            id: t.id,
            prompt: String(t.goal).slice(0, 8000),
            // The check patch is withheld from readers: only the executor (bench.run.publish) and the owner see it.
            holdout: true,
            files: [{
                kind: 'codes.ticket',
                repo: t.fixture.repo,
                ref: t.fixture.ref,
                goal: t.goal,
                check: t.check,
                budget: t.budget || {},
                no_progress_limit: t.no_progress_limit == null ? 5 : t.no_progress_limit,
            }],
            expected: {
                passed: true,
                check: t.check,
                check_patch: t.fixture.check_patch,
                check_timeout_ms: t.fixture.check_timeout_ms == null ? 180000 : t.fixture.check_timeout_ms,
                source: t.source,
            },
        })),
        judges: [{ type: 'test_suite', version: 'codes.ticket@1', config: { pass_score: 100, trials: suite.trials, check: 'the task check exits 0 after its test patch is applied' } }],
        scoring: { method: 'pass_rate', scale: { min: 0, max: 100 }, aggregate: 'mean' },
        limits: { ms: tickets.reduce((n, t) => n + num(t.fixture && t.fixture.check_timeout_ms, 180000), 0) },
        matrix: { models: Array.isArray(suite.models) && suite.models.length ? [...suite.models] : [...DEFAULT_MODELS], harnesses: ['openvibe-codes'] },
    };
}

/** One ticket's trials: how many ran, how many passed, and whether every one passed. */
function scoreTicket(trials) {
    const list = Array.isArray(trials) ? trials.filter((t) => t && t.score != null) : [];
    const n = list.length;
    const passes = list.filter((t) => num(t.score) > 0).length;
    const cost = usdOf(sumUsdAtoms(list.map((t) => t[USD_ATOMS] ?? decimalUsdAtoms(t.cost_usd_exact) ?? numOrNull(t.cost_usd))));
    const ms = sumMeasured(list.map((t) => t.ms));
    const tokens = sumMeasured(list.map((t) => t.tokens));
    return {
        trials: n,
        passes,
        pass_at_1: n ? passes / n : null,
        pass_at_k: n ? passes === n : false,
        cost_usd: cost,
        cost_n: list.filter((t) => numOrNull(t.cost_usd) != null).length,
        ms: ms == null ? null : Math.round(ms),
        ms_n: list.filter((t) => numOrNull(t.ms) != null).length,
        tokens: tokens == null ? null : Math.round(tokens),
        tokens_n: list.filter((t) => numOrNull(t.tokens) != null).length,
    };
}

const RAN_STATUSES = new Set(['verified', 'fallback']);
const ranName = (m) => (typeof m === 'string' ? m.trim().slice(0, 200) : '');
/** A ticket's evidence that names the model that answered it (a status that ran, and at least one model name). */
const namedModel = (m) => Boolean(m) && RAN_STATUSES.has(m.status) && Array.isArray(m.actual_models) && m.actual_models.some((x) => ranName(x));

/**
 * The models a run says answered its tickets: `route.ran` when it names one. The runner leaves `ran` null when the
 * tickets were answered by different models (one fell back), so then every ticket's evidence (`route.task_models`) is
 * read instead, each model once, when every ticket named its model. A run with a ticket that did not say, or stored
 * before either field, names none: it is never read as the requested model.
 */
function ranModelsOf(route) {
    const one = ranName(route?.ran);
    if (one) return [one];
    const list = Array.isArray(route?.task_models) ? route.task_models : [];
    if (!list.length || !list.every(namedModel)) return [];
    return [...new Set(list.flatMap((m) => m.actual_models.map(ranName)).filter(Boolean))].slice(0, 20);
}

/**
 * A run's model evidence for only some of its tickets (a monthly set that leaves the older ones out). The runner stores
 * one `task_models` entry per ticket; when every kept ticket has one, `models_verified` and `ran` are worked out again
 * over the kept entries, so a fallback on a left-out ticket does not fail the kept ones. Clearing a failure needs
 * evidence: a kept ticket is verified only when its entry says `verified` and names the model that ran, and `ran` names
 * a model only when every kept entry named one and they agree. When a kept ticket has no entry (a run stored before the
 * field, or a partial list), the run's own `models_verified` is kept (an unverified run stays unverified), but it names
 * no model: its `ran` and the left-out tickets' entries may name a model that never answered a scored ticket.
 */
function scopeRoute(route, taskIds) {
    if (!route || typeof route !== 'object' || !Array.isArray(route.task_models)) return route;
    const ids = new Set([...taskIds].map(String));
    const kept = route.task_models.filter((m) => m && ids.has(String(m.task_id)));
    const covered = new Set(kept.map((m) => String(m.task_id)));
    if (!ids.size || [...ids].some((id) => !covered.has(id))) return { ...route, ran: null, task_models: [] };
    const named = kept.every(namedModel);
    const actual = named ? [...new Set(kept.flatMap((m) => m.actual_models.map(ranName)).filter(Boolean))] : [];
    return {
        ...route,
        ran: actual.length === 1 ? actual[0] : null,
        models_verified: named && kept.every((m) => m.status === 'verified'),
        task_models: kept,
    };
}

/**
 * Whether a stored task result is a trial: it has a score, or it is a confirmed failed attempt (the runner scores it
 * 0). A task with neither a score nor the mark says nothing. scoreRuns and the rankings' before-the-cutoff read both
 * ask this, so a row the scorer would not count cannot make a later trial warm.
 */
function isTicketTrial(task) {
    return Boolean(task) && (task.score != null || task.failed === true);
}

/**
 * The key of one ticket's trials in one session for one model and effort. `startedBefore` in scoreRuns is a Set of
 * these: pairs whose session already ran the ticket before the rows given (a `since` cutoff fell inside the session),
 * so none of their trials here is that session's cold one.
 */
function sessionTicketKey(session, model, effort, taskId) {
    const s = session == null || session === '' ? null : String(session);
    return JSON.stringify([s, String(model), effort == null ? 'default' : String(effort), String(taskId)]);
}

/**
 * What a published run says about its model (plan 275): the model it was asked to run, the models it says answered,
 * and whether one of them is another model. Only a verified run is read: a submitted run's route is the uploader's own
 * word. The tickets' evidence decides a swap when the run has it (the runner compared each answer with the model it
 * expected, so `local` answered by its own server is no swap, and a model it marked as a fallback stays named, a dated
 * snapshot of an asked alias too); without it, each answering model is compared with the
 * asked one, a provider prefix aside. A run that did not say has no answering model and no swap: nothing is guessed.
 * A ticket that fell back is the run saying another model answered, even when it could not name that model or another
 * ticket said nothing: `other` with `ran` empty. `others` are the models named in place of the asked one, and `partly`
 * says the asked model may have answered the rest.
 */
function runModels(run) {
    const asked = ranName(run && run.model);
    if (!run || run.provenance !== 'verified') return { asked, ran: [], others: [], checked: false, other: false, partly: false };
    const route = run.route && typeof run.route === 'object' ? run.route : {};
    // A name that is no model id (`unknown`, `auto`, empty) says nothing about which model answered.
    const ran = ranModelsOf(route).filter((m) => modelId(m));
    const evidence = Array.isArray(route.task_models) ? route.task_models : [];
    // A model the runner marked as a fallback is its word that another model answered: only the asked name itself (a
    // provider prefix aside) is left out, so an alias's dated snapshot it named stays named.
    const notAsked = (m) => !modelMatches(asked, m) && !sameModel(asked, m);
    // Without ticket evidence, the same decision as a receipt's: an alias answered by its dated snapshot is the model asked for.
    const differs = (m) => notAsked(m) && !sameModelAs(asked, m);
    const fellBack = evidence.filter((m) => m && m.status === 'fallback');
    const other = evidence.length ? fellBack.length > 0 : ran.some(differs);
    const others = !other ? [] : evidence.length
        ? [...new Set(fellBack.flatMap((m) => (Array.isArray(m.actual_models) ? m.actual_models.map(ranName) : [])).filter((m) => modelId(m) && notAsked(m)))].slice(0, 20)
        : ran.filter(differs);
    const partly = other && (evidence.length ? fellBack.length < evidence.length : others.length < ran.length);
    return { asked, ran, others, checked: true, other, partly };
}

/**
 * The gate's table: one row per model and effort, from runs whose tasks are ticket results (100 = the check
 * passed, 0 = it did not).
 *
 *   pass@1        the share of all (ticket, trial) pairs that passed
 *   pass^k        the share of tickets whose every one of k trials passed (the customer-facing number: a 75%
 *                 per-trial agent passes three in a row about 42% of the time)
 *   cost per solved  every trial's cost, divided by the tickets solved at least once, so a flaky ticket is
 *                 charged for its failures and can be told from a model that never solves it
 *
 * `k` is the smallest number of trials any ticket got; a ticket with fewer trials than k cannot pass^k. A group
 * with fewer than three trials says so (`insufficient_trials`) instead of pretending to be a gate result.
 */
function scoreRuns(runs, tasksByRun, { effort = null, startedBefore = null } = {}) {
    const groups = new Map();
    for (const run of runs) {
        if (!run) continue;
        const runEffort = run.settings && run.settings.effort != null ? String(run.settings.effort) : null;
        if (effort != null && String(effort) !== (runEffort == null ? 'default' : runEffort)) continue;
        const key = `${String(run.model)}\u0000${runEffort == null ? 'default' : runEffort}`;
        if (!groups.has(key)) groups.set(key, { model: String(run.model), effort: runEffort, trialsByTicket: new Map(), runs: 0, modelFailures: 0, ran: new Map(), ranN: 0, costs: [], times: [], tokenCounts: [], session: run.session || null });
        const group = groups.get(key);
        group.runs++;
        if (run.route?.models_verified === false) group.modelFailures++;
        // The models the run says actually answered. A run that does not say is not counted as any model: `ran_n`
        // below tells how many runs said.
        const ran = ranModelsOf(run.route);
        if (ran.length) group.ranN++;
        for (const model of ran) group.ran.set(model, (group.ran.get(model) || 0) + 1);
        group.costs.push(run[USD_ATOMS] ?? decimalUsdAtoms(run.cost_usd_exact) ?? numOrNull(run.cost_usd));
        group.times.push(numOrNull(run.ms));
        group.tokenCounts.push(numOrNull(run.tokens));
        if (!group.last_run || String(run.created_at || '') > group.last_run) group.last_run = String(run.created_at || '');
        const at = run.created_at == null ? NaN : new Date(run.created_at).getTime();
        for (const task of tasksByRun.get(run.id) || []) {
            const failed = typeof task.failed === 'boolean' ? task.failed : null;
            // A confirmed failed attempt counts even without a score: it is a trial that did not solve the ticket
            // (the runner scores it 0) and a failed attempt. A task with neither a score nor the mark says nothing.
            if (!isTicketTrial({ score: task.score, failed })) continue;
            const id = String(task.task_id);
            if (!group.trialsByTicket.has(id)) group.trialsByTicket.set(id, []);
            group.trialsByTicket.get(id).push({
                score: task.score == null ? 0 : num(task.score), cost_usd: numOrNull(task.cost_usd), ms: numOrNull(task.ms),
                [USD_ATOMS]: task[USD_ATOMS] ?? decimalUsdAtoms(task.cost_usd_exact),
                tokens: numOrNull(task.tokens), run: run.id, session: run.session == null || run.session === '' ? null : String(run.session),
                at: Number.isFinite(at) ? at : 0, failed,
            });
        }
    }
    const entries = [];
    for (const group of groups.values()) {
        const perTicket = [...group.trialsByTicket.entries()].map(([id, trials]) => ({ task_id: id, ...scoreTicket(trials) }));
        const k = perTicket.reduce((n, t) => Math.min(n, t.trials), Infinity);
        const kk = Number.isFinite(k) ? k : 0;
        const totalPairs = perTicket.reduce((n, t) => n + t.trials, 0);
        const passedPairs = perTicket.reduce((n, t) => n + t.passes, 0);
        const fullyPassed = perTicket.filter((t) => t.trials >= kk && t.pass_at_k).length;
        const solved = perTicket.filter((t) => t.passes > 0).length;
        // A session starts cold once per ticket: the first trial of each (ticket, session) is cold, its later trials
        // warm, so stored rows from several sessions are not read as one long warm streak. Fresh/mixed API replies may
        // present trials out of order: order a copy, leaving the gate inputs intact. Runs without a session share one.
        // A session that ran the ticket before these rows (`startedBefore`) has its cold trial outside them: all warm.
        const trials = [...group.trialsByTicket.entries()].flatMap(([id, list]) => {
            const bySession = new Map();
            for (const t of list) {
                if (!bySession.has(t.session)) bySession.set(t.session, []);
                bySession.get(t.session).push(t);
            }
            return [...bySession.entries()].map(([session, s]) => {
                s.sort((a, b) => a.at - b.at);
                s.warmOnly = Boolean(startedBefore && startedBefore.has(sessionTicketKey(session, group.model, group.effort, id)));
                return s;
            });
        });
        const marked = trials.flat().filter((t) => t.failed != null);
        const costAtoms = sumUsdAtoms(group.costs);
        const cost = usdOf(costAtoms);
        const ms = sumMeasured(group.times);
        const tokens = sumMeasured(group.tokenCounts);
        const entry = {
            model: group.model,
            effort: group.effort,
            runs: group.runs,
            trials: group.runs,
            task_trials: totalPairs,
            tickets: perTicket.length,
            k: kk,
            pass_at_1: totalPairs ? passedPairs / totalPairs : null,
            pass_at_k: perTicket.length ? fullyPassed / perTicket.length : null,
            solved,
            ...(group.modelFailures ? { model_attribution_failures: group.modelFailures } : {}),
            cost_usd: cost,
            cost_usd_exact: cost == null ? null : exactUsd(costAtoms),
            cost_n: group.costs.filter((v) => v != null).length,
            cost_per_solved: solved && cost != null ? cost / solved : null,
            ms: ms == null ? null : Math.round(ms),
            ms_n: group.times.filter((v) => v != null).length,
            tokens: tokens == null ? null : Math.round(tokens),
            tokens_n: group.tokenCounts.filter((v) => v != null).length,
            ran_models: [...group.ran].map(([model, runs]) => ({ model, runs })).sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model)),
            ran_n: group.ranN,
            failed_attempts: marked.length ? marked.filter((t) => t.failed).length : null,
            failed_n: marked.length,
            latency: {
                cold: timeSpread(trials.filter((list) => !list.warmOnly).map((list) => list[0].ms)),
                warm: timeSpread(trials.flatMap((list) => list.slice(list.warmOnly ? 0 : 1).map((t) => t.ms))),
            },
            insufficient_trials: kk < TRIAL_MIN,
            per_ticket: perTicket.map((t) => ({
                task_id: t.task_id,
                trials: t.trials,
                passes: t.passes,
                pass_at_1: t.pass_at_1,
                pass_at_k: t.pass_at_k,
                cost_usd: t.cost_usd,
                cost_n: t.cost_n,
            })).sort((a, b) => a.task_id.localeCompare(b.task_id)),
            last_run: group.last_run || null,
        };
        Object.defineProperty(entry, USD_ATOMS, { value: costAtoms });
        entries.push(entry);
    }
    entries.sort((a, b) => (b.pass_at_1 == null ? -1 : b.pass_at_1) - (a.pass_at_1 == null ? -1 : a.pass_at_1)
        || (a.cost_per_solved == null ? Infinity : a.cost_per_solved) - (b.cost_per_solved == null ? Infinity : b.cost_per_solved)
        || a.model.localeCompare(b.model)
        || String(a.effort || '').localeCompare(String(b.effort || '')));
    return { metric: 'tickets', entries };
}

/**
 * The minimum-sample check beside the gate (CMP-02). A row is not enough data when any attempt failed (crashed, timed
 * out or gave no result: its cost and time are unknown, so the row's spend and speed cover only the rest), or when its
 * cold or warm time has fewer than TRIAL_MIN measured trials (no median, so no time to compare). A row without the
 * latency split says its times were not recorded. An unknown failure count is not zero: a row whose tries carry no
 * failed mark (runs stored before the mark existed, or published without it) says so, and a row where only some tries
 * are marked (`failed_n` below `task_trials`) says how many were. It warns; it never turns a verdict into a pass or a
 * fail. Compare's ticket table reads the same check.
 */
function sampleCheck(e) {
    const warnings = [];
    const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
    const failed = e ? count(e.failed_attempts) : null;
    const marked = e ? count(e.failed_n) : null, tries = e ? count(e.task_trials) : null;
    if (failed == null) warnings.push('failed attempts not recorded');
    else if (failed > 0) warnings.push(`${failed} failed attempt${failed === 1 ? '' : 's'}`);
    if (failed != null && marked != null && tries != null && marked < tries) warnings.push(`failed mark recorded on only ${marked} of ${tries} tries`);
    const latency = e && e.latency && typeof e.latency === 'object' ? e.latency : null;
    if (!latency) warnings.push('times not recorded');
    else for (const side of ['cold', 'warm']) {
        const t = latency[side] && typeof latency[side] === 'object' ? latency[side] : {};
        const n = Number.isSafeInteger(t.n) && t.n >= 0 ? t.n : 0;
        if (n < TRIAL_MIN || !Number.isFinite(t.median)) warnings.push(`${side} time measured ${n} time${n === 1 ? '' : 's'}, need at least ${TRIAL_MIN}`);
    }
    return { enough: warnings.length === 0, warnings };
}

/**
 * The quality gate over a scoreRuns table (AL8: required before a ladder, role default or harness part changes).
 * The bar is the caller's, never invented here: at least one of min_pass_at_1, min_pass_at_k (each 0-1) or
 * max_cost_per_solved (USD, >= 0) must be set, and every row must meet every set threshold. A row on fewer than
 * TRIAL_MIN trials, or with a metric a set threshold needs unmeasured, is `insufficient` — never a pass, however
 * good its numbers look — and unmeasured cost under a cost limit fails rather than reading as free. Each verdict also
 * carries `sample` (sampleCheck: enough, warnings) and the whole carries `enough_data`, so a pass on a row with failed
 * attempts or too few measured times is marked as not enough data; `ok` is unchanged by it.
 */
function evaluateGate(entries, thresholds = {}) {
    const read = (key, lo, hi) => {
        const v = thresholds[key];
        if (v == null) return null;
        if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`gate threshold ${key} must be a number ${lo}-${hi}`);
        return v;
    };
    const minPass1 = read('min_pass_at_1', 0, 1);
    const minPassK = read('min_pass_at_k', 0, 1);
    const numericCap = read('max_cost_per_solved', 0, Infinity);
    const exactInput = thresholds.max_cost_per_solved_exact;
    const exactCap = exactInput == null ? null : parseCostCap(exactInput);
    if (exactInput != null && (!exactCap || (numericCap != null && numericCap !== exactCap.number))) {
        throw new Error('gate threshold max_cost_per_solved_exact must be a supported non-negative USD decimal matching max_cost_per_solved');
    }
    const maxCost = exactCap?.number ?? numericCap;
    const maxCostAtoms = exactCap?.atoms ?? usdAtoms(maxCost);
    const capLabel = exactCap?.text ?? maxCost;
    if (minPass1 == null && minPassK == null && maxCost == null) throw new Error('gate needs at least one threshold (min_pass_at_1, min_pass_at_k or max_cost_per_solved)');
    const verdicts = (Array.isArray(entries) ? entries : []).map((e) => {
        const reasons = [];
        const insufficient = e.insufficient_trials === true || !(e.k >= TRIAL_MIN) || e.pass_at_1 == null || (minPassK != null && e.pass_at_k == null);
        if (insufficient) {
            reasons.push(`insufficient trials (k=${e.k == null ? '?' : e.k}, need at least ${TRIAL_MIN})`);
            if (e.pass_at_1 == null) reasons.push('pass@1 unmeasured');
            if (minPassK != null && e.pass_at_k == null) reasons.push('pass^k unmeasured');
        } else {
            if (minPass1 != null && e.pass_at_1 < minPass1) reasons.push(`pass@1 ${e.pass_at_1} below ${minPass1}`);
            if (minPassK != null && e.pass_at_k < minPassK) reasons.push(`pass^k ${e.pass_at_k} below ${minPassK}`);
            if (e.model_attribution_failures) reasons.push(`requested model was not verified in ${e.model_attribution_failures} trial(s)`);
            if (maxCost != null) {
                const exact = decimalUsdAtoms(e.cost_usd_exact);
                const amount = e[USD_ATOMS] ?? (exact != null && usdOf(exact) === e.cost_usd ? exact : null);
                const rate = usdAtoms(e.cost_per_solved);
                const hasTotal = amount != null && Number.isSafeInteger(e.solved) && e.solved > 0;
                if (rate == null) reasons.push(`cost per solved unmeasured (limit $${capLabel})`);
                else if (hasTotal ? amount > maxCostAtoms * BigInt(e.solved) : rate > maxCostAtoms) {
                    const measured = hasTotal && e.cost_per_solved <= maxCost ? `$${exactUsd(amount)} / ${e.solved}` : `$${e.cost_per_solved}`;
                    reasons.push(`cost per solved ${measured} above $${capLabel}`);
                }
            }
        }
        return {
            model: e.model, effort: e.effort || null, k: e.k == null ? null : e.k,
            pass_at_1: e.pass_at_1 == null ? null : e.pass_at_1,
            pass_at_k: e.pass_at_k == null ? null : e.pass_at_k,
            cost_per_solved: e.cost_per_solved == null ? null : e.cost_per_solved,
            verdict: insufficient ? 'insufficient' : reasons.length ? 'fail' : 'pass',
            reasons,
            sample: sampleCheck(e),
        };
    });
    return {
        ok: verdicts.length > 0 && verdicts.every((v) => v.verdict === 'pass'),
        enough_data: verdicts.length > 0 && verdicts.every((v) => v.sample.enough),
        thresholds: { min_pass_at_1: minPass1, min_pass_at_k: minPassK, max_cost_per_solved: maxCost,
            ...(exactCap ? { max_cost_per_solved_exact: exactCap.text } : {}) },
        verdicts,
    };
}

module.exports = {
    USD_ATOMS, usdAtoms, decimalUsdAtoms, parseCostCap, measuredUsdAtoms, exactUsd, sumUsdAtoms, usdOf, sumUsd, modelId, modelMatches,
    FORMAT, KIND, TRIAL_MIN, TRIAL_MAX, DEFAULT_MODELS, CHECK_KINDS,
    validateGoal, validateTicket, validateSuite, benchmarkDefinition, scoreTicket, scoreRuns, scopeRoute, isTicketTrial, sessionTicketKey, ranModelsOf, runModels, evaluateGate, sampleCheck, sumMeasured, timeSpread,
};
