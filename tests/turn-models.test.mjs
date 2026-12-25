import "./isolated.mjs";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../.pi/skills/verify-codex-remote-turns/scripts/verify.mjs', import.meta.url));

// The models of turns, steers and input describe the sources as they are, hold, and catch each injected fault.
test('the turn models match their sources, hold, and catch their mutations', { timeout: 300000 }, () => {
  const r = spawnSync(process.execPath, [script, '--mutations'], { encoding: 'utf8' });
  const failures = r.stdout.split('\n').filter(line => /DRIFT|Status: (FAIL|TRUNCATED)|MISSED|VIOLATION|NO LONGER REPRODUCES/.test(line));
  assert.equal(r.status, 0, failures.join('\n') || r.stderr);
});
