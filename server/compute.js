'use strict';
/** Compute prices on OpenVibe.Compare: read once from OpenVibe.Exchange, normalized, never copied.
 *  Exchange publishes reviewed provider tariffs at GET /api/compute/prices; Compare adds only derived
 *  arithmetic (per month at 24/7 and per GPU GB-hour) and the page's filters, sorts and picks. */
const SOURCE = 'https://openvibe.exchange/api/compute/prices';
const PAGE = 'https://openvibe.exchange/compute';
const MONTH_HOURS = 730;
const DAY = 86400000;
const KINDS = ['gpu', 'cpu'];
const SORTS = ['hourly', 'gpu-hour', 'month'];

const text = (v) => (typeof v === 'string' ? v : '');
const positive = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
// null and '' are no value, not 0 (Number(null) is 0): Exchange's core rows send `cpu: null`.
// A string count must use plain decimal notation; Number() also accepts exponents, hex and arrays.
const nonNegative = (v) => { if (typeof v !== 'number' && (typeof v !== 'string' || !/^\d+(\.\d+)?$/.test(v))) return null; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
// A count of cores: a positive whole number, else null (null, '', true and 1.5 are not a count). A string counts only as
// plain digits: Number('0x1') is 1 and Number('2e2') is 200, and neither is a count anyone published.
const whole = (v) => { if (typeof v !== 'number' && typeof v !== 'string') return null; if (typeof v === 'string' && !/^\d+$/.test(v)) return null; const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
/** A computer sold by the core, not by the vCPU: the provider's core is 1 or 2 vCPUs and it does not say which,
 *  so its price is never ranked beside a vCPU price as the same thing. */
const CORE_NOTE = 'A core is 1 or 2 vCPUs; the provider does not say which.';
const NOT_CHEAPEST = 'Not ranked as the cheapest computer: it is priced by the core, and a core is not the same as a vCPU.';
// Only a computer with a stated vCPU count is ranked: one whose size cannot be read (no cpu, no readable cores) is not
// a vCPU row either, and an unread size is not a small one.
const NO_VCPU = 'Not ranked as the cheapest computer: the provider does not state how many vCPUs it has.';
const iso = (v) => {
    if (v == null || v === '') return null;
    const t = typeof v === 'number' ? v : Date.parse(String(v));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const label = (kind) => (kind === 'gpu' ? 'GPU' : 'computer');

function offer(p, now) {
    if (!p || typeof p.id !== 'string' || !p.id) return null;
    const hourly = positive(p.hourly);
    const kind = KINDS.includes(p.kind) ? p.kind : null;
    const checked_at = iso(p.checked_at);
    const source = text(p.source);
    if (!hourly || !kind || !checked_at || !/^https:\/\//.test(source)) return null;
    const gpu_mb = kind === 'gpu' ? positive(p.gpu_mb) : null;
    const expires_at = iso(p.expires_at);
    const per_second = positive(p.per_second) || hourly / 3600;
    const cpu = nonNegative(p.cpu), cores = whole(p.cores);
    const byCore = kind === 'cpu' && !cpu && cores != null;
    const unsized = kind === 'cpu' && !cpu && !byCore;
    return {
        id: p.id,
        provider: text(p.provider) || 'unknown',
        region: text(p.region) || null,
        kind,
        currency: text(p.currency) || 'USD',
        cpu,
        cores,
        core_note: byCore ? CORE_NOTE : null,
        not_cheapest_because: byCore ? NOT_CHEAPEST : unsized ? NO_VCPU : null,
        ram_mb: positive(p.ram_mb),
        gpu: kind === 'gpu' ? text(p.gpu) || 'GPU' : null,
        gpu_mb,
        hourly,
        per_second,
        monthly_24_7: Math.round(hourly * MONTH_HOURS * 10000) / 10000,
        hourly_per_gpu_gb: gpu_mb ? Math.round(hourly / (gpu_mb / 1024) * 10000) / 10000 : null,
        billing_seconds: positive(p.billing_seconds),
        interruptible: Boolean(p.interruptible),
        promotion: text(p.promotion) || null,
        promotion_expires: iso(p.promotion_expires),
        checked_at,
        expires_at,
        expired: Boolean(expires_at && Date.parse(expires_at) <= now),
        source,
    };
}

// Only a known, still-current review date can support a current-price badge.
const reviewCurrent = (o) => Boolean(o.expires_at && !o.expired);

function buildCompute(feed, now = Date.now(), retrieved = now) {
    if (!feed || !Array.isArray(feed.prices)) {
        return {
            source: SOURCE, page: PAGE, checked_at: null, checked_days_ago: null, retrieved_at: new Date(retrieved).toISOString(),
            offers: [], cheapest: { gpu: null, cpu: null }, expired_count: 0,
            unavailable: 'OpenVibe.Exchange did not answer, so no compute price is shown as current.',
        };
    }
    const offers = sortOffers(feed.prices.map((p) => offer(p, now)).filter(Boolean), 'hourly');
    const checked_at = iso(feed.checked_at) || [...offers].map((o) => o.checked_at).sort().at(-1) || null;
    const cheapest = { gpu: null, cpu: null };
    // No fallback to historical readings: if all are overdue or unknown, no current cheapest exists.
    // A row priced by the core, or with no stated vCPU count, keeps its place in the price order but is never the cheapest.
    for (const o of offers) if (reviewCurrent(o) && !o.not_cheapest_because && !cheapest[o.kind]) cheapest[o.kind] = o.id;
    for (const o of offers) o.cheapest = reviewCurrent(o) && o.id === cheapest[o.kind];
    const expired = offers.filter((o) => o.expired);
    return {
        source: SOURCE, page: PAGE, checked_at,
        checked_days_ago: checked_at ? Math.max(0, Math.floor((now - Date.parse(checked_at)) / DAY)) : null,
        retrieved_at: new Date(retrieved).toISOString(),
        offers, cheapest,
        expired_count: expired.length,
        expired_at: expired.length ? expired.map((o) => o.expires_at).sort()[0] : null,
    };
}

function parseQuery(query = {}) {
    const pick = [...new Set(text(query.pick).split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 3);
    return {
        kind: KINDS.includes(text(query.kind)) ? text(query.kind) : '',
        gpu: text(query.gpu).slice(0, 80),
        region: text(query.region).slice(0, 80),
        interruptible: ['yes', 'no'].includes(text(query.interruptible)) ? text(query.interruptible) : '',
        sort: SORTS.includes(text(query.sort)) ? text(query.sort) : 'hourly',
        pick,
    };
}

function sortOffers(offers, sort) {
    const value = (o) => (sort === 'gpu-hour' ? o.hourly_per_gpu_gb : sort === 'month' ? o.monthly_24_7 : o.hourly);
    return [...offers].sort((a, b) => {
        const aCurrent = reviewCurrent(a), bCurrent = reviewCurrent(b);
        if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
        // Historical readings remain readable, but are not ranked by price.
        if (!aCurrent) return a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
        const x = value(a), y = value(b);
        if (x == null && y == null) return a.hourly - b.hourly;
        if (x == null) return 1;
        if (y == null) return -1;
        return x - y || a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
    });
}

/** What the page shows for one query: the filters, the sorted offers, and the picks that still exist. */
function select(compute, query = {}) {
    const q = parseQuery(query);
    const offers = (compute.offers || []).filter((o) =>
        (!q.kind || o.kind === q.kind) &&
        (!q.gpu || o.gpu === q.gpu) &&
        (!q.region || o.region === q.region) &&
        (!q.interruptible || o.interruptible === (q.interruptible === 'yes')));
    const picks = q.pick.map((id) => (compute.offers || []).find((o) => o.id === id)).filter(Boolean);
    return { q, offers: sortOffers(offers, q.sort), picks };
}

/** The query string without the defaults, so every link stays short and shareable. */
function queryString(q = {}) {
    const p = new URLSearchParams();
    if (q.kind) p.set('kind', q.kind);
    if (q.gpu) p.set('gpu', q.gpu);
    if (q.region) p.set('region', q.region);
    if (q.interruptible) p.set('interruptible', q.interruptible);
    if (q.sort && q.sort !== 'hourly') p.set('sort', q.sort);
    if (q.pick && q.pick.length) p.set('pick', q.pick.join(','));
    return p;
}
const href = (q, changes = {}) => { const s = queryString({ ...q, ...changes }).toString(); return `/compute${s ? `?${s}` : ''}`; };

function api(compute) {
    return {
        source: 'OpenVibe.Exchange',
        source_url: compute.source,
        page: compute.page,
        retrieved_at: compute.retrieved_at,
        checked_at: compute.checked_at,
        currency: 'USD',
        month_hours: MONTH_HOURS,
        offers: compute.offers,
        cheapest: compute.cheapest,
        expired_count: compute.expired_count,
        ...(compute.unavailable ? { unavailable: compute.unavailable } : {}),
    };
}

function createCompute({ fetchImpl = fetch, now = Date.now, ttl = 600000 } = {}) {
    let cached, expires = 0, pending;
    return async function get() {
        const at = now();
        // Cache the dated source readings, not a snapshot of their time-dependent display labels.
        if (cached && at < expires) return buildCompute(cached.feed, at, cached.retrieved);
        if (pending) return pending;
        pending = (async () => {
            let feed = null;
            try {
                const r = await fetchImpl(SOURCE, { signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' } });
                if (r.ok) feed = await r.json();
            } catch { feed = null; }
            // A failed feed is not cached into a value: the next request retries it.
            if (!feed) return buildCompute(null, now());
            const retrieved = now();
            cached = { feed, retrieved };
            expires = retrieved + ttl;
            return buildCompute(feed, retrieved, retrieved);
        })().finally(() => { pending = null; });
        return pending;
    };
}

module.exports = { SOURCE, CORE_NOTE, NOT_CHEAPEST, NO_VCPU, PAGE, MONTH_HOURS, buildCompute, createCompute, parseQuery, select, sortOffers, queryString, href, api, label };
