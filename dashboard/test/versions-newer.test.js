'use strict';
/** A new linuxserver build of the same app version is not a new version. */

const test = require('node:test');
const assert = require('node:assert');
const { newerThan } = require('../lib/versions');

const newest = (current, ...tags) => (newerThan(current, tags) || {}).tag || null;

test('a build bump alone is not offered', () => {
  assert.strictEqual(newest('12.4ubu2604-ls64', '12.4ubu2604-ls65'), null);
  assert.strictEqual(newest('5.3.1_v2.1.3-ls494', '5.3.1_v2.1.3-ls495'), null);
});

test('a real version is offered, on its newest build', () => {
  assert.strictEqual(newest('v1.6.2-ls373', 'v1.6.2-ls374', 'v1.6.3-ls377', 'v1.6.3-ls378'), 'v1.6.3-ls378');
  assert.strictEqual(newest('0.29.8', '0.29.9'), '0.29.9');
});

test('an older version with a higher build number is not offered', () => {
  assert.strictEqual(newest('1.6.3-ls10', '1.6.2-ls99'), null);
});

test('the Ubuntu base and a bundled library are not the app version either', () => {
  assert.strictEqual(newest('12.4ubu2604-ls64', '12.4ubu2804-ls70'), null);
  assert.strictEqual(newest('5.3.1_v2.1.3-ls494', '5.3.1_v2.1.4-ls495'), null);
  assert.strictEqual(newest('12.4ubu2604-ls64', '12.5ubu2604-ls66'), '12.5ubu2604-ls66');
  assert.strictEqual(newest('5.3.0_v2.1.2-ls485', '5.3.1_v2.1.3-ls495'), '5.3.1_v2.1.3-ls495');
});

test('the page shows the app version only', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/js/app.js'), 'utf8');
  const upShort = new Function(`${/^const upShort = .*$/m.exec(src)[0]} return upShort;`)();
  for (const [tag, shown] of [
    ['v1.6.2-ls373', '1.6.2'], ['12.4ubu2604-ls64', '12.4'], ['5.3.1_v2.1.3-ls494', '5.3.1'],
    ['7.0.3.10918-ls331', '7.0.3.10918'], ['0.29.8', '0.29.8'], ['v3.3.5', '3.3.5'], [undefined, ''],
  ]) assert.strictEqual(upShort(tag), shown);
});

test('a held-back row never reads "null"', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/js/app.js'), 'utf8').replace(/\r/g, '');
  const pick = (re) => re.exec(src)[0];
  const held = new Function([
    pick(/^const upShort = .*$/m), pick(/^function upMajor[\s\S]*?^}/m), pick(/^function heldVersions[\s\S]*?^}/m), 'return heldVersions;',
  ].join('\n'))();
  assert.strictEqual(held({ tag: '14-vectorchord0.4.3', newerVersion: '17-vectorchord0.4.3' }), '14 → 17');
  assert.strictEqual(held({ tag: 'pg16.4-ts2.17', newerVersion: 'pg17.0-ts2.17' }), 'pg16.4-ts2.17 → pg17.0-ts2.17');
});
