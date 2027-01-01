'use strict';

/**
 * Public page paths for IndexNow (plan-seo-agents-1216, 12-17): the static pages, every comparison and its thing
 * pages, and the AI model/task pages from the same source the sitemap draws. Private and noindex routes (arena,
 * auth, API, feeds, assets) are never included.
 */
function comparisonPath(slug) {
    return slug === 'ai-models' ? '/ai' : `/comparisons/${encodeURIComponent(slug)}`;
}
function thingPath(id) { return `/things/${encodeURIComponent(id)}`; }
function modelPath(id) { return `/ai/models/${encodeURIComponent(id)}`; }
function taskPath(id) { return `/ai/${encodeURIComponent(id)}`; }

function publicPagePaths(data, aiData = null) {
    const paths = new Set(['/', '/compute', '/ai', '/ai/leaderboard', '/ai/providers', '/ai/detect', '/ai/method', '/ai/harnesses', '/ai/matrix', '/ai/ways', '/ai/daily', '/ai/tasks', '/ai/changes']);
    for (const c of Array.isArray(data) ? data : []) {
        if (!c || !c.slug) continue;
        paths.add(comparisonPath(c.slug));
        for (const t of Array.isArray(c.things) ? c.things : []) if (t && t.id != null) paths.add(thingPath(t.id));
    }
    for (const row of (aiData && Array.isArray(aiData.rows) ? aiData.rows : [])) if (row && row.id) paths.add(modelPath(row.id));
    for (const task of (aiData && Array.isArray(aiData.tasks) ? aiData.tasks : [])) if (task && task.id) paths.add(taskPath(task.id));
    return [...paths];
}

/** Stable public content only: the refresh clock's updated_at is not content (an empty comparison would ping every refresh). */
function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
        const out = {};
        for (const k of Object.keys(value).sort()) if (k !== 'updated_at') out[k] = stable(value[k]);
        return out;
    }
    return value;
}

/** Paths of comparisons whose stable public content changed between two refreshes, plus their thing pages. */
function changedComparisonPaths(next, prev) {
    const prevBy = new Map((Array.isArray(prev) ? prev : []).filter((c) => c && c.slug).map((c) => [c.slug, JSON.stringify(stable(c))]));
    const paths = new Set();
    for (const c of Array.isArray(next) ? next : []) {
        if (!c || !c.slug || prevBy.get(c.slug) === JSON.stringify(stable(c))) continue;
        paths.add(comparisonPath(c.slug));
        for (const t of Array.isArray(c.things) ? c.things : []) if (t && t.id != null) paths.add(thingPath(t.id));
    }
    return [...paths];
}

module.exports = { publicPagePaths, changedComparisonPaths };
