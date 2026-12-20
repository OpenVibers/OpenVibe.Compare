'use strict';
// Loopback guard for the test suite (loaded by the test script, and directly by the boots that
// assert on it): any outbound fetch attempt is recorded in globalThis.__outboundAttempts and
// throws, so a client that swallows the failure still leaves evidence the attempt happened.
// Loopback (the app under test) passes through untouched.
const attempts = (globalThis.__outboundAttempts = globalThis.__outboundAttempts || []);
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
    const raw = String((url && url.url) || url);
    let host = '';
    try { host = new URL(raw).hostname; } catch { /* relative or opaque: not an outbound http(s) call */ }
    if (host && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        attempts.push(raw);
        throw new Error(`outbound network in tests: ${raw}`);
    }
    return realFetch(url, opts);
};

module.exports = { attempts };
