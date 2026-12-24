'use strict';
/**
 * docker compose writes ordinary pull progress to stderr. The upgrade window
 * once took any stderr line for a failure, so every healthy download turned
 * red and said the old version was being put back. The lines are from a real
 * upgrade.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const pull = /^const PULL_LINE = .*$/m.exec(js)[0];
const fn = /^function upgradeLine\([\s\S]*?^}/m.exec(js)[0];

function outcomeAfter(lines) {
  const run = { sizes: null, got: {}, samples: [], outcome: null };
  const feed = new Function('upgradeRun', 'stepsRaw', 'scheduleUpgradeDraw', 'UNIT', `${pull}\n${fn}\nreturn upgradeLine;`)(
    run, () => {}, () => {}, { MB: 1e6 });
  lines.forEach((l) => feed(l, true));
  return run.outcome;
}

test('pull progress on stderr is not a failure', () => {
  assert.strictEqual(outcomeAfter([
    ' Image lscr.io/linuxserver/prowlarr:3.2.1.5871-ls174 Pulling ',
    ' 59f3831a6675 Downloading 12.58MB',
    ' Container prowlarr Recreated ',
  ]), null);
});

test('the lines that announce a rollback are', () => {
  assert.strictEqual(outcomeAfter(['==> docker exited 1 — putting the previous version back']), 'rolling-back');
  assert.strictEqual(outcomeAfter(['==> sonarr is unhealthy — rolling back to 4.0.20']), 'rolling-back');
});
