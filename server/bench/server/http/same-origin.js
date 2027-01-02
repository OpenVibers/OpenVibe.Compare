'use strict';

/**
 * Same-origin writes (CSRF). A write authenticated by the httpOnly session cookie must come from this site:
 * Sec-Fetch-Site: same-origin, or an Origin equal to BASE_URL's origin or to Compare's (config.compareUrl: this
 * app is also served on openvibe.compare, mounted in Compare, so a browser with no Sec-Fetch-Site header --
 * Safari before 16.4 -- sends that Origin for a vote cast there, and it is ours too). A Bearer write is not
 * cookie-authenticated and is unaffected.
 *
 * The session lives in `ov_token` since the move to openvibe-sdk/sso; the site's own `bench_at` cookie is still read
 * as the session (until the next sign-in or refresh writes ov_token), so both are a cookie-authenticated write.
 */
const { http } = require('openvibe-contracts');
const { SESSION_COOKIES } = require('../auth/sso');

function ownOrigin(config) {
    try { return new URL(config.baseUrl).origin; } catch { return null; }
}

/** Every origin this app is served on: Bench's own, and Compare's, where Compare mounts this app. */
function ownOrigins(config) {
    const out = new Set();
    for (const u of [config && config.baseUrl, config && config.compareUrl]) {
        try { if (u) out.add(new URL(u).origin); } catch { /* not a URL */ }
    }
    return out;
}

function bearer(req) {
    const h = String(req.get('authorization') || '');
    return /^Bearer\s+\S/i.test(h) ? h.replace(/^Bearer\s+/i, '').trim() : null;
}

function cookieAuthenticated(req) {
    const c = req.cookies || {};
    return SESSION_COOKIES.some((name) => Boolean(c[name]));
}

function sameOrigin(req, config) {
    const site = String(req.get('sec-fetch-site') || '').trim().toLowerCase();
    if (site === 'same-origin') return true;
    const sent = String(req.get('origin') || '');
    return Boolean(sent) && ownOrigins(config).has(sent);
}

function writeAllowed(req, config) {
    if (bearer(req)) return true;
    if (!cookieAuthenticated(req)) return true;
    return sameOrigin(req, config);
}

function requireSameOrigin(config, { detail = 'A change must come from this site itself.', code = 'bench.cross_site' } = {}) {
    return (req, res, next) => {
        if (writeAllowed(req, config)) return next();
        return http.sendProblem(res, 403, code, { detail, ctx: req.ov });
    };
}

module.exports = { ownOrigin, ownOrigins, bearer, cookieAuthenticated, sameOrigin, writeAllowed, requireSameOrigin };
