'use strict';
// A plain import form asks for Shared's upload meter (plan 10b, 12-12): from 4.419.0 the navbar loads ov-upload.js for
// form[data-ov-upload], and OVUpload.enhance shows the meter, retries, follows the redirect and keeps the file on a refusal.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server/bench/server/views/imports.js'), 'utf8');
assert.ok(src.includes('class="bm-form" data-ov-upload>'), 'the form is marked');
console.log('upload-meter-form: the import form asks for the shared upload meter');
