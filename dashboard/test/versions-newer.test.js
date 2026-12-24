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
