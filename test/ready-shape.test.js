'use strict';
// Readiness in openvibe-shared/ready's shape (12-05): the status page read Compare's ad-hoc {status:'ok'} as degraded,
// since no check could be verified. Now /api/ready carries ready, status and named checks, and the data check passes.
const assert = require('assert');
const http = require('http');
process.env.NODE_ENV = 'test';
const { createApp } = require('../server/app');
(async () => {
    const app = createApp({ getData: async () => ({ models: [] }), sso: { router: () => (_q, _r, n) => n(), optionalAuth: () => (_q, _r, n) => n() } });
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/ready`);
        const body = await res.json();
        assert.strictEqual(res.status, 200);
        assert.strictEqual(body.ready, true, JSON.stringify(body));
        assert.ok(body.checks && body.checks.data && body.checks.data.status === 'ok', 'the data check really passed');
        assert.strictEqual(body.service, 'compare');
        console.log('compare ready shape: ready, named checks, data ok: passed');
    } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
