'use strict';

/**
 * The local executor for one ticket trial (AL8). It is called by scripts/ticket-suite.js (or by the real-run
 * harness) with one JSON document on stdin:
 *
 *   { ticket, model, effort, trial, session, workspace, log_path? }
 *
 * It prepares a fresh checkout at the ticket's base commit, runs an OpenVibe.Codes agent on the goal, restores
 * everything under test/ (so the agent cannot grade itself), applies the pull request's test patch and runs the
 * check. It prints one JSON line on stdout:
 *
 *   { passed, failed, cost_usd, cost_usd_atoms, model_evidence, ms, tokens, turns, check_output, model,
 *     resolved_model, effort, workspace }
 *
 * `resolved_model` is the exact model OpenVibe says answered: the `x_openvibe.resolved_model` of the agent's model
 * replies, read here as they pass (the Codes harness's own events carry only the requested name). It is printed only
 * when every answered call carried a verified receipt and the same valid disclosure; a call without one, two calls that
 * disagree, or no call at all leave it null (unknown): a requested alias is never reported as what ran. When the
 * agent timed out, could not start, ended without a result or ended in an error, `failed` is true and time, tokens
 * and turns are null (unknown), never 0, so a failed attempt cannot read as a free, instant one; its cost is null
 * too unless every model call's cost was measured.
 *
 * Environment: `OPENVIBE_EXCHANGE_KEY` (an OpenVibe Exchange key) for deepseek-flash and every other model but
 * `local`. `DEEPSEEK_API_KEY` alone is not enough: the harness then goes straight to api.deepseek.com, which sends no
 * OpenVibe receipt, so every trial would score 0; routeProblem refuses that setup before anything is cloned or spent.
 * (A direct `DEEPSEEK_BASE_URL` at OpenVibe's own address, OpenVibe.AI, sends receipts and runs.)
 * `OPENVIBE_CODES_DIR` for the harness (default ~/openvibe/work/OpenVibe.Codes); `OPENVIBE_CODES_BASE_URL` (and `OPENVIBE_CODES_MODEL`, which must be the name
 * that server answers with: its reply's model field is what verifies a local trial) for the local model;
 * `OPENVIBE_REPO_CACHE` to clone from a local mirror instead of GitHub. Nothing here prints a secret: the agent's
 * events are consumed, its cost and tokens only are reported, and its log goes to log_path when one is named.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const { modelMatches, modelId, usdAtoms, sumUsdAtoms, usdOf } = require('../server/bench/tickets');

const MAX_OUTPUT = 4000;

function sh(cmd, args, cwd, { timeout = 300000, env = process.env } = {}) {
    return new Promise((resolve) => {
        const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        const add = (d) => { out = (out + d.toString()).slice(-MAX_OUTPUT); };
        child.stdout.on('data', add); child.stderr.on('data', add);
        const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
        child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out }); });
        child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, code: -1, out: err.message }); });
    });
}

function git(args, cwd) {
    try { return { ok: true, out: execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'] }) }; }
    catch (err) { return { ok: false, out: String((err.stderr || err.stdout || err.message)).slice(-800) }; }
}

/** Where a repo's local clone cache lives, when one is configured. */
function cachedRepo(url, cache) {
    if (!cache) return null;
    const name = String(url).replace(/\.git$/, '').split('/').slice(-2).join('/');
    for (const candidate of [path.join(cache, name), path.join(cache, `${name}.git`)]) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

/** The checkout at the ticket's base commit: cloned once, reset before every trial, dependencies installed once. */
async function prepare(input) {
    const workspace = input.workspace || fs.mkdtempSync(path.join(os.tmpdir(), 'bench-ticket-'));
    const ref = input.ticket.fixture.ref;
    const fresh = !fs.existsSync(path.join(workspace, '.git'));
    if (fresh) {
        fs.mkdirSync(workspace, { recursive: true });
        const cache = cachedRepo(input.ticket.fixture.repo, process.env.OPENVIBE_REPO_CACHE);
        const clone = cache
            ? await sh('git', ['clone', '--shared', '-q', cache, workspace], path.dirname(workspace))
            : await sh('git', ['clone', '--filter=blob:none', '-q', input.ticket.fixture.repo, workspace], path.dirname(workspace));
        if (!clone.ok) throw new Error(`clone failed: ${clone.out}`);
    }
    const checkout = git(['checkout', '-q', ref], workspace);
    if (!checkout.ok) {
        const fetched = git(['fetch', '-q', 'origin', ref], workspace);
        if (!fetched.ok) throw new Error(`checkout ${ref} failed: ${checkout.out}`);
        const again = git(['checkout', '-q', ref], workspace);
        if (!again.ok) throw new Error(`checkout ${ref} failed: ${again.out}`);
    }
    git(['reset', '--hard', '-q', ref], workspace);
    git(['clean', '-fdq', '-e', 'node_modules'], workspace);
    if (!fs.existsSync(path.join(workspace, 'node_modules'))) {
        const installed = await sh('npm', ['ci', '--no-audit', '--no-fund', '--prefer-offline'], workspace, { timeout: 600000 });
        if (!installed.ok) throw new Error(`npm ci failed: ${installed.out.slice(-600)}`);
    }
    return { workspace, fresh };
}

/** The prompt one agent gets: the goal, its check and the budget. The test patch is never in it. */
function promptFor(input) {
    const ticket = input.ticket;
    const budget = ticket.budget || {};
    return [
        `Work in the repository in ${input.workspace}. Its base commit is ${ticket.fixture.ref}.`,
        '',
        'The goal:',
        ticket.goal,
        '',
        `The check: ${ticket.check.kind} — ${ticket.check.value}`,
        budget.turns ? `Turn budget: ${budget.turns}.` : '',
        budget.active_minutes ? `Time budget: about ${budget.active_minutes} minutes.` : '',
        '',
        'Do not add or edit anything under test/: the graded tests are applied after you stop, and your copy of them is discarded.',
        'Do not run the full suite (npm test or node test/run.js): run at most one focused test file, or node --check on the files you changed.',
        'Make the smallest change in the code the goal names, and end with a short summary.',
    ].filter((line) => line !== '').join('\n');
}

const validUsd = (value) => Number.isFinite(value) && value >= 0;

function completionReceipt(body, headers) {
    const x = body?.x_openvibe;
    if (x?.synthetic !== false || !x.run_id || !x.receipt_id
        || typeof x.provider !== 'string' || !/^[a-z0-9][a-z0-9._:-]*$/i.test(x.provider)) return null;
    let receipt;
    try { receipt = JSON.parse(headers?.get('x-openvibe-receipt') || 'null'); }
    catch { return null; }
    return receipt?.id === x.receipt_id && receipt.run_id === x.run_id
        && typeof receipt.offer === 'string' && receipt.offer.startsWith(x.provider + '/')
        && receipt.offer.length > x.provider.length + 1 ? receipt : null;
}

// A requested model/alias is not what answered. Compare the actual wire model to the matching
// offer. A catalog artifact can be disclosed alongside its plain provider key, but a different
// exact revision, quantization or model cannot be inferred from a similar name.
const artifact = /^([^/@]+)\/([^/:@]+)(?::([^@]+))?@([^@/]+)$/;
const aliasEcho = /^(?:auto|openvibe(?:\/(?:auto|balanced|economy|fast|private))?)$/i;
function modelLabels(body, receipt) {
    if (!receipt) return null;
    const x = body.x_openvibe, prefix = x.provider + '/';
    const offered = modelId(receipt.offer.slice(prefix.length));
    const wire = modelId(body.model), disclosed = modelId(x.resolved_model);
    if (!offered || (x.deployment && x.deployment !== x.provider)) return null;
    const forms = (value) => [value, value.startsWith(prefix) ? value.slice(prefix.length) : prefix + value];
    const agrees = (value) => {
        if (forms(value).some((label) => forms(offered).includes(label))) return true;
        const parse = (id) => id.includes('@') && forms(id).map((v) => artifact.exec(v)).find(Boolean);
        const a = parse(value), b = parse(offered);
        if (a && b || !a && !b) return false; // Either conflicting pins or two different plain models.
        const [, org, model, quant] = a || b;
        const names = [model, org + '/' + model];
        if (quant) names.push(model + ':' + quant, org + '/' + model + ':' + quant);
        return forms(a ? offered : value).some((name) => names.includes(name));
    };
    const pinnedWire = wire?.includes('@') ? wire : null;
    const pinnedDisclosure = disclosed?.includes('@') ? disclosed : null;
    if ((wire && !agrees(wire)) || (disclosed && !agrees(disclosed))
        || (pinnedWire && pinnedDisclosure && !forms(pinnedWire).includes(pinnedDisclosure))) return null;
    if (!wire && !(aliasEcho.test(body.model) && disclosed)) return null;
    return [...new Set([pinnedDisclosure, pinnedWire, offered, receipt.offer, wire, disclosed].filter(Boolean))];
}

// Native AI exposes the answering offer's cost. Only complete itemization measures a fallback chain.
function completionAtoms(body, receipt) {
    const x = body?.x_openvibe;
    if (x?.synthetic !== false) return null;
    if (Array.isArray(x.attempts)) {
        if (!x.attempts.length || (body.usage?.attempts != null && body.usage.attempts !== x.attempts.length)
            || (x.fallback_used === true && x.attempts.length < 2)
            || x.attempts.some((a) => !a || a.synthetic === true || !validUsd(a.cost_usd))) return null;
        const total = sumUsdAtoms(x.attempts.map((a) => a.cost_usd));
        return total != null && (!validUsd(x.cost_usd) || usdAtoms(x.cost_usd) <= total) ? total : null;
    }
    if (!receipt || x.fallback_used !== false || !validUsd(x.cost_usd)
        || (body.usage?.attempts != null && body.usage.attempts !== 1)) return null;
    // The compact receipt rounds its cost copy. Read unrounded USD and require explicit rate cards for zero.
    if (x.cost_usd === 0 && !(validUsd(receipt.price?.in) && validUsd(receipt.price?.out))) return null;
    return usdAtoms(x.cost_usd);
}

// The local lane is the operator's own OpenAI-compatible server (llama.cpp, vLLM, Ollama): nothing routes between
// the harness and it, and it never sends an OpenVibe receipt. Its reply's own model field is the only label there
// is, so it counts there and only there. A reply that carries x_openvibe at all still needs the full receipt.
function ownServerModels(body) {
    const model = body?.x_openvibe == null ? modelId(body?.model) : null;
    return model ? [model] : null;
}

function completionCosts(fetch, { ownServer = false } = {}) {
    const calls = [];
    return {
        async fetch(request, options) {
            let slot = null;
            try {
                const method = options?.method || request?.method;
                const pathname = new URL(request?.url || request).pathname;
                if (String(method).toUpperCase() === 'POST' && /\/chat\/completions\/?$/.test(pathname)) {
                    slot = { cost: null, usable: false, models: null, run: null, resolved: null };
                    calls.push(slot);
                }
            } catch { /* not a completion request of the supported transport */ }
            const response = await fetch(request, options);
            if (slot && response.ok && !response.redirected) {
                try {
                    const body = await response.clone().json();
                    const receipt = completionReceipt(body, response.headers);
                    slot.cost = completionAtoms(body, receipt);
                    slot.run = typeof body?.x_openvibe?.run_id === 'string' ? body.x_openvibe.run_id : null;
                    slot.usable = !!body?.choices?.[0];
                    if (slot.usable) slot.models = modelLabels(body, receipt) ?? (ownServer ? ownServerModels(body) : null);
                    // What answered, as OpenVibe disclosed it: only a receipted reply whose disclosure agrees with its
                    // offer (modelLabels checked that), and never an alias.
                    if (slot.usable && receipt && slot.models) slot.resolved = modelId(body.x_openvibe.resolved_model);
                } catch { /* the caller still receives the original reply */ }
            }
            return response;
        },
        atoms(turns) {
            if (!Number.isSafeInteger(turns) || turns < 1 || calls.length < turns) return null;
            const ids = calls.map((call) => call.run).filter(Boolean);
            return new Set(ids).size === ids.length ? sumUsdAtoms(calls.map((call) => call.cost)) : null;
        },
        total(turns) { return usdOf(this.atoms(turns)); },
        /** The one model every answered call disclosed, or null when any call did not say or two calls differ. */
        resolved() {
            const usable = calls.filter((call) => call.usable);
            const labels = new Set(usable.map((call) => call.resolved));
            return usable.length && labels.size === 1 && !labels.has(null) ? [...labels][0] : null;
        },
        attribution(turns, expected, answered) {
            const usable = calls.filter((call) => call.usable);
            const actual = usable.map((call) => call.models?.find((model) => modelMatches(expected, model)) ?? call.models?.[0] ?? null);
            const actual_models = [...new Set(actual.filter(Boolean))];
            // A receipt always names its run; a local server's reply has none, so it is not a repeated one.
            const ids = usable.filter((call) => call.models && call.run != null).map((call) => call.run);
            const status = !modelId(expected) ? 'unknown'
                : actual_models.some((model) => !modelMatches(expected, model)) ? 'fallback'
                : answered && Number.isSafeInteger(turns) && turns >= 1 && usable.length >= turns
                    && actual.every(Boolean) && new Set(ids).size === ids.length ? 'verified' : 'unknown';
            return { status, actual_models };
        },
    };
}

function codesHarness() {
    const codesDir = process.env.OPENVIBE_CODES_DIR || path.join(os.homedir(), 'openvibe', 'work', 'OpenVibe.Codes');
    try { return require(path.join(codesDir, 'harness')); }
    catch (err) { throw new Error(`the OpenVibe.Codes harness is not readable at ${codesDir}: ${err.message}`); }
}

const hostOf = (value) => { try { return new URL(String(value)).hostname || null; } catch { return null; } };

/**
 * Why this model's trials cannot score, or null when they can. Every model but `local` runs on the Codes deepseek
 * agent, and only an OpenVibe receipt measures and verifies a trial. The harness decides where that agent goes, so ask
 * it (its deepseekAdapter, and its platformHost for a direct address) rather than guess from the environment: its
 * Exchange path and a direct path to OpenVibe's own address (OpenVibe.AI) send receipts, a provider's own API does
 * not. A harness that cannot say, or fails while saying, is refused too, never taken as fine.
 */
function routeProblem(model, { env = process.env } = {}) {
    if (String(model) === 'local') return null;
    let adapter, state, platform = false;
    try {
        const codes = codesHarness();
        if (typeof codes.deepseekAdapter !== 'function') return `the OpenVibe.Codes harness cannot say where ${model} goes: update OpenVibe.Codes`;
        adapter = codes.deepseekAdapter(env);
        state = typeof adapter?.available === 'function' ? adapter.available(env) : null;
        if (adapter?.keyEnv && typeof codes.platformHost === 'function') platform = codes.platformHost(adapter.baseUrl) === true;
    } catch (err) {
        const why = String((err && err.message) || err || '').trim();
        return `the OpenVibe.Codes harness cannot say where ${model} goes: ${why || 'it failed without a reason'}`;
    }
    if (adapter && !adapter.keyEnv && state?.available === true) return null;
    if (adapter?.keyEnv && platform && env[adapter.keyEnv]) return null;
    if (adapter?.keyEnv) {
        return `${model} would go straight to ${hostOf(adapter.baseUrl) || 'its provider'}, which sends no OpenVibe receipt, so every trial would score 0: `
            + 'set OPENVIBE_EXCHANGE_KEY (an OpenVibe Exchange key) and unset OPENVIBE_CODES_DEEPSEEK_DIRECT and OPENVIBE_CODES_HEADERS';
    }
    // The harness's own reason also offers DEEPSEEK_API_KEY with OPENVIBE_CODES_DEEPSEEK_DIRECT=1, which is refused
    // above: name only the setup that scores.
    return `${model} cannot run here: set OPENVIBE_EXCHANGE_KEY (an OpenVibe Exchange key); DEEPSEEK_API_KEY alone goes straight to DeepSeek, which sends no OpenVibe receipt`;
}

/** A model label, or null (unknown): only a non-blank string without control characters names a model. */
function modelLabel(value) {
    if (typeof value !== 'string') return null;
    const label = value.trim();
    return label && !/[\u0000-\u001f\u007f]/.test(label) ? label.slice(0, 300) : null;
}

/**
 * An agent that timed out, could not start, left no result or ended in an error: how long it took, its tokens and
 * its turns are unknown, and so is its spend unless every call's cost was measured (`atoms`, kept, never hidden).
 */
function failedAgent(text, { atoms = null, resolved_model = null, model_evidence = undefined } = {}) {
    const cost = atoms == null ? null : usdOf(atoms);
    return {
        failed: true, cost_usd: cost, cost_usd_atoms: cost == null ? null : String(atoms), tokens: null, turns: null, ok: false,
        text: String(text || ''), resolved_model: modelLabel(resolved_model), ...(model_evidence ? { model_evidence } : {}),
    };
}

/**
 * Run one OpenVibe.Codes agent on the ticket. Returns cost, tokens, turns, the final text and the model OpenVibe
 * disclosed on its replies. `deadlineMs` replaces the wall clock (tests only).
 */
async function runAgent(input, workspace, { fetch = globalThis.fetch, deadlineMs: deadlineOverride = null } = {}) {
    const { createHarness } = codesHarness();
    const model = String(input.model);
    const agent = model === 'local' ? 'openai-compatible' : 'deepseek';
    const modelName = model === 'local' ? (process.env.OPENVIBE_CODES_MODEL || 'local') : model;
    const budget = input.ticket.budget || {};
    const costs = completionCosts(fetch, { ownServer: model === 'local' });
    const harness = createHarness({ env: process.env, fetch: costs.fetch });
    const run = harness.run({
        prompt: promptFor(input),
        agent,
        model: modelName,
        effort: input.effort || null,
        cwd: workspace,
        permission: 'full',
        handoff: false,
        maxTurns: Math.max(1, Number(budget.turns) || 30),
        maxAttempts: 1,
        stallMs: 4 * 60 * 1000,
    });
    // A hard wall clock: the harness's quiet timer cancels a model call but a command's grandchild can hold its
    // pipe open forever, so one trial is never allowed to outlive its budget. Its spend by then is not known here,
    // so the trial reports failed with null cost and time.
    const deadlineMs = deadlineOverride || Math.max(60_000, Math.min(8 * 60_000, Number(budget.active_minutes || 8) * 60_000));
    // costs.resolved() reads the replies so far, so what ran is reported however the attempt ends: a result, no
    // result, an error or the deadline.
    const consumer = (async () => {
        let result = null;
        try {
            for await (const event of run) {
                if (event.type === 'result') result = event;
                if (input.log_path) fs.appendFileSync(input.log_path, JSON.stringify({ type: event.type, subtype: event.subtype || null, text: event.result || (event.message && event.message.content && event.message.content[0] && event.message.content[0].text) || null }) + '\n');
            }
        } catch (err) { return failedAgent(`the agent stopped: ${err.message}`, { resolved_model: costs.resolved() }); }
        if (!result) return failedAgent('the agent ended without a result', { resolved_model: costs.resolved() });
        const resolved = costs.resolved();
        // A terminal error (the harness's `is_error`, or any subtype but success) is a failed attempt, not a
        // comparable one: its time, tokens and turns are unknown; a fully measured spend stays.
        if (result.is_error || (result.subtype != null && result.subtype !== 'success')) {
            return failedAgent(String(result.result || 'the agent ended in an error'), {
                atoms: costs.atoms(result.num_turns), resolved_model: resolved, model_evidence: costs.attribution(result.num_turns, modelName, false),
            });
        }
        const usage = result.usage || {};
        const tokens = (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0);
        const amount = costs.atoms(result?.num_turns);
        const cost = usdOf(amount);
        return {
            failed: false,
            resolved_model: resolved,
            model_evidence: costs.attribution(result.num_turns, modelName, true),
            cost_usd: cost,
            cost_usd_atoms: cost == null ? null : String(amount),
            tokens,
            turns: Number(result.num_turns) || 0,
            ok: true,
            text: String(result.result || ''),
        };
    })();
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timed_out: true }), deadlineMs); timer.unref?.(); });
    const agentResult = await Promise.race([consumer, timeout]);
    clearTimeout(timer);
    if (agentResult.timed_out) {
        try { run.cancel(); } catch { /* the run is already gone */ }
        return failedAgent(`the agent did not finish within ${Math.max(1, Math.round(deadlineMs / 60000))} minutes`, { resolved_model: costs.resolved() });
    }
    return agentResult;
}

/** Restore test/, apply the pull request's test patch, run the check. The only place a trial can pass. */
async function grade(input, workspace) {
    git(['checkout', '--', 'test'], workspace);
    git(['clean', '-fdq', 'test'], workspace);
    const patchFile = path.join(workspace, '.bench-check.patch');
    fs.writeFileSync(patchFile, input.ticket.fixture.check_patch);
    const applied = await sh('git', ['apply', '--whitespace=nowarn', '.bench-check.patch'], workspace);
    fs.rmSync(patchFile, { force: true });
    if (!applied.ok) return { passed: false, check_output: `the check patch did not apply: ${applied.out}` };
    const timeout = Number(input.ticket.fixture.check_timeout_ms) || 180000;
    const check = await sh('bash', ['-lc', input.ticket.check.value], workspace, { timeout });
    return { passed: check.ok, check_output: check.out };
}

async function main(raw) {
    const input = JSON.parse(raw);
    const refused = routeProblem(input.model);
    if (refused) throw new Error(refused);
    const started = Date.now();
    const { workspace } = await prepare(input);
    let agent;
    try { agent = await runAgent(input, workspace); }
    catch (err) { agent = failedAgent(err.message); }
    // A test command (a URL check and a rubric are graded by a person, not this executor) still needs a workspace.
    const graded = input.ticket.check.kind === 'command' ? await grade(input, workspace) : { passed: false, check_output: `a ${input.ticket.check.kind} check is not graded by the local executor` };
    return report(input, agent, graded, { ms: Date.now() - started, workspace });
}

/**
 * The one line a trial prints. Only an agent that says it finished cleanly (`failed: false` and `ok: true`) is
 * comparable; any other is failed, with null time, tokens and turns: the check still ran.
 */
function report(input, agent, graded, { ms, workspace }) {
    const failed = !(agent.failed === false && agent.ok === true);
    return {
        passed: graded.passed,
        failed,
        cost_usd: agent.cost_usd,
        cost_usd_atoms: agent.cost_usd_atoms ?? null,
        model_evidence: agent.model_evidence || { status: 'unknown', actual_models: [] },
        ms: failed ? null : ms,
        tokens: failed ? null : agent.tokens,
        turns: failed ? null : agent.turns,
        agent_ok: agent.ok,
        agent_text: String(agent.text || '').slice(0, 2000),
        check_output: String(graded.check_output || '').slice(-MAX_OUTPUT),
        model: input.model,
        resolved_model: modelLabel(agent.resolved_model),
        effort: input.effort,
        workspace,
    };
}

/** The line printed when the trial could not run at all (bad input, no checkout): unknown, not free. */
function failure(err) {
    return { passed: false, failed: true, cost_usd: null, ms: null, tokens: null, resolved_model: null, check_output: String(err && err.message || err).slice(0, 2000) };
}

if (require.main === module) {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { raw += d; });
    process.stdin.on('end', () => {
        main(raw).then((out) => {
            process.stdout.write(JSON.stringify(out) + '\n');
            // A timed-out agent may leave a child holding a pipe: the result is out, so the process may stop.
            setTimeout(() => process.exit(0), 250).unref();
        }, (err) => {
            const message = String(err && err.message || err).slice(0, 2000);
            process.stdout.write(JSON.stringify(failure(err)) + '\n');
            // The suite keeps stderr as the trial's log, and the exit code is what marks a failed attempt: the timer
            // below is unref'd, so a process that ends on its own must still end non-zero.
            process.stderr.write(`[ticket-executor] ${message}\n`);
            process.exitCode = 1;
            setTimeout(() => process.exit(1), 250).unref();
        });
    });
}

module.exports = { main, prepare, promptFor, runAgent, grade, cachedRepo, completionCosts, routeProblem, failedAgent, report, failure, modelLabel };
