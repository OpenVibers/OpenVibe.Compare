'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');

// NODE_OPTIONS reaches the Node test workers, the Bench runner and their descendants.
// Keep one independent record for both suites: a parent can ignore a child's failure.
function runGuarded(commands, { env = process.env, stdio = 'inherit', report = console.error } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-compare-test-'));
    const log = path.join(dir, 'outbound.log');
    const preload = '--require=' + JSON.stringify(require.resolve('./helpers/netguard'));
    const childEnv = { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, preload].filter(Boolean).join(' '), OV_COMPARE_TEST_NET_LOG: log };
    try {
        let status = 0;
        for (const args of commands) {
            const child = spawnSync(process.execPath, args, { cwd: root, env: childEnv, stdio });
            if (child.error) report(child.error.message);
            status = child.status ?? 1;
            if (status) break;
        }
        if (fs.existsSync(log)) {
            report('Unexpected outbound network in tests:\n' + fs.readFileSync(log, 'utf8').trimEnd());
            return 1;
        }
        return status;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

if (require.main === module) {
    const specs = fs.readdirSync(__dirname).filter((name) => name.endsWith('.test.js')).sort().map((name) => path.join(__dirname, name));
    process.exitCode = runGuarded([['--test', ...specs], ['server/bench/test/run.js']]);
}

module.exports = { runGuarded };
