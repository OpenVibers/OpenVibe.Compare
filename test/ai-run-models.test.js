'use strict';
// Plan 275: a published run shows the model it was asked to run and the model it says answered. The Latest runs tables
// (a benchmark's page and a kind's board) and the feed read Bench's runs as /api/v1/runs sends them. Only a verified run
// is read; a run that did not say, or that names no model id, is a dash and never the asked model; another model is
// flagged, while the runner's own match (`local` on its own server, a provider prefix) is not.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAi } = require('../server/ai-data');
const views = require('../server/ai-views');

const BMK = 'bmk_' + '7'.repeat(26);
const at = '2026-12-24T10:00:00.000Z';
const answer = (body) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(body), json: async () => body });
const run = (id, model, route, provenance = 'verified') => ({ id, benchmark_id: BMK, benchmark_version: 1, model, route, provider: 'p', provenance, score: 50, cost_usd: 0.01, ms: 1000, created_at: at });
const runs = [
    // The runner's route: every ticket answered by the model it asked for (DeepSeek's own id under its prefix).
    run('r1', 'deepseek-flash', { requested: 'deepseek-flash', ran: 'deepseek-ai/deepseek-flash', models_verified: true,
        task_models: [{ task_id: 't1', status: 'verified', actual_models: ['deepseek-ai/deepseek-flash'] }] }),
    // Another executor said another model answered, with no ticket evidence.
    run('r2', 'maker/alpha', { ran: 'maker/cheap' }),
    // One ticket fell back to another model: `ran` is null, the tickets name both.
    run('r3', 'maker/gamma', { requested: 'maker/gamma', ran: null, models_verified: false, task_models: [
        { task_id: 't1', status: 'verified', actual_models: ['maker/gamma'] }, { task_id: 't2', status: 'fallback', actual_models: ['maker/backup'] }] }),
    // `local` answered by its own server: the runner matched it, so it is no swap.
    run('r4', 'local', { requested: 'local', ran: 'qwen3-coder', models_verified: true, task_models: [{ task_id: 't1', status: 'verified', actual_models: ['qwen3-coder'] }] }),
    // Stored before routes said anything.
    run('r5', 'maker/delta', {}),
    // A submitted run's route is the uploader's word.
    run('r6', 'maker/epsilon', { ran: 'maker/other' }, 'submitted'),
    // A provider prefix is the same model.
    run('r7', 'openai/gpt-5-nano', { ran: 'gpt-5-nano' }),
    // A name that is no model id says nothing.
    run('r8', 'maker/zeta', { ran: 'unknown' }),
    // A ticket fell back to a model the runner could not name: the run still says another model answered.
    run('r9', 'maker/eta', { requested: 'maker/eta', ran: null, models_verified: false, task_models: [{ task_id: 't1', status: 'fallback', actual_models: [] }] }),
    // One ticket fell back to a named model, another did not say: a swap, though not every answering model is named.
    run('r10', 'maker/theta', { requested: 'maker/theta', ran: null, models_verified: false, task_models: [
        { task_id: 't1', status: 'fallback', actual_models: ['maker/backup'] }, { task_id: 't2', status: 'unknown', actual_models: [] }] }),
    // A "latest" alias answered by its dated snapshot is the model asked for, as on a receipt.
    run('r11', 'anthropic/claude-3-5-sonnet-latest', { ran: 'claude-3-5-sonnet-20241022' }),
    // A named snapshot answered by another snapshot is another model.
    run('r12', 'openai/gpt-4o-2024-05-13', { ran: 'gpt-4o-2024-08-06' }),
    // The runner marked a ticket of a "latest" alias as a fallback to the alias's own dated snapshot, beside a ticket that
    // did not say: the runner's word is kept, so the run names the snapshot that answered in place of the alias.
    run('r13', 'anthropic/claude-3-7-sonnet-latest', { requested: 'anthropic/claude-3-7-sonnet-latest', ran: null, models_verified: false, task_models: [
        { task_id: 't1', status: 'fallback', actual_models: ['claude-3-7-sonnet-20250219'] }, { task_id: 't2', status: 'unknown', actual_models: [] }] }),
];

function stub() {
    const fetchImpl = async (url) => {
        const p = new URL(String(url)).pathname;
        if (p === `/api/v1/benchmarks/${BMK}`) return answer({ benchmark: { id: BMK, title: 'Set', kind: 'chat.arena', visibility: 'public' }, version: { version: 1 }, definition: { tasks: [{ id: 't1' }] } });
        if (p === '/api/v1/benchmarks') return answer({ benchmarks: [{ id: BMK, title: 'Set', kind: 'chat.arena' }] });
        if (p === '/api/v1/kinds') return answer({ kinds: [{ id: 'chat.arena', name: 'Chat', room: 'chat', judge: 'people' }] });
        if (p === '/api/v1/rankings') return answer({ rankings: { entries: [] } });
        if (p === '/api/v1/runs') return answer({ count: runs.length, runs });
        if (p === '/api/v1/overview') return answer({ list: [{ id: BMK, kind: 'chat.arena', last_run: at }] });
        if (p.startsWith('/api/v1/boards/')) return answer({ board: { rows: [] } });
        return answer(null);
    };
    return createAi({ fetchImpl, log: { warn() {} } });
}

const text = (h) => h.replace(/<wbr>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const latest = (html) => { const m = html.match(/<section class="ovk-section"><h2>Latest runs[\s\S]*?<\/section>/); return m ? m[0] : ''; };
const ran = (html, model) => {
    const tr = html.split('<tr>').find((r) => r.includes(`>${model}</a>`));
    const m = tr && tr.match(/data-label="Model that ran">([\s\S]*?)<\/t[dh]>/);
    return m ? { text: text(m[1]), raw: m[1] } : null;
};

function checkTable(html) {
    const t = latest(html);
    assert.ok(t, 'the Latest runs section is on the page');
    const r1 = ran(t, 'deepseek-flash');
    assert.ok(r1, 'each run has a Model that ran cell');
    assert.equal(r1.text, 'deepseek-ai/deepseek-flash');
    assert.equal(ran(t, 'maker/alpha').text, 'maker/cheap not the model asked for');
    assert.equal(ran(t, 'maker/gamma').text, 'maker/gamma maker/backup not the model asked for');
    assert.equal(ran(t, 'local').text, 'qwen3-coder', 'local on its own server is no swap');
    assert.equal(ran(t, 'maker/delta').text, '—');
    assert.match(ran(t, 'maker/delta').raw, /did not say/);
    assert.equal(ran(t, 'maker/epsilon').text, '—', 'a submitted run is not read');
    assert.match(ran(t, 'maker/epsilon').raw, /not checked/);
    assert.equal(ran(t, 'openai/gpt-5-nano').text, 'gpt-5-nano', 'a provider prefix is the same model');
    assert.equal(ran(t, 'maker/zeta').text, '—', '"unknown" is no model');
    assert.equal(ran(t, 'maker/eta').text, 'not the model asked for', 'a fallback the run could not name is still a swap');
    assert.match(ran(t, 'maker/eta').raw, /fell back to another model the run did not name/);
    assert.equal(ran(t, 'maker/theta').text, 'not the model asked for', 'a fallback beside a ticket that did not say is a swap');
    assert.match(ran(t, 'maker/theta').raw, /fell back to maker\/backup/);
    assert.equal(ran(t, 'anthropic/claude-3-5-sonnet-latest').text, 'claude-3-5-sonnet-20241022', 'a "latest" alias may answer as its snapshot');
    assert.equal(ran(t, 'openai/gpt-4o-2024-05-13').text, 'gpt-4o-2024-08-06 not the model asked for', 'a snapshot must answer as itself');
    assert.equal(ran(t, 'anthropic/claude-3-7-sonnet-latest').text, 'not the model asked for', 'a fallback the runner marked is a swap');
    assert.match(ran(t, 'anthropic/claude-3-7-sonnet-latest').raw, /fell back to claude-3-7-sonnet-20250219; the run did not name the model of every task/,
        'the snapshot the runner named in a fallback is kept, not read as the alias');
    assert.match(t, /Model is the model each run was asked to run/);
}

test('a benchmark page shows the asked and the answering model of each published run', async () => {
    checkTable(views.benchmarkPage(await stub().benchmarkPage(BMK)));
});

test('a kind board shows them too', async () => {
    checkTable(views.boardPage(await stub().kindBoard('chat.arena', 'elo')));
});

test('the feed says when a run says another model answered', async () => {
    const xml = views.rss({ runs: { data: { runs } }, overview: { data: { list: [{ id: BMK, title: 'Set' }] } } });
    const item = (id) => (xml.match(new RegExp(`<item>(?:(?!</item>).)*<guid isPermaLink="false">${id}</guid>(?:(?!</item>).)*</item>`)) || [''])[0];
    assert.match(item('r2'), /The run says maker\/cheap answered in place of maker\/alpha\./);
    // maker/gamma answered t1 itself: the item names only the model that answered in its place, and on some tasks.
    assert.match(item('r3'), /The run says maker\/backup answered in place of maker\/gamma on some tasks\./);
    assert.match(item('r9'), /The run says another model answered in place of maker\/eta on at least one task\./);
    assert.match(item('r10'), /The run says maker\/backup answered in place of maker\/theta on some tasks\./);
    assert.match(item('r13'), /The run says claude-3-7-sonnet-20250219 answered in place of anthropic\/claude-3-7-sonnet-latest on some tasks\./);
    assert.match(item('r12'), /The run says gpt-4o-2024-08-06 answered in place of openai\/gpt-4o-2024-05-13\./);
    for (const id of ['r1', 'r4', 'r5', 'r6', 'r7', 'r8', 'r11']) assert.doesNotMatch(item(id), /The run says/, id);
});
