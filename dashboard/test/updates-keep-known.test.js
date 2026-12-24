'use strict';
/** A rate-limited check must not erase versions an earlier check found. */

const test = require('node:test');
const assert = require('node:assert');
const { keepKnown } = require('../lib/updates');

const image = 'lscr.io/linuxserver/radarr:7.0.3-ls331';
const previous = {
  newVersions: [{ container: 'radarr', tag: '7.0.3-ls331', newerVersion: '7.1.2-ls332' }],
  heldBack: [{ container: 'db', tag: '14-a', newerVersion: '17-a', why: 'major' }],
};
const limited = { container: 'radarr', image, skipped: 'registry-unavailable', reason: 'rate limit' };

test('a refused check keeps the known version, and still says it was refused', () => {
  const r = keepKnown(limited, previous);
  assert.strictEqual(r.newerVersion, '7.1.2-ls332');
  assert.strictEqual(r.tag, '7.0.3-ls331');
  assert.strictEqual(r.reason, 'rate limit');
  assert.strictEqual(keepKnown({ container: 'radarr', image, tagsUnread: true }, previous).newerVersion, '7.1.2-ls332');
});

test('a held-back database stays held back', () => {
  const r = keepKnown({ container: 'db', image: 'ghcr.io/x/postgres:14-a', skipped: 'registry-unavailable' }, previous);
  assert.deepStrictEqual(r.blockedVersion, { tag: '17-a', why: 'major' });
  assert.strictEqual(r.newerVersion, null);
});

test('nothing is kept after an upgrade, for a build bump, or when the registry answered', () => {
  assert.strictEqual(keepKnown({ ...limited, image: 'lscr.io/linuxserver/radarr:7.1.2-ls332' }, previous).newerVersion, null);
  const bump = { newVersions: [{ container: 'radarr', tag: '7.0.3-ls331', newerVersion: '7.0.3-ls332' }] };
  assert.strictEqual(keepKnown(limited, bump).newerVersion, null);
  assert.strictEqual(keepKnown({ container: 'radarr', image, newerVersion: null }, previous).newerVersion, null);
});

test('a first check with no cache does not throw', () => {
  assert.strictEqual(keepKnown(limited, {}).newerVersion, null);
});
