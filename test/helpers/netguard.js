'use strict';
// The suite is loopback-only, including descendants. A denied call fails its process even
// if a client catches the error; the runner's shared log also catches ignored child exits.
const { appendFileSync } = require('node:fs');
const net = require('node:net');
const attempts = (globalThis.__outboundAttempts = globalThis.__outboundAttempts || []);
const logPath = process.env.OV_COMPARE_TEST_NET_LOG;
const isLoopback = (host) => !host || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host).toLowerCase());

function deny(target) {
    attempts.push(target);
    process.exitCode = 1;
    if (logPath) appendFileSync(logPath, JSON.stringify(target) + '\n');
    throw new Error('outbound network in tests: ' + target);
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, opts) => {
    let url;
    try { url = new URL((input && input.url) || input); } catch { /* let Fetch reject malformed input */ }
    if (url && /^https?:$/.test(url.protocol) && !isLoopback(url.hostname)) {
        // Keep query parameters and credentials out of diagnostics.
        deny(url.origin + url.pathname);
    }
    return realFetch(input, opts);
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const [first, second] = Array.isArray(args[0]) ? args[0] : args;
    const host = first && typeof first === 'object' ? first.host
        : /^\d+$/.test(String(first)) && typeof second === 'string' ? second : null;
    if (!isLoopback(host)) deny('TCP ' + host);
    return connect.apply(this, args);
};

module.exports = { attempts };
