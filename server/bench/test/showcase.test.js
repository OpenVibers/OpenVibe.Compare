'use strict';
const renderLib = require('../server/bench/render');

const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const HOSTILE = [
    '<!doctype html><html><body><script>',
    'document.cookie;',
    'try { parent.location = "https://example.org/"; } catch (e) {}',
    'fetch("https://example.org/steal").catch(function(){});',
    'new Image().src = "https://example.org/pixel";',
    '<form action="https://example.org/post"><input name="x"></form>',
    '</script><p>hostile</p></body></html>',
].join('');

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const svc = t.network.serviceToken({ sub: 'svc:games', audience: 'openvibe.bench', cap: ['bench.entry.create'] });

    let roundId;
    let entryA;
    let entryB;

    await check('the nine showcase kinds exist with a renderer, a judge and an entry schema', async () => {
        const r = await t.get('/api/v1/kinds');
        assert.strictEqual(r.status, 200, r.text);
        const byId = new Map(r.json().kinds.map((k) => [k.id, k]));
        assert.strictEqual(r.json().kinds.length, require('../server/kinds').KINDS.length);
        const want = ['games.play', 'games.three', 'design.svg', 'design.motion', 'design.ui', 'design.dataviz', 'design.model3d', 'design.shader', 'design.interface'];
        for (const id of want) {
            const k = byId.get(id);
            assert.ok(k, 'missing kind ' + id);
            assert.ok(k.renderer === 'script' || k.renderer === 'static', id + ' renderer');
            assert.ok(k.judge, id + ' judge');
            assert.ok(k.schema && k.schema.entry && k.schema.payload, id + ' entry schema');
            assert.ok(k.limit_ms > 0, id + ' time limit');
        }
        assert.strictEqual(byId.get('games.play').limit_ms, 120000);
        assert.strictEqual(byId.get('design.ui').limit_ms, 20000);
        assert.strictEqual(byId.get('games.three').limit_ms, 60000);
        assert.strictEqual(byId.get('design.svg').renderer, 'static');
    });

    await check('the ten showcase prompts are seeded across at least five kinds', async () => {
        const r = await t.get('/api/v1/kinds');
        const kinds = new Set(r.json().kinds.map((k) => k.id));
        const rows = await t.ctx.s.db.many("SELECT kind_id, COUNT(*)::int AS n FROM bench_tasks WHERE public = true GROUP BY kind_id");
        assert.ok(rows.length >= 5, 'at least five kinds seeded');
        for (const row of rows) assert.ok(kinds.has(row.kind_id), row.kind_id);
    });

    await check('a hostile entry is served under a strict CSP with no cookies', async () => {
        const task = await t.get('/api/v1/kinds/games.play/tasks', { as: alice, json: { prompt: 'A hostile game.', public: true } });
        assert.strictEqual(task.status, 201, task.text);
        const rr = await t.get('/api/v1/tasks/' + task.json().task.id + '/rounds', { as: alice, json: {} });
        assert.strictEqual(rr.status, 201, rr.text);
        roundId = rr.json().round.id;
        const e1 = await t.get('/api/v1/rounds/' + roundId + '/entries', { bearer: svc, json: { provider: 'acme', model: 'alpha-1', payload: { html: HOSTILE } } });
        assert.strictEqual(e1.status, 201, e1.text);
        entryA = e1.json().entry.id;
        const e2 = await t.get('/api/v1/rounds/' + roundId + '/entries', { bearer: svc, json: { provider: 'beta', model: 'beta-2', payload: { html: '<p>calm</p>' } } });
        assert.strictEqual(e2.status, 201, e2.text);
        entryB = e2.json().entry.id;

        const doc = await t.get('/render/e/' + entryA);
        assert.strictEqual(doc.status, 200, doc.text);
        const csp = doc.headers.get('content-security-policy') || '';
        assert.ok(csp.includes("connect-src 'none'"), 'no network: ' + csp);
        assert.ok(csp.includes("form-action 'none'"), 'no forms: ' + csp);
        assert.ok(csp.includes("default-src 'none'"), 'default none: ' + csp);
        assert.ok(csp.includes('frame-ancestors'), 'frame ancestors: ' + csp);
        assert.ok(csp.includes("script-src 'nonce-"), 'scripts carry our nonce: ' + csp);
        assert.ok(!csp.includes('unsafe-inline') || csp.includes("style-src 'unsafe-inline'"), 'no inline script allowance');
        assert.ok(!doc.headers.get('set-cookie'), 'the render origin sets no cookie');
        assert.ok(doc.text.includes('nonce='), 'the model script carries the nonce');
    });

    await check('the wrapper sandboxes the model frame with scripts only', async () => {
        const w = await t.get('/render/w/' + entryA);
        assert.strictEqual(w.status, 200, w.text);
        assert.ok(w.text.includes('sandbox="allow-scripts"'), 'the child frame allows scripts');
        for (const forbidden of ['allow-same-origin', 'allow-forms', 'allow-popups', 'allow-top-navigation', 'allow-downloads']) {
            assert.ok(!w.text.includes(forbidden), 'the child frame must not allow ' + forbidden);
        }
        assert.ok(w.text.includes('data-limit-ms="120000"'), 'the wrapper knows the kind clock');
        assert.ok(w.text.includes('id="stop"'), 'the wrapper has a stop button');
        assert.ok(!w.headers.get('set-cookie'), 'the wrapper sets no cookie');
        // Its policy lets its own clock run and its child load (10-30: 'script-src self' blocked the clock, and the
        // header had no frame-src, so default-src 'none' refused the child frame).
        const wcsp = w.headers.get('content-security-policy') || '';
        const nonce = (/script-src 'nonce-([^']+)'/.exec(wcsp) || [])[1];
        assert.ok(nonce, 'the wrapper header names a nonce: ' + wcsp);
        assert.ok(w.text.includes('<script nonce="' + nonce + '">'), 'the clock script carries the header\'s nonce');
        assert.ok(wcsp.includes('frame-src ' + renderLib.RENDER_ORIGIN), 'the child frame may load from the render origin: ' + wcsp);
        assert.ok(w.text.includes('src="' + renderLib.RENDER_ORIGIN + '/render/e/'), 'the child loads from the render origin');
        assert.ok(!w.headers.get('x-frame-options'), 'no X-Frame-Options DENY: frame-ancestors decides');
        assert.ok(wcsp.includes('frame-ancestors https://bench.openvibe.services'), 'the showcase page may frame it');
        assert.ok(wcsp.includes('https://openvibe.design'), 'Design\'s arena may frame it (plan L51)');
        assert.ok(w.text.includes('id="again"') && w.text.includes('function again()'), 'a stopped entry can run again');
        const ecsp = (await t.get('/render/e/' + entryA)).headers.get('content-security-policy') || '';
        assert.ok(ecsp.includes('frame-ancestors ' + renderLib.RENDER_ORIGIN), 'the wrapper on the render origin may frame the model document: ' + ecsp);
        assert.ok(!/<meta[^>]*frame-ancestors/.test(w.text), 'no frame-ancestors in a meta tag (ignored there)');
    });

    await check('built-in pages and whole pages: one nonce per script, the import map for three and its addons', async () => {
        const glsl = renderLib.modelDocument({ id: 'games.shader' }, { glsl: 'void main(){gl_FragColor=vec4(1.0);}' }, { nonce: 'N1' });
        assert.ok(!glsl.includes('__NONCE__'), 'the placeholder becomes the nonce');
        assert.ok(!/nonce="[^"]*"\s+nonce=/.test(glsl), 'no tag carries two nonces');
        assert.ok(/http-equiv="Content-Security-Policy" content="[^"]*nonce-N1/.test(glsl), 'the page\'s own CSP names the same nonce');
        const own = renderLib.modelDocument({ id: 'games.three' }, { html: '<!doctype html><html><head><title>x</title></head><body><script type="module" nonce="guess">import * as THREE from "three";</script></body></html>' }, { nonce: 'N2' });
        assert.ok(own.includes('"three/addons/":"' + renderLib.VENDOR.addons + '"'), 'a whole page gets the import map');
        assert.ok(own.includes('<script nonce="N2" type="module">') && !own.includes('guess'), 'a guessed nonce is replaced by ours');
    });

    await check('an SVG keeps its namespace and fills its frame; external references stay blocked (11-01)', async () => {
        const art = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1200 700" width="1200" height="700">'
            + '<image href="https://evil.example/x.png"/><use xlink:href="http://evil.example/s.svg#a"/><rect fill="url(#g)" width="10" height="10"/></svg>';
        const out = renderLib.sanitizeSvg(art);
        assert.ok(out.startsWith('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"'), out.slice(0, 120));
        assert.ok(!out.includes('evil.example'), 'external references are still blocked');
        assert.ok(out.includes('fill="url(#g)"'), 'a local reference stays');
        assert.ok(!renderLib.sanitizeSvg('<svg xmlns="https://evil.example/ns"></svg>').includes('evil.example'), 'only the real namespaces are kept');
        const fit = renderLib.fitSvg(out);
        assert.match(fit, /^<svg width="100%" height="100%" xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*viewBox="0 0 1200 700">/);
        assert.ok(fit.includes('<rect fill="url(#g)" width="10" height="10"/>'), 'only the root gives up its size');
        assert.strictEqual(renderLib.fitSvg('<svg width="24" height="24"></svg>'), '<svg width="24" height="24"></svg>', 'no viewBox: kept as drawn');
    });

    await check('a generated answer renders from its entry type\'s field (10-30: every seeded entry was { text } and showed nothing)', async () => {
        assert.deepStrictEqual(renderLib.payloadFor('ui_page', 'Here you go:\n```html\n<p>hi</p>\n```\nEnjoy.'), { html: '<p>hi</p>' });
        assert.deepStrictEqual(renderLib.payloadFor('svg_art', '<svg viewBox="0 0 1 1"></svg>'), { svg: '<svg viewBox="0 0 1 1"></svg>' });
        assert.deepStrictEqual(renderLib.payloadFor('shader_glsl', '```glsl\nvoid main(){}\n```'), { glsl: 'void main(){}' });
        assert.deepStrictEqual(renderLib.payloadFor('model_answer', 'plain'), { text: 'plain' });
        const doc = renderLib.modelDocument({ id: 'design.ui', entry: 'ui_page' }, { text: '```html\n<!doctype html><html><head></head><body><b>seeded</b></body></html>\n```' }, { nonce: 'N3' });
        assert.ok(doc.includes('<b>seeded</b>') && !doc.includes('Nothing was generated'), 'an old { text } entry renders');
    });

    await check('the render origin vendors three 0.170.0 for opaque-origin frames', async () => {
        const v = await t.get('/vendor/three.module.js');
        assert.strictEqual(v.status, 200);
        assert.ok(/javascript/.test(v.headers.get('content-type') || ''), v.headers.get('content-type'));
        assert.strictEqual(v.headers.get('access-control-allow-origin'), '*', 'a module script from an opaque origin is a CORS request');
        assert.strictEqual(v.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.ok(v.text.includes("REVISION = '170'"), 'three r170');
        const a = await t.get('/vendor/three/addons/controls/OrbitControls.js');
        assert.strictEqual(a.status, 200, 'an addon');
        const bad = await t.get('/vendor/three/addons/../../package.json');
        assert.notStrictEqual(bad.status, 200, 'nothing outside examples/jsm');
    });

    await check('an entry is capped at 200 KB', async () => {
        const big = '<p>' + 'x'.repeat(300 * 1024) + '</p>';
        const task = await t.get('/api/v1/kinds/design.ui/tasks', { as: alice, json: { prompt: 'A huge page.', public: true } });
        const rr = await t.get('/api/v1/tasks/' + task.json().task.id + '/rounds', { as: alice, json: {} });
        const rid = rr.json().round.id;
        const eid = t.ctx.s.newId('bte');
        await t.ctx.s.db.exec(
            'INSERT INTO bench_entries (id, round_id, provider, model, route, payload, cost_usd, ms, tokens, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 0, 1, 1, now())',
            [eid, rid, 'acme', 'alpha-1', JSON.stringify({ provider: 'acme', model: 'alpha-1' }), JSON.stringify({ html: big })]);
        const doc = await t.get('/render/e/' + eid);
        assert.strictEqual(doc.status, 200, doc.text);
        assert.ok(Buffer.byteLength(doc.text, 'utf8') <= 200 * 1024 + 4096, 'the entry is capped');
        assert.ok(Buffer.byteLength(doc.text, 'utf8') < 300 * 1024, 'the entry was cut down');
    });

    await check('the gallery lists the pairs blind', async () => {
        const r = await t.get('/api/v1/showcase/pairs');
        assert.strictEqual(r.status, 200, r.text);
        const pair = r.json().pairs.find((p) => p.id === roundId);
        assert.ok(pair, 'the round is in the gallery');
        assert.strictEqual(pair.slots.length, 2);
        assert.strictEqual(pair.slots[0].slot, 'A');
        assert.strictEqual(pair.slots[1].slot, 'B');
        assert.strictEqual(pair.slots[0].model, undefined, 'no model before the vote');
        assert.strictEqual(renderLib.WRAPPER_SANDBOX, 'allow-scripts allow-same-origin', 'the wrapper keeps the render origin, so the model frame\'s frame-ancestors match');
        assert.ok(!renderLib.SANDBOX.includes('allow-same-origin'), 'the model output never keeps an origin');
        assert.ok(pair.slots[0].wrapper_url.startsWith(renderLib.RENDER_ORIGIN + '/render/w/'), 'the wrapper is on the render origin: ' + pair.slots[0].wrapper_url);
    });

    await check('a round is blind, and the vote reveals', async () => {
        const before = await t.get('/api/v1/showcase/rounds/' + roundId, { as: bob });
        assert.strictEqual(before.status, 200, before.text);
        assert.strictEqual(before.json().round.revealed, false);
        assert.strictEqual(before.json().round.slots[0].model, undefined);

        const vote = await t.get('/api/v1/showcase/rounds/' + roundId + '/vote', { as: bob, json: { outcome: 'A' } });
        assert.strictEqual(vote.status, 201, vote.text);
        assert.strictEqual(vote.json().revealed, true);

        const after = await t.get('/api/v1/showcase/rounds/' + roundId, { as: bob });
        assert.strictEqual(after.json().round.revealed, true);
        assert.ok(after.json().round.slots[0].model, 'the model is open after the vote');
    });

    await check('one vote per person, and a creator never votes on their own round', async () => {
        const again = await t.get('/api/v1/showcase/rounds/' + roundId + '/vote', { as: bob, json: { outcome: 'B' } });
        assert.strictEqual(again.status, 409, again.text);
        const owner = await t.get('/api/v1/showcase/rounds/' + roundId + '/vote', { as: alice, json: { outcome: 'A' } });
        assert.strictEqual(owner.status, 403, owner.text);
    });

    await check('the stats endpoint answers with Elo, an interval, cost and time', async () => {
        // The stats read the boards' fit (review #258 (1), (3)): twenty eligible games list a model, and a game
        // against an opted-out model leaves its opponent's record too. Seed twenty games.play votes alpha-1 v beta-2
        // and five against gamma-3, which then opts out.
        const vote = (round, left, right, i) => t.ctx.s.db.exec(
            `INSERT INTO bench_judgements (id, round_id, kind_id, judge, method, pair, outcome, subject, voter_kind)
             VALUES ($1, $2, 'games.play', 'human_pairwise', 'human_pairwise', $3::jsonb, $4, $5, 'person')`,
            [t.store.newId('bju'), round, JSON.stringify({ left, right }), i % 2 ? 'left' : 'right', 'usr_stats_' + i]);
        for (let i = 0; i < 20; i++) await vote(roundId, entryA, entryB, i);
        const task = await t.get('/api/v1/kinds/games.play/tasks', { as: alice, json: { prompt: 'A third game.', public: true } });
        const rr = await t.get('/api/v1/tasks/' + task.json().task.id + '/rounds', { as: alice, json: {} });
        const third = rr.json().round.id;
        const a = await t.get('/api/v1/rounds/' + third + '/entries', { bearer: svc, json: { provider: 'acme', model: 'alpha-1', payload: { html: '<p>a</p>' } } });
        const g = await t.get('/api/v1/rounds/' + third + '/entries', { bearer: svc, json: { provider: 'gamma', model: 'gamma-3', payload: { html: '<p>g</p>' } } });
        for (let i = 0; i < 5; i++) await vote(third, a.json().entry.id, g.json().entry.id, 100 + i);
        await t.ctx.s.db.exec("INSERT INTO bench_model_optouts (model) VALUES ('gamma-3')");
        const r = await t.get('/api/v1/showcase/stats');
        assert.strictEqual(r.status, 200, r.text);
        assert.ok(Array.isArray(r.json().kinds));
        const games = r.json().kinds.find((k) => k.kind_id === 'games.play');
        assert.ok(games, 'the games kind is in the stats');
        const row = games.rows[0];
        assert.ok(typeof row.elo === 'number', 'elo');
        assert.ok('elo_ci_lower' in row && 'elo_ci_upper' in row, 'the Elo interval');
        assert.ok('cost_per_entry_usd' in row, 'cost per entry');
        assert.ok('median_ms' in row, 'time per entry');
        assert.ok('win_rate' in row && 'provisional' in row, 'win rate and the provisional flag');
        const alpha = games.rows.find((x) => x.model === 'alpha-1');
        const beta = games.rows.find((x) => x.model === 'beta-2');
        assert.ok(alpha && beta, 'both models with twenty eligible games are listed');
        assert.strictEqual(alpha.games, beta.games, 'the games against the opted-out gamma-3 left alpha-1 as well');
        assert.ok(!games.rows.some((x) => x.model === 'gamma-3'), 'the opted-out model is not listed');
    });

    await check('Cost/Pick/Showcase::known-unknown-zero: [$0.02, unknown] and [$0, unknown] are marked partial subtotals, never complete or free (review #258 round 4)', async () => {
        // Three models on design.ui, two answers each: priced-1 [$0.02, unknown], zero-1 [$0, unknown] and the
        // control whole-1 [$0.01, $0.03]. Ten votes per pairing give each twenty games, so the Showcase lists them.
        const bench = t.ctx.bench;
        const task = await bench.createTask({ kindId: 'design.ui', prompt: 'A pricing table.', public: true, subject: 'usr_cost_seed' });
        assert.ok(task.ok, JSON.stringify(task));
        const round = async () => (await bench.createRound({ taskId: task.task.id, subject: 'usr_cost_seed', bypassQuota: true })).round.id;
        const r1 = await round();
        const r2 = await round();
        const entry = async (roundId, model, costUsd) => (await bench.addEntry({ roundId, provider: 'p', model, payload: { html: '<p>' + model + '</p>' }, costUsd, ms: 100 })).id;
        const first = { 'priced-1': await entry(r1, 'priced-1', 0.02), 'zero-1': await entry(r1, 'zero-1', 0), 'whole-1': await entry(r1, 'whole-1', 0.01) };
        await entry(r2, 'priced-1', null);
        await entry(r2, 'zero-1', null);
        await entry(r2, 'whole-1', 0.03);
        let n = 0;
        for (const [left, right] of [['priced-1', 'zero-1'], ['priced-1', 'whole-1'], ['zero-1', 'whole-1']]) {
            for (let i = 0; i < 10; i++, n++) {
                await t.ctx.s.db.exec(
                    `INSERT INTO bench_judgements (id, round_id, kind_id, judge, method, pair, outcome, subject, voter_kind)
                     VALUES ($1, $2, 'design.ui', 'human_pairwise', 'human_pairwise', $3::jsonb, $4, $5, 'person')`,
                    [t.store.newId('bju'), r1, JSON.stringify({ left: first[left], right: first[right] }), i % 2 ? 'left' : 'right', 'usr_cost_' + n]);
            }
        }
        const partial = (row, total, label) => {
            assert.ok(row, label + ' is listed');
            assert.strictEqual(row.total_cost_usd, total, label + ': the priced subtotal is kept');
            assert.strictEqual(row.total_cost_partial, true, label + ': the subtotal is marked partial');
            assert.strictEqual(row.cost_known_entries, 1, label + ': one of two answers priced');
            assert.strictEqual(row.median_cost_usd, null, label + ': no median from half the answers');
        };
        const whole = (row) => {
            assert.strictEqual(row.total_cost_usd, 0.04, 'the control total is complete');
            assert.strictEqual(row.total_cost_partial, false, 'the control is not partial');
            assert.strictEqual(row.cost_known_entries, 2);
            assert.ok(Math.abs(row.median_cost_usd - 0.02) < 1e-9, 'the control keeps its median: ' + row.median_cost_usd);
        };

        // Cost board.
        const cost = await bench.board('design.ui', { type: 'cost' });
        const costRow = (m) => cost.rows.find((x) => x.subject === m);
        partial(costRow('priced-1'), 0.02, 'cost board priced-1');
        partial(costRow('zero-1'), 0, 'cost board zero-1');
        assert.strictEqual(costRow('priced-1').cost_per_solved, null, 'a partial sum is not a cost per solved');
        assert.strictEqual(costRow('zero-1').cost_per_solved, null, '[$0, unknown] is not free per solved');
        whole(costRow('whole-1'));
        assert.strictEqual(costRow('whole-1').cost_per_solved, 0.02);

        // Pick: its value rows, and the API under a $0 cap (a partial $0 must not read as free).
        const value = await bench.valueRows('design.ui');
        for (const m of ['priced-1', 'zero-1']) {
            const row = value.find((x) => x.subject === m);
            assert.strictEqual(row.cost_per_solved, null, m + ': the pick reads no cost per solved');
            assert.strictEqual(row.total_cost_partial, true, m + ': marked partial for the pick');
            assert.strictEqual(row.median_cost_usd, null);
        }
        assert.strictEqual(value.find((x) => x.subject === 'whole-1').cost_per_solved, 0.02);
        const free = (await t.get('/api/v1/pick?kind=design.ui&max_cost=0')).json();
        assert.ok(!free.rows.some((x) => x.model === 'zero-1'), 'zero-1 is not picked as free under a $0 cap');
        const pick = (await t.get('/api/v1/pick?kind=design.ui')).json();
        assert.ok(!pick.rows.some((x) => x.model === 'priced-1' || x.model === 'zero-1'), 'no partly priced model is on the price frontier');

        // Showcase.
        const stats = (await t.get('/api/v1/showcase/stats')).json();
        const ui = stats.kinds.find((k) => k.kind_id === 'design.ui');
        assert.ok(ui, 'design.ui is in the stats');
        const statRow = (m) => ui.rows.find((x) => x.model === m);
        partial(statRow('priced-1'), 0.02, 'showcase priced-1');
        partial(statRow('zero-1'), 0, 'showcase zero-1');
        assert.strictEqual(statRow('priced-1').cost_per_entry_usd, null, 'no cost per entry from a partial sum');
        assert.strictEqual(statRow('zero-1').cost_per_entry_usd, null, '[$0, unknown] is not free per entry');
        whole(statRow('whole-1'));
        assert.strictEqual(statRow('whole-1').cost_per_entry_usd, 0.02);

        // A model's own total (the model page) is marked the same way.
        const summary = await bench.modelSummary('zero-1');
        assert.strictEqual(summary.total_cost_usd, 0);
        assert.strictEqual(summary.total_cost_partial, true, 'the model total is marked partial');
    });

    await check('a same-site signed-in page vote that omits a and b cannot cast the victim vote', async () => {
        // The forge: signed in by cookie, from another origin on the same site, naming no pair, so shownPair's
        // legacy fallback (the first two entries) is the only thing standing between it and a cast vote.
        const victim = t.network.addUser('carol');
        const creator = t.network.addUser('erin');
        const task = await t.get('/api/v1/kinds/design.ui/tasks', { as: creator, json: { prompt: 'A forged vote.', public: true } });
        assert.strictEqual(task.status, 201, task.text);
        const rr = await t.get('/api/v1/tasks/' + task.json().task.id + '/rounds', { as: creator, json: {} });
        assert.strictEqual(rr.status, 201, rr.text);
        const forgedRound = rr.json().round.id;
        const e1 = await t.get('/api/v1/rounds/' + forgedRound + '/entries', { bearer: svc, json: { provider: 'acme', model: 'alpha-1', payload: { html: '<p>a</p>' } } });
        const e2 = await t.get('/api/v1/rounds/' + forgedRound + '/entries', { bearer: svc, json: { provider: 'beta', model: 'beta-2', payload: { html: '<p>b</p>' } } });
        assert.strictEqual(e1.status, 201, e1.text);
        assert.strictEqual(e2.status, 201, e2.text);
        const votesOf = async () => Number(await t.ctx.s.db.value(
            "SELECT COUNT(*)::int AS n FROM bench_judgements WHERE round_id = $1 AND subject = $2", [forgedRound, victim.subject]));
        const forged = await t.get('/showcase/round/' + forgedRound, {
            as: victim, method: 'POST', body: 'outcome=A',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            secFetchSite: 'same-site', origin: 'https://other.openvibe.services',
        });
        assert.strictEqual(forged.status, 302, forged.text);
        assert.strictEqual(await votesOf(), 0, 'no vote was cast for the signed-in victim');
        // The victim's own same-origin vote, naming the pair, still counts.
        const own = await t.get('/showcase/round/' + forgedRound, {
            as: victim, method: 'POST',
            body: 'outcome=B&a=' + encodeURIComponent(e1.json().entry.id) + '&b=' + encodeURIComponent(e2.json().entry.id),
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            secFetchSite: 'same-origin',
        });
        assert.strictEqual(own.status, 302, own.text);
        assert.strictEqual(await votesOf(), 1, 'the same-origin vote counts');
    });

    await check('a page vote that fails for a reason other than the daily limit comes back with a plain message that the vote was not counted', async () => {
        const creator = t.network.addUser('frank');
        const task = await t.get('/api/v1/kinds/design.ui/tasks', { as: creator, json: { prompt: 'A vote that cannot count.', public: true } });
        assert.strictEqual(task.status, 201, task.text);
        const rr = await t.get('/api/v1/tasks/' + task.json().task.id + '/rounds', { as: creator, json: {} });
        assert.strictEqual(rr.status, 201, rr.text);
        const failedRound = rr.json().round.id;
        const e1 = await t.get('/api/v1/rounds/' + failedRound + '/entries', { bearer: svc, json: { provider: 'acme', model: 'alpha-1', payload: { html: '<p>a</p>' } } });
        const e2 = await t.get('/api/v1/rounds/' + failedRound + '/entries', { bearer: svc, json: { provider: 'beta', model: 'beta-2', payload: { html: '<p>b</p>' } } });
        assert.strictEqual(e1.status, 201, e1.text);
        assert.strictEqual(e2.status, 201, e2.text);
        const form = 'outcome=A&a=' + encodeURIComponent(e1.json().entry.id) + '&b=' + encodeURIComponent(e2.json().entry.id);
        const postVote = (as) => t.get('/showcase/round/' + failedRound, {
            as, method: 'POST', body: form,
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            secFetchSite: 'same-origin',
        });
        const votesOf = async (subject) => Number(await t.ctx.s.db.value(
            'SELECT COUNT(*)::int AS n FROM bench_judgements WHERE round_id = $1 AND subject = $2', [failedRound, subject]));

        // The round's creator may not vote on it. The refusal must come back named, not as a silent bounce.
        const refused = await postVote(creator);
        assert.strictEqual(refused.status, 302, refused.text);
        const location = refused.headers.get('location') || '';
        assert.ok(location.includes('voted=creator'), 'the refusal is named in the redirect: ' + location);
        assert.strictEqual(await votesOf(creator.subject), 0, 'the refused vote was not counted');
        const back = await t.get(location, { as: creator });
        assert.strictEqual(back.status, 200, back.text);
        assert.ok(back.text.includes('data-vote-note="1"'), 'the failure is shown as the page note');
        assert.ok(back.text.includes('You cannot vote on your own round, so this vote was not counted.'), 'the page says the vote was not counted');

        // Any other failure (here the vote store itself throws) gets the same plain answer.
        const voter = t.network.addUser('gina');
        const cast = t.ctx.bench.castJudgement;
        t.ctx.bench.castJudgement = async () => { throw new Error('the vote store is down'); };
        try {
            const down = await postVote(voter);
            assert.strictEqual(down.status, 302, down.text);
            const downLocation = down.headers.get('location') || '';
            assert.ok(downLocation.includes('voted=failed'), 'the failure is named in the redirect: ' + downLocation);
            const downBack = await t.get(downLocation, { as: voter });
            assert.strictEqual(downBack.status, 200, downBack.text);
            assert.ok(downBack.text.includes('Your vote was not counted. Please try again in a moment.'), 'the page says the vote was not counted');
        } finally {
            t.ctx.bench.castJudgement = cast;
        }
        assert.strictEqual(await votesOf(voter.subject), 0, 'the failed vote was not counted');

        // A second vote on the same pair is refused too, and says why. Her first vote still counts, exactly once.
        const counted = await postVote(voter);
        assert.strictEqual(counted.status, 302, counted.text);
        assert.strictEqual(await votesOf(voter.subject), 1, 'the first vote counts');
        const again = await postVote(voter);
        assert.strictEqual(again.status, 302, again.text);
        const againLocation = again.headers.get('location') || '';
        assert.ok(againLocation.includes('voted=already'), 'the refusal is named in the redirect: ' + againLocation);
        assert.strictEqual(await votesOf(voter.subject), 1, 'the second vote was not counted');
        const againBack = await t.get(againLocation, { as: voter });
        assert.strictEqual(againBack.status, 200, againBack.text);
        assert.ok(againBack.text.includes('You have already voted on this pair, so this vote was not counted.'), 'the page says the vote was not counted');

        // Without the redirect's token a plain load shows no failure message.
        const plain = await t.get('/showcase/round/' + failedRound, { as: voter });
        assert.strictEqual(plain.status, 200, plain.text);
        assert.ok(!plain.text.includes('vote was not counted'), 'no failure message on a plain load');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
