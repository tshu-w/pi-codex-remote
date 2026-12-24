import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const liveSessionsDir = ({ env = process.env, home = homedir() } = {}) => join(env.XDG_STATE_HOME || join(home, '.local/state'), 'pi/codex-remote/live-sessions');
export const canonicalSessionFile = f => f == null ? null : join(realpathSync(dirname(resolve(f))), basename(resolve(f)));

export function createLiveSessionRegistry(options = {}) {
  const dir = liveSessionsDir(options);
  let marker, processStart;
  return {
    register({ sessionFile, sessionId, via }) {
      const canonical = canonicalSessionFile(sessionFile);
      processStart ??= childProcess.execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim().replace(/\s+/g, ' ');
      const next = join(dir, `${process.pid}-${createHash('sha256').update(canonical ?? `ephemeral:${sessionId}`).digest('hex')}.json`);
      mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
      const tmp = `${next}.${randomUUID()}.tmp`;
      try { writeFileSync(tmp, `${JSON.stringify({ pid: process.pid, sessionFile: canonical, processStart, ...(via === 1 && { via }) })}\n`, { mode: 0o600, flag: 'wx' }); renameSync(tmp, next); }
      finally { rmSync(tmp, { force: true }); }
      if (marker && marker !== next) rmSync(marker, { force: true });
      return (marker = next);
    },
    shutdown(reason) { if (marker) { if (reason !== 'reload') rmSync(marker, { force: true }); marker = undefined; } },
  };
}
