'use strict';
/** The Compare redirects (FIX Compare#252): voting exists only on Bench, so /battle* must never
 *  redirect to Compare's /ai — the daily page's vote CTA landed visitors off the ballot entirely. */
const assert = require('assert');
const { createCompareRedirects, targetFor } = require('../server/http/redirect');

assert.strictEqual(targetFor('/battle'), null, 'the blind voting page stays on Bench');
assert.strictEqual(targetFor('/battle/revealed/bbs_123'), null, 'the reveal stays on Bench');
assert.strictEqual(targetFor('/battle/card/bbs_123.svg'), null, 'the share card stays on Bench');
assert.strictEqual(targetFor('/battle/'), null);
assert.strictEqual(targetFor('/showcase'), 'https://openvibe.compare/ai/tasks', 'the showcase goes to Compare\'s forty tasks page');
assert.strictEqual(targetFor('/pick'), 'https://openvibe.compare/ai', 'consolidated pages still redirect');
assert.strictEqual(targetFor('/'), 'https://openvibe.compare/ai');

// Middleware level: /battle passes through; /showcase 301s.
const mw = createCompareRedirects({});
function invoke(path) {
    let redirected = null;
    let passed = false;
    const req = { method: 'GET', path, query: {}, get: () => 'bench.openvibe.services' };
    const res = { set() {}, redirect(code, url) { redirected = { code, url }; } };
    mw(req, res, () => { passed = true; });
    return { redirected, passed };
}
assert.deepStrictEqual(invoke('/battle'), { redirected: null, passed: true });
assert.deepStrictEqual(invoke('/battle/revealed/bbs_1'), { redirected: null, passed: true });
assert.strictEqual(invoke('/showcase').redirected.code, 301);

console.log('redirect: voting stays on Bench, consolidated pages still move');
