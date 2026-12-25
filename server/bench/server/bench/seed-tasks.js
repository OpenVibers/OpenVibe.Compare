'use strict';
const { checkSvg } = require('./svg-check');
const LEGACY_ICON_PROMPT = 'Draw a single SVG icon set of six 24x24 line icons (search, settings, bell, user, download, close) with consistent stroke width and rounded caps, drawn as pure SVG. No script, no external references, no raster images.';

/**
 * The showcase task prompts (spec 3): all forty, across the nine kinds, so the gallery has real
 * pairs to show on day one. Every prompt states the sandbox rules, because "no network" is the rule models break.
 */

const SHOWCASE_TASKS = Object.freeze([
    { kind: 'games.play', task_class: 'arcade', prompt: 'Build a one-screen arcade game: a paddle at the bottom, bricks at the top, ball, score, and a game-over state. Arrow keys or mouse to move. Show the score in the top left. No images, no external libraries, no network. Canvas only, under 200 KB.' },
    { kind: 'games.play', task_class: 'arcade', prompt: 'Build a one-screen snake game on a 20x20 grid. Arrow keys steer, the snake grows on food, the walls kill, and the score is the food eaten. Show the score and the high score. Canvas only, no external libraries, no network.' },
    { kind: 'games.three', task_class: 'scene', prompt: 'Build a three.js scene of a slow-rotating low-poly tree on a flat ground plane, lit by one warm key light and one cool fill, with soft shadows. The scene must be visible within three seconds and animate on its own. Import three.js from the pinned URL given in the sandbox notice. No network access otherwise.' },
    { kind: 'games.three', task_class: 'scene', prompt: 'Build a three.js scene of 200 instanced cubes falling and bouncing on a plane, in three colours. It must animate smoothly and the camera should stay fixed. No network.' },
    { kind: 'design.svg', task_class: 'illustration', prompt: 'Draw one SVG with viewBox="0 0 168 48" on a transparent background. Place six separate 24x24 line icons in one row: search, settings, bell, user, download, close. Draw each icon in its own group and cell, with cell origins at (0,12), (28,12), (56,12), (84,12), (112,12), and (140,12), respectively. Keep every stroke inside its cell. Use stroke-width="2", stroke-linecap="round", stroke-linejoin="round", and stroke="currentColor" consistently. Pure SVG only: no script, external references, or raster images.' },
    { kind: 'design.svg', task_class: 'illustration', prompt: 'Draw a single flat SVG illustration of a city skyline at dusk, as a poster: gradient sky, sun, layered buildings, birds, and room for a title block at the bottom. Pure SVG, no external references.' },
    { kind: 'design.motion', task_class: 'motion', prompt: 'Build a single HTML page with a pure CSS animated loading state: three pulsing bars, a shimmer sweep across a card, and a rotating ring. Loop for at least 10 seconds, then freeze on a final frame. No JavaScript required, no network.' },
    { kind: 'design.ui', task_class: 'dashboard', prompt: 'Design a full-page dark analytics dashboard: left icon sidebar, top bar with a date-range picker and a search field, four KPI cards, one wide line chart, one bar chart, and a table of recent events. Real labels, no lorem ipsum. Inline CSS only, no network, no icon fonts, no charts from a CDN.' },
    { kind: 'design.dataviz', task_class: 'chart', prompt: 'Build a one-screen chart from this data, inline in the script: monthly revenue for 12 months, one series, plus a 3-month moving average. Label both axes with units, mark the highest month, and add a tooltip on hover. No chart library, no network.' },
    { kind: 'design.interface', task_class: 'components', prompt: 'Build a consistent set of five related components on one page: a button in four variants, an input with a label and a validation error, a toast, a modal, and a badge. One spacing scale, one type scale, one radius rule, one colour set. Inline CSS only, no network.' },
    // The other thirty (12-23), so every one of the nine kinds has four or five tasks. Each prompt asks only for what
    // its frame can show today: the shader frame passes no uniforms, so a shader is a still image from gl_FragCoord.
    ...[
        ['games.play', 'arcade', 'Build a one-screen asteroid dodger: a ship at the bottom moves left and right, rocks fall faster over time, three lives, and a restart key. Show the lives and the time survived. Canvas only, no external libraries, no network.'],
        ['games.play', 'puzzle', 'Build a 4x4 sliding tile puzzle with numbered tiles, a move counter and a shuffle button that only makes solvable boards. Mouse or arrow keys move a tile. Show a win message. No external libraries, no network.'],
        ['games.play', 'reflex', 'Build a whack-a-mole game on a 3x3 grid: moles pop up for less time as the score grows, 30 seconds per round, and a final score screen. Mouse or keys 1 to 9. Canvas or plain HTML, no external libraries, no network.'],
        ['games.three', 'scene', 'Build a three.js scene of a small solar system: a glowing sun and four planets on visible orbit rings, each at its own speed, one with a moon. The camera slowly circles. Import three from the import map the sandbox gives. No network.'],
        ['games.three', 'scene', 'Build a three.js scene of an ocean surface made of a plane whose vertices move as waves, a low sun, and a small boat that rises and falls with the water. Import three from the import map the sandbox gives. No network.'],
        ['games.three', 'scene', 'Build a three.js scene of a desk: a lamp casting a pool of light, a closed laptop, a mug and a plant, made from simple shapes, with the camera slowly orbiting. Import three from the import map the sandbox gives. No network.'],
        ['design.svg', 'illustration', 'Draw one SVG badge for a fictional hiking club: a circular emblem with mountains, a pine tree and a ribbon banner with the words TRAIL CLUB. Flat colours, at most six of them. Pure SVG, no script, no external references, no raster images.'],
        ['design.svg', 'diagram', 'Draw one SVG diagram of the water cycle: sea, sun, clouds, rain, a river and arrows for evaporation, condensation, rain and run-off, each with a short label. Pure SVG, no script, no external references, no raster images.'],
        ['design.svg', 'illustration', 'Draw one SVG pattern tile of 200x200 that repeats without visible seams: leaves and small flowers in three colours. Show it filling a 600x400 area with a pattern element. Pure SVG, no script, no external references.'],
        ['design.motion', 'motion', 'Build a single HTML page where a card flips in 3D to show its back on hover and on focus, with a soft shadow that follows the flip. Respect prefers-reduced-motion. CSS only, no network.'],
        ['design.motion', 'motion', 'Build a single HTML page with an animated weather icon set: sun with turning rays, a drifting cloud, falling rain and a lightning flash, each looping. Inline SVG and CSS, no network.'],
        ['design.motion', 'motion', 'Build a single HTML page with a progress stepper of four steps that animates from step one to step four over eight seconds: the line fills, each circle pops and a check mark draws in. No network.'],
        ['design.ui', 'mobile', 'Design a phone-sized screen, 390 pixels wide, for a fictional bus app: the next three departures from a stop, live minutes counting down, a map placeholder and a bottom tab bar. Real labels. Inline CSS only, no network.'],
        ['design.ui', 'settings', 'Design a settings page for a fictional note app: a left list of sections, and for the open one toggles, a select, a text field and a danger zone with a delete button. Works at 390 and 1280 pixels wide. Inline CSS only, no network.'],
        ['design.ui', 'empty', 'Design the first-run screen of a fictional photo library with no photos yet: a friendly empty state, one main action, two secondary ones and a short tip. Light and dark themes through prefers-color-scheme. Inline CSS only, no network.'],
        ['design.dataviz', 'chart', 'Build a one-screen stacked bar chart from this data, inline in the script: energy use per season for four sources over four seasons. Label the axes with units, add a legend and a total above each bar. No chart library, no network.'],
        ['design.dataviz', 'chart', 'Build a one-screen scatter plot of 60 random points with a fixed seed: hours studied against test score, a fitted straight line, and the correlation shown in the corner. Label both axes. No chart library, no network.'],
        ['design.dataviz', 'explainer', 'Build a one-screen visual aid that explains compound interest: a slider for the yearly rate, a line for simple and one for compound growth over 30 years, and the gap between them labelled. No chart library, no network.'],
        ['design.interface', 'components', 'Build a consistent set of form controls on one page: text input, select, checkbox, radio group, switch and slider, each in its default, focused, disabled and error state. One spacing scale, one colour set. Inline CSS only, no network.'],
        ['design.interface', 'components', 'Build a navigation set on one page: a top bar, a collapsible side rail, tabs and a breadcrumb, all from the same type scale and spacing. Keyboard focus must be visible. Inline CSS only, no network.'],
        ['design.interface', 'components', 'Build a set of data display components on one page: a table with a sortable header, a stat card, a status chip in four colours and a pagination bar. One radius rule, one colour set. Inline CSS only, no network.'],
        ['design.model3d', 'object', 'Answer with one glTF 2.0 JSON document of a low-poly wooden stool: a round seat and four legs, two materials. Embed every buffer as a base64 data URI. No textures, no external files, no network.'],
        ['design.model3d', 'object', 'Answer with one glTF 2.0 JSON document of a coffee mug with a handle on a saucer, one ceramic material and one darker material for the coffee. Embed every buffer as a base64 data URI. No textures, no external files, no network.'],
        ['design.model3d', 'object', 'Answer with one glTF 2.0 JSON document of a small house: walls, a pitched roof, a door and two windows, three materials. Embed every buffer as a base64 data URI. No textures, no external files, no network.'],
        ['design.model3d', 'object', 'Answer with one glTF 2.0 JSON document of a chess rook on a turned base, with smooth normals. Embed every buffer as a base64 data URI. No textures, no external files, no network.'],
        ['design.shader', 'pattern', 'Write one WebGL 1 fragment shader (GLSL ES 1.00, precision mediump float) that draws a checkerboard of 40-pixel squares fading into a diagonal gradient. No uniforms are given: use gl_FragCoord in pixels. Still image, no textures, no network.'],
        ['design.shader', 'pattern', 'Write one WebGL 1 fragment shader (GLSL ES 1.00, precision mediump float) that draws concentric rings in five colours around the point (300, 200) in pixels. No uniforms are given: use gl_FragCoord. Still image, no textures, no network.'],
        ['design.shader', 'noise', 'Write one WebGL 1 fragment shader (GLSL ES 1.00, precision mediump float) that draws contour lines over a value-noise field you write yourself, like a hiking map. No uniforms are given: use gl_FragCoord. Still image, no textures, no network.'],
        ['design.shader', 'pattern', 'Write one WebGL 1 fragment shader (GLSL ES 1.00, precision mediump float) that draws flat coloured Voronoi cells with thin dark borders, like stained glass. No uniforms are given: use gl_FragCoord. Still image, no textures, no network.'],
        ['design.shader', 'scene', 'Write one WebGL 1 fragment shader (GLSL ES 1.00, precision mediump float) that draws a night sky: a gradient, scattered stars of different sizes and a crescent moon. No uniforms are given: use gl_FragCoord. Still image, no textures, no network.'],
    ].map(([kind, task_class, prompt]) => ({ kind, task_class, prompt, added_on: '2026-12-23' })),
]);

/** How many showcase tasks the gallery aims for (plan L10): forty, across the nine showcase kinds. */
const SHOWCASE_TARGET = 40;

/**
 * Seed the tasks once. A task the seeder already made (same kind, same prompt) is left alone, so a restart never makes a
 * second copy of the same prompt. Only the seeder's own rows count: any signed-in account may post a task with the
 * same (published) prompt, and a private one of theirs must not stop the showcase's public task from being made.
 */
async function seedShowcaseTasks(s, bench, opts) {
    const subject = (opts && opts.subject) || 'showcase:seed';
    const made = [];
    // One seeder at a time (12-23: two boots at once made every task twice): the lock holds until this transaction ends.
    await s.tx(async () => {
        await s.db.value("SELECT pg_advisory_xact_lock(hashtext('bench.showcase.seed')) IS NULL AS locked");
        for (const t of SHOWCASE_TASKS) {
            const existing = await s.db.maybe(
                'SELECT id FROM bench_tasks WHERE kind_id = $1 AND prompt = $2 AND created_by = $3 LIMIT 1',
                [t.kind, t.prompt, subject]);
            if (existing) continue;
            const out = await bench.createTask({ kindId: t.kind, prompt: t.prompt, taskClass: t.task_class, public: true, subject });
            if (out && out.ok) made.push(out.task);
        }
    });
    // Preserve the historical task for its rounds and votes, but remove it from the public task list.
    await s.db.exec("UPDATE bench_tasks SET public = false WHERE kind_id = 'design.svg' AND prompt = $1 AND created_by = $2 AND public = true", [LEGACY_ICON_PROMPT, subject]);
    return made;
}

/** Check entries made before the SVG layout rule was installed; keep their tasks, votes and ratings intact. */
async function auditSvgEntries(s) {
    const rows = await s.db.many(
        "SELECT e.id, e.payload, e.ui_check, t.prompt FROM bench_entries e JOIN bench_rounds r ON r.id = e.round_id JOIN bench_tasks t ON t.id = r.task_id WHERE r.kind_id = 'design.svg' AND e.error IS NULL AND (e.ui_check IS NULL OR e.ui_check->'svg_layout' IS NULL)");
    for (const row of rows) {
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        const prior = typeof row.ui_check === 'string' ? JSON.parse(row.ui_check) : row.ui_check;
        if (prior && prior.svg_layout) continue;
        const check = checkSvg(payload && (payload.svg || payload.text), row.prompt);
        const uiCheck = { ...(prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {}), svg_layout: check };
        const error = check.status === 'failed' ? 'SVG layout check failed: ' + check.issues.join(', ') : null;
        await s.db.exec('UPDATE bench_entries SET ui_check = $1::jsonb, error = $2 WHERE id = $3', [JSON.stringify(uiCheck), error, row.id]);
    }
}

module.exports = { SHOWCASE_TASKS, SHOWCASE_TARGET, LEGACY_ICON_PROMPT, seedShowcaseTasks, auditSvgEntries };
