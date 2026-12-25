#!/usr/bin/env node
'use strict';

/**
 * The AL8 gate, from the command line. It reads a suite file (bench.codes-ticket-suite@1), checks it, and — only
 * when the caller passes `--run` — runs every ticket over 3 to 5 trials on deepseek-flash and the local model,
 * publishes one run per trial and reads the table back from the results API.
 *
 *   node scripts/ticket-suite.js                         # the plan: no call, no cost
 *   node scripts/ticket-suite.js --run --trials 3 \
 *     --models deepseek-flash --effort high \
 *     --publish https://bench.openvibe.services --token "$BENCH_SERVICE_TOKEN"
 *
 * There is no timer and no schedule: a suite runs when a person runs this command. Add `--gate-min-pass1`,
 * `--gate-min-passk` and/or `--gate-max-cost` (USD per solved ticket) to judge the run's table against that bar:
 * verdicts print per model and effort, land in the `--out` report as `gate`, and a failed or insufficient gate
 * exits non-zero — the required evidence before a ladder, role default or harness part changes.
 *
 * The executor is a command that takes one JSON trial on stdin and answers one JSON result line (the default is
 * scripts/ticket-executor.js). `--benchmark bmk_…` reuses a frozen suite instead of creating a new one; a new run
 * of an old benchmark is what makes pass^k comparable over time.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const tickets = require('../server/bench/tickets');
const runner = require('../server/bench/ticket-runner');

const ROOT = path.join(__dirname, '..');
const DEFAULT_SUITE = path.join(ROOT, 'fixtures', 'codes.ticket', 'openvibe-merged-2026-11.json');

function parseArgs(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg.startsWith('--')) { out._.push(arg); continue; }
        const eq = arg.indexOf('=');
        const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2);
        if (key === 'models' && Object.hasOwn(out, key)) throw new Error('--models must not repeat');
        if (eq > 2) { out[key] = arg.slice(eq + 1); continue; }
        const next = argv[i + 1];
        if (next == null || next.startsWith('--')) out[key] = true;
        else { out[key] = next; i++; }
    }
    return out;
}

const KNOWN_FLAGS = new Set(['suite', 'models', 'trials', 'effort', 'run', 'publish', 'token', 'benchmark', 'executor', 'workdir', 'log-dir', 'out', 'gate', 'gate-min-pass1', 'gate-min-passk', 'gate-max-cost']);

/**
 * Reject unknown options and a valued --run before anything is read or spent: --run=false / --run=0 parse to
 * truthy strings and once started trials nobody asked for, and a misspelled flag (--publsh) silently did
 * nothing while the run proceeded unguarded. Only a bare --run (boolean true) runs trials.
 */
function validateOptions(args) {
    if (args._ && args._.length) throw new Error(`unexpected argument ${JSON.stringify(args._[0])}: options take --flag forms`);
    for (const key of Object.keys(args)) {
        if (key !== '_' && !KNOWN_FLAGS.has(key)) throw new Error(`unknown option --${key} (known: ${[...KNOWN_FLAGS].map((f) => `--${f}`).join(', ')})`);
    }
    if (args.run !== undefined && args.run !== true) throw new Error('--run takes no value: pass --run alone to run trials; without it only the plan prints and nothing is spent');
    if (args.out != null && (typeof args.out !== 'string' || !args.out.trim())) throw new Error('--out needs a report file path');
}

function modelList(value, fallback) {
    if (value == null) return fallback;
    if (typeof value !== 'string') throw new Error('--models needs a comma-separated list of model ids');
    const models = value.split(',').map((x) => x.trim());
    if (models.some((m) => !m) || new Set(models).size !== models.length) {
        throw new Error('--models needs a non-empty list with no blank or repeated model ids');
    }
    return models;
}

/**
 * The caller's gate bar from --gate-min-pass1 / --gate-min-passk / --gate-max-cost, or null when no gate flag is
 * present. Bad numbers throw here, before a single trial is spent; evaluateGate re-validates the ranges.
 */
function gateThresholds(args) {
    const keys = [['gate-min-pass1', 'min_pass_at_1'], ['gate-min-passk', 'min_pass_at_k'], ['gate-max-cost', 'max_cost_per_solved']];
    const known = new Set(['gate', ...keys.map(([flag]) => flag)]);
    for (const key of Object.keys(args)) {
        if (key.startsWith('gate-') && !known.has(key)) throw new Error(`unknown gate flag --${key} (known: --gate-min-pass1, --gate-min-passk, --gate-max-cost)`);
    }
    if (args.gate == null && keys.every(([flag]) => args[flag] == null)) return null;
    const out = {};
    for (const [flag, key] of keys) {
        if (args[flag] == null) continue;
        const raw = args[flag];
        if (key === 'max_cost_per_solved') {
            const cap = tickets.parseCostCap(raw);
            if (!cap) throw new Error(`--${flag} needs a number: a supported non-negative USD decimal, got ${JSON.stringify(raw)}`);
            out[key] = cap.number;
            out.max_cost_per_solved_exact = cap.text;
            continue;
        }
        // A bare flag parses to true and an empty = to '': neither is a number, and Number(true)===1 / Number('')===0
        // must never silently become a bar. Only a non-blank numeric string counts.
        if (typeof raw !== 'string' || raw.trim() === '' || !Number.isFinite(Number(raw))) throw new Error(`--${flag} needs a number, got ${JSON.stringify(raw)}`);
        out[key] = Number(raw);
    }
    if (!Object.keys(out).length) throw new Error('--gate needs at least one of --gate-min-pass1, --gate-min-passk or --gate-max-cost');
    return out;
}

/**
 * One verdict line per row, plus the overall line a pipeline can grep: `gate: PASS` or `gate: FAIL`. A row with failed
 * attempts or too few measured times says `not enough data (…)`, and `gate sample: NOT ENOUGH DATA` comes before the
 * overall line; the warning does not change the exit code.
 */
function gateLines(verdict) {
    const lines = verdict.verdicts.map((v) => `gate ${v.model} · effort ${v.effort || 'default'} · k=${v.k == null ? '—' : v.k} · ${v.verdict}${v.reasons.length ? ` (${v.reasons.join('; ')})` : ''}${v.sample && !v.sample.enough ? ` · not enough data (${v.sample.warnings.join('; ')})` : ''}`);
    if (verdict.verdicts.length && verdict.enough_data === false) lines.push('gate sample: NOT ENOUGH DATA');
    lines.push(`gate: ${verdict.ok ? 'PASS' : 'FAIL'}`);
    return lines;
}

/** Which model the runs say actually answered: nothing when none said, "on n of m runs" when only some did. */
function ranText(e) {
    const list = Array.isArray(e.ran_models) ? e.ran_models.filter((m) => m && m.model) : [];
    if (!list.length) return '';
    const part = Number.isFinite(e.ran_n) && Number.isFinite(e.runs) && e.ran_n < e.runs ? ` (on ${e.ran_n} of ${e.runs} runs)` : '';
    return ` · ran ${list.map((m) => list.length > 1 ? `${m.model} ×${m.runs}` : m.model).join(', ')}${part}`;
}

/** A stable line the report quotes: pass@1, pass^k and cost per solved for each model and effort. */
function tableLines(entries) {
    return entries.map((e) => `${e.model}${ranText(e)} · effort ${e.effort || 'default'} · trials ${e.k} · pass@1 ${e.pass_at_1 == null ? '—' : e.pass_at_1.toFixed(3)} · pass^${e.k} ${e.pass_at_k == null ? '—' : e.pass_at_k.toFixed(3)} · cost per solved ${e.cost_per_solved == null ? '—' : '$' + (e.cost_per_solved > 0 && e.cost_per_solved < 0.0001 ? String(e.cost_per_solved) : e.cost_per_solved.toFixed(4))}${e.failed_attempts ? ` · failed attempts ${e.failed_attempts}` : ''}${e.insufficient_trials ? ' (fewer than 3 trials: not a gate result)' : ''}`);
}

function rankingsTable(body, benchmark, effort) {
    const rankings = body?.rankings;
    if (rankings?.benchmark !== benchmark.id || rankings.benchmark_version !== benchmark.version
        || rankings.metric !== 'tickets' || rankings.effort !== effort) {
        throw new Error('rankings did not match the requested benchmark version, metric and effort');
    }
    const entries = rankings.entries;
    const metric = (value, max = Infinity) => value === null || (Number.isFinite(value) && value >= 0 && value <= max);
    if (!Array.isArray(entries) || !entries.length || !entries.every((row) => row
        && typeof row.model === 'string' && row.model.trim()
        && (row.effort ?? 'default') === effort && (row.effort === null || typeof row.effort === 'string')
        && Number.isSafeInteger(row.k) && row.k >= 0
        && metric(row.pass_at_1, 1) && metric(row.pass_at_k, 1) && metric(row.cost_per_solved)
        && typeof row.insufficient_trials === 'boolean')) {
        throw new Error('rankings returned no valid entries');
    }
    return entries;
}

// Probe the directory and staging write without creating or truncating the named report.
function preflightReport(file) {
    if (!file) return;
    let temp;
    try {
        const existing = fs.lstatSync(file, { throwIfNoEntry: false });
        if (existing && !existing.isFile()) throw new Error('destination is not a regular file');
        if (existing) fs.accessSync(file, fs.constants.W_OK);
        temp = fs.mkdtempSync(path.join(path.dirname(file), '.ticket-report-'));
        fs.writeFileSync(path.join(temp, 'probe'), '', { mode: 0o600, flag: 'wx' });
    } catch (err) { throw new Error('--out cannot be written: ' + err.message); }
    finally { if (temp) fs.rmSync(temp, { recursive: true, force: true }); }
}

// Write the completed local session first; an interrupted later update must not destroy that report.
function writeReport(file, report) {
    if (!file) return;
    const temp = fs.mkdtempSync(path.join(path.dirname(file), '.ticket-report-'));
    const staged = path.join(temp, 'report.json');
    try {
        fs.writeFileSync(staged, JSON.stringify(report, null, 2), { mode: 0o600 });
        fs.renameSync(staged, file);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function printReport(table, verdict) {
    for (const line of tableLines(table)) process.stdout.write(line + '\n');
    if (verdict) for (const line of gateLines(verdict)) process.stdout.write(line + '\n');
}
function publishedCost(item) {
    const atoms = item[tickets.USD_ATOMS];
    return atoms == null || item.cost_usd == null ? item : { ...item, cost_usd_atoms: String(atoms) };
}
async function callJson(base, pathname, { method = 'GET', body, token } = {}) {
    const response = await fetch(new URL(pathname, base), {
        method,
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* a problem document may not be JSON */ }
    if (!response.ok) throw new Error(`${method} ${pathname} answered HTTP ${response.status}: ${(json && (json.detail || json.code)) || text.slice(0, 300)}`);
    return json;
}

/** Create and freeze a benchmark for the suite, or reuse one the caller names. */
async function ensureBenchmark(base, token, suite, reuse, log) {
    if (reuse) {
        const found = await callJson(base, `/api/v1/benchmarks/${encodeURIComponent(reuse)}`, { token });
        const benchmark = found.benchmark || found;
        const version = benchmark.latest_version || (found.version && found.version.version);
        if (!version) throw new Error(`${reuse} has no frozen version`);
        log(`reusing ${benchmark.id}@${version}`);
        return { id: benchmark.id, version };
    }
    const definition = tickets.benchmarkDefinition(suite);
    const made = await callJson(base, '/api/v1/benchmarks', {
        method: 'POST', token,
        body: { title: definition.title, description: definition.description, kind: definition.kind, tags: definition.tags, visibility: 'unlisted', definition },
    });
    const id = made.benchmark.id;
    const frozen = await callJson(base, `/api/v1/benchmarks/${encodeURIComponent(id)}/versions`, { method: 'POST', token, body: {} });
    log(`created ${id}@${frozen.version.version}`);
    return { id, version: frozen.version.version };
}

/** One trial through the executor command; its stdout's last JSON line is the result. */
function executeWith(command, input, logPath) {
    return new Promise((resolve) => {
        const child = spawn('bash', ['-lc', command], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '', err = '', stdinError = null;
        const fail = (check_output) => resolve({ passed: false, failed: true, cost_usd: null, ms: null, tokens: null, check_output });
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.stdin.on('error', (error) => { stdinError = error; });
        const timer = setTimeout(() => child.kill('SIGKILL'), 30 * 60 * 1000);
        child.on('error', (error) => { clearTimeout(timer); fail(error.message); });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            if (logPath) {
                try { fs.writeFileSync(logPath, err.slice(-20000)); }
                catch (error) { return fail(`executor log could not be written: ${error.message}`); }
            }
            if (code !== 0 || signal) return fail(`executor stopped (${signal || 'exit ' + code})`);
            if (stdinError) return fail(`executor input could not be delivered (${stdinError.code || stdinError.message})`);
            const lines = out.trim().split('\n').filter(Boolean);
            for (let i = lines.length - 1; i >= 0; i--) {
                try { return resolve(JSON.parse(lines[i])); } catch { /* earlier lines are not the result */ }
            }
            fail(`the executor printed no result: ${out.slice(-500)} ${err.slice(-500)}`);
        });
        child.stdin.end(JSON.stringify(input));
    });
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    validateOptions(args);
    const suitePath = path.resolve(String(args.suite || DEFAULT_SUITE));
    if (!fs.existsSync(suitePath)) throw new Error(`no suite file at ${suitePath}`);
    const suite = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
    const checked = tickets.validateSuite(suite);
    if (!checked.valid) throw new Error(`the suite is not valid: ${checked.detail}`);
    const models = modelList(args.models, suite.models || tickets.DEFAULT_MODELS);
    const trials = args.trials == null ? suite.trials : Number(args.trials);
    const effort = args.effort == null ? 'high' : String(args.effort);
    const gate = gateThresholds(args);   // parsed (and range-checked by evaluateGate's contract) before any spend
    if (gate) tickets.evaluateGate([], gate);
    const planned = await runner.runSuite({ suite, models, trials, effort });
    if (!planned.ok) throw new Error(`${planned.code}: ${planned.detail}`);
    const plan = planned.plan;

    process.stdout.write(`suite ${suite.suite}: ${plan.tickets.length} tickets × ${plan.models.join(', ')} × ${plan.trials} trials = ${plan.calls} calls, effort ${plan.effort}\n`);
    for (const ticket of plan.tickets) process.stdout.write(`  ${ticket.id}: ${ticket.check}\n`);

    if (!args.run) {
        process.stdout.write('not run: pass --run to spend money on these trials\n');
        return;
    }
    // The default executor's trials only score with an OpenVibe receipt: refuse a setup that cannot send one before a
    // benchmark is made or a trial is spent. A caller's own --executor answers for its own route.
    if (args.executor == null) {
        const { routeProblem } = require('./ticket-executor');
        for (const model of plan.models) {
            const refused = routeProblem(model);
            if (refused) throw new Error(refused);
        }
    }
    const reportFile = args.out ? path.resolve(args.out) : null;
    preflightReport(reportFile);
    if (args.publish && !args.token) throw new Error('--publish needs --token (or BENCH_SERVICE_TOKEN)');
    const base = args.publish ? String(args.publish).replace(/\/+$/, '') : null;
    const token = args.token && args.token !== true ? String(args.token) : process.env.BENCH_SERVICE_TOKEN;
    const log = (message) => process.stderr.write(`[ticket-suite] ${message}\n`);
    const benchmark = base ? await ensureBenchmark(base, token, suite, args.benchmark, log) : null;
    const workdir = path.resolve(String(args.workdir || path.join(os.tmpdir(), `bench-tickets-${suite.suite}`)));
    const logDir = args['log-dir'] ? path.resolve(String(args['log-dir'])) : null;
    if (logDir) fs.mkdirSync(logDir, { recursive: true });
    const executor = String(args.executor || `node ${JSON.stringify(path.join(__dirname, 'ticket-executor.js'))}`);

    const out = await runner.runSuite({
        suite, models, trials, effort, run: true,
        execute: async ({ ticket, model, trial, session }) => {
            const workspace = path.join(workdir, ticket.id);
            const logPath = logDir ? path.join(logDir, `${ticket.id}-${model.replace(/[^a-z0-9.-]/gi, '_')}-${trial}.log`) : null;
            log(`${ticket.id} · ${model} · trial ${trial}/${plan.trials}`);
            return executeWith(executor, { ticket, model, effort, trial, session, workspace, log_path: logPath }, logPath);
        },
    });
    if (!out.ok) throw new Error(`${out.code}: ${out.detail}`);

    // Judge this local session only. Historical rows may widen the display, never the gate.
    const verdict = gate ? tickets.evaluateGate(out.table, gate) : null;
    const report = {
        suite: suite.suite, session: out.session, benchmark, effort, models, trials: plan.trials,
        runs: [], table: out.table, session_table: out.table, model_evidence: out.runs.map(({ route }) => route), ...(verdict ? { gate: verdict } : {}),
    };
    try { writeReport(reportFile, report); }
    catch (err) {
        printReport(out.table, verdict);
        throw new Error('local report could not be saved; publication skipped: ' + err.message);
    }
    let publicationFailed = false;
    if (base) {
        const key = benchmark.id + '@' + benchmark.version;
        try {
            const { ulid } = require('openvibe-sdk/core');
            for (const run of out.runs) {
                const id = 'brn_' + ulid();
                // Each task carries its attempt mark, so the stored runs can count failed attempts (CMP-02).
                const body = { ...publishedCost(run), tasks: run.tasks.map((task) => ({ ...publishedCost(task), failed: task[runner.ATTEMPT_FAILED] === true })),
                    id, benchmark: key, benchmark_id: benchmark.id, benchmark_version: benchmark.version };
                const made = await callJson(base, '/api/v1/runs', { method: 'POST', token, body });
                const ack = made?.run;
                if (ack?.id !== id || report.runs.includes(id) || ack.benchmark !== key
                    || ack.benchmark_id !== benchmark.id || ack.benchmark_version !== benchmark.version
                    || ack.session !== run.session || ack.model !== run.model || ack.settings?.effort !== effort) {
                    throw new Error('publication receipt did not confirm this trial');
                }
                report.runs.push(id);
            }
            log('published ' + report.runs.length + ' runs on ' + key);
        } catch (err) {
            publicationFailed = true;
            report.publish_error = err.message;
            log('publication stopped after ' + report.runs.length + ' confirmed runs (' + err.message + '); kept the local verdict');
        }
        if (!publicationFailed) {
            try {
                const query = new URLSearchParams({ benchmark: key, metric: 'tickets', effort });
                report.table = rankingsTable(await callJson(base, '/api/v1/rankings?' + query, { token }), benchmark, effort);
            } catch (err) {
                log('rankings readback unavailable (' + err.message + '); gate and report use this session’s table');
            }
        }
        try { writeReport(reportFile, report); }
        catch (err) {
            publicationFailed = true;
            report.table = out.table;
            log('report update failed (kept the initial report and local verdict): ' + err.message);
        }
    }
    printReport(report.table, verdict);
    if (publicationFailed || (verdict && !verdict.ok)) process.exitCode = 1;
}

if (require.main === module) {
    main().catch((err) => { process.stderr.write(`[ticket-suite] ${err.message}\n`); process.exitCode = 1; });
}

module.exports = { parseArgs, validateOptions, modelList, tableLines, gateThresholds, gateLines, ensureBenchmark, executeWith };
