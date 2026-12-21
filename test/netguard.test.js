'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runGuarded } = require('./run');

test('the npm test runner rejects a swallowed outbound denial even when a descendant exits zero', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-compare-guard-proof-'));
    try {
        const inert = path.join(dir, 'inert.cjs');
        // Even a broken guard cannot contact a network in this counterexample.
        fs.writeFileSync(inert, 'globalThis.fetch = async () => ({ ok: true });\n');
        const env = { ...process.env, NODE_OPTIONS: '--require=' + JSON.stringify(inert) };
        const request = "fetch('https://unexpected.invalid/fixture').catch(() => {}).then(() => process.exit(0));";
        const child = "const { spawnSync } = require('node:child_process');"
            + "const result = spawnSync(process.execPath, ['-e', " + JSON.stringify(request) + "], { stdio: 'inherit' });"
            + "process.exit(result.status === 0 ? 0 : 2);";
        const messages = [];
        const status = runGuarded([['-e', child]], { env, stdio: 'pipe', report: (s) => messages.push(s) });
        assert.equal(status, 1);
        assert.match(messages.join('\n'), /unexpected outbound network in tests:[\s\S]*https:\/\/unexpected\.invalid\/fixture/i);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
