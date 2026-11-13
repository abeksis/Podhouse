'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { supersededImages } = require('../lib/docker');

const img = (Id, Created, RepoTags = [], RepoDigests = []) => ({ Id, Created, RepoTags, RepoDigests });

test('keeps the image in use and the newest spare, drops older spares', () => {
  const images = [
    img('d3', 3, ['homebox-dashboard:0.36.11']),
    img('d2', 2, ['homebox-dashboard:0.36.10']),
    img('d1', 1, ['homebox-dashboard:0.36.9']),
    img('r2', 20, ['lscr.io/linuxserver/radarr:latest'], ['lscr.io/linuxserver/radarr@sha256:b']),
    img('r1', 10, ['<none>:<none>'], ['lscr.io/linuxserver/radarr@sha256:a']),
    img('r0', 5, [], ['lscr.io/linuxserver/radarr@sha256:0']),
    img('reg', 1, ['localhost:5000/foo:1']),
    img('other', 1, ['someone/else:1']),
    img('other0', 0, ['someone/else:0']),
  ];
  const drop = supersededImages(images, ['d3', 'r2', 'reg']).map((i) => i.Id).sort();
  assert.deepStrictEqual(drop, ['d1', 'r0']);
});

test('an image shared by two repos survives if either keeps it', () => {
  const images = [
    img('a2', 2, ['a:2']), img('x', 1, ['a:1', 'b:1']), img('a0', 0, ['a:0']), img('b2', 3, ['b:2']),
  ];
  assert.deepStrictEqual(supersededImages(images, ['a2']).map((i) => i.Id), ['a0']);
});
