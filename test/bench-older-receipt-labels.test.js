'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { routeWithReceipt, receiptOf, panelOf } = require('../server/bench/server/bench/receipts');

const stored = (requestedModel, answeredModel, label = 'substituted', answeredProvider = 'maker') => ({
    requested: { provider: 'maker', model: requestedModel },
    ran: { provider: answeredProvider, model: answeredModel, id: `${answeredProvider}/${answeredModel.toLowerCase()}` },
    receipt: label,
});

test('older stored latest aliases read as matched without changing either identity', () => {
    for (const model of ['example-20241022', 'vendor/Example-2024-10-22', 'example-latest']) {
        const column = stored('example-latest', model);
        for (const row of [column, JSON.stringify(column)]) {
            const route = routeWithReceipt({ slot: 1 }, row);
            assert.deepEqual(route, { slot: 1, ...column, receipt: 'matched' });
            assert.equal(panelOf([{ route }]).substituted, 0);
        }
        assert.equal(column.receipt, 'substituted', 'reading never writes the stored row');
    }
});

test('genuine different model, provider, and pinned snapshot remain substituted', () => {
    for (const column of [stored('example-latest', 'other-20241022'), stored('example-latest', 'example-20241022', 'matched', 'other'),
        stored('example-20240501', 'example-20241022')]) {
        assert.equal(routeWithReceipt({}, column).receipt, 'substituted');
        assert.equal(receiptOf(column.requested, column.ran).receipt, 'substituted');
    }
});

test('a verified same-model label and the other receipt states are unchanged', () => {
    const matched = stored('example-20241022', 'example-20241022', 'matched');
    assert.deepEqual(routeWithReceipt({}, matched), matched);
    for (const label of ['unreported','synthetic','no_answer','unknown','unpinned']) {
        const column = { requested: null, ran: null, receipt: label };
        assert.deepEqual(routeWithReceipt({}, column), column);
    }
    assert.deepEqual(routeWithReceipt({ slot: 2 }, null), { slot: 2 });
    assert.deepEqual(routeWithReceipt({ slot: 2 }, '{not json'), { slot: 2 });
});
