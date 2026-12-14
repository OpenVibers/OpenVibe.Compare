'use strict';
// Lines are the theme's border, never the full text colour (12-13, UI notes #944 and #945, Abyss: the AI leaderboard's
// body rows and the Compute price cards drew 1px rgb(204,204,204) rules on black, as bright as the words, while the header
// used the theme's rgb(40,40,40)). compare.css draws its card, table, fieldset and compute lines in var(--border), and
// without a theme a faint tint of the text.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'compare.css'), 'utf8');
assert.ok(!/border(?:-\w+)?\s*:\s*[^;}]*\bcurrentColor\s*[;}]/i.test(css.replace(/color-mix\([^)]*\)/g, '')), 'no line in compare.css is drawn in the full text colour');
const rules = ['main .ovk-card', 'main th,main td', '.compute-filters fieldset', '.compute-table th,.compute-table td,.compute-side th,.compute-side td'];
for (const sel of rules) {
    const i = css.indexOf(`${sel}{`);
    assert.ok(i >= 0, `${sel} is still in compare.css`);
    const body = css.slice(i, css.indexOf('}', i));
    assert.match(body, /1px solid var\(--border,color-mix\(in srgb,currentColor 22%,transparent\)\)/, `${sel}: the theme's border, a faint tint without one`);
}
console.log(`theme lines: ${rules.length} rules draw the theme's border, none the full text colour`);
