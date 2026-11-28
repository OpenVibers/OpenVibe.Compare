'use strict';
// The AI boards on a tablet (11-28, a tablet sweep of every site): with overflow-wrap:anywhere the board squeezed Price
// to 64 px at 820 px ("$0.0 / 8 out", a syllable a line) while the headers' nowrap held empty columns wide. Above a phone
// a cell breaks only between words and a header may wrap; on a phone the board stays cards (ovk-table--stack).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'ai-comparison.css'), 'utf8');
const block = /@media \(min-width:601px\)\{\n  \.ai-page \.ovk-table td,\.ai-page \.ovk-table td \.ai-cell\{overflow-wrap:normal\}\n  \.ai-page \.ovk-table thead th\{white-space:normal;vertical-align:bottom\}\n\}/;
assert.ok(block.test(css), 'above a phone: words stay whole, headers may wrap');
assert.ok(css.indexOf('@media (min-width:601px){') > css.indexOf('.ai-page .ovk-table td .ai-cell{display:block;min-width:0}'), 'after the cell rule it refines');
console.log('ai-table-tablet: the AI boards keep their words whole on a tablet');
