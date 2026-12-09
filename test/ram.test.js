'use strict';
// Process census: parsing, tree RSS, and the failure contract that lets a
// caller tell "ps failed" from "no processes".

const test = require('node:test');
const assert = require('node:assert/strict');

const ram = require('../src/ram');

test('parsePs: reads pid/ppid/rss rows and ignores noise', () => {
  const table = ram.parsePs([
    '    1     0   1200',
    '  10     1    500',
    '  11    10    250',
    'not a row',
    '',
  ].join('\n'));
  assert.deepEqual([...table.keys()], [1, 10, 11]);
  assert.deepEqual(table.get(11), { ppid: 10, rss: 250 });
});

test('treeRss: sums a pid and its descendants, null when absent', () => {
  const table = new Map([
    [10, { ppid: 1, rss: 100 }],
    [11, { ppid: 10, rss: 50 }],
    [12, { ppid: 11, rss: 25 }],
  ]);
  assert.equal(ram.treeRss(table, 10), 175);
  assert.equal(ram.treeRss(table, 99), null);
});

test('treeRss: a null or malformed table is unknown, not gone', () => {
  assert.equal(ram.treeRss(null, 10), null);
  assert.equal(ram.treeRss(undefined, 10), null);
  assert.equal(ram.treeRss({}, 10), null);
});

test('processTable: a successful ps run resolves a complete Map', async () => {
  const table = await ram.processTable({
    execFile: (bin, args, opts, cb) => cb(null, '    1     0   1200\n  10     1    500\n'),
  });
  assert.equal(table.complete, true);
  assert.equal(table.size, 2);
  assert.equal(ram.tableUsable(table), true);
  assert.equal(ram.tableFailed(table), false);
});

test('processTable: a ps error resolves a Map flagged complete:false', async () => {
  const table = await ram.processTable({
    execFile: (bin, args, opts, cb) => cb(Object.assign(new Error('killed'), { killed: true })),
  });
  assert.equal(table.complete, false);
  assert.equal(table.size, 0);
  assert.equal(ram.tableUsable(table), false);
  assert.equal(ram.tableFailed(table), true);
});

test('tableUsable: an empty successful snapshot is not usable', () => {
  const table = ram.parsePs('');
  table.complete = true;
  assert.equal(ram.tableUsable(table), false);
  assert.equal(ram.tableFailed(table), false);
});
