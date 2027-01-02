import "./isolated.mjs";
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { setImmediate as drain } from 'node:timers/promises';
import test from 'node:test';
import { codeVersion, createRetirement, hasPiAgents, nodeCommand, paths, readLine, setEnabled } from '../src/daemon.mjs';
import { restoreEnv, tempDir, waitFor } from './harness.mjs';

const temporary = t => tempDir(t, 'codex-remote-daemon-');
const temporaryState = async t => {
  const dir = await temporary(t);
  restoreEnv(t, { XDG_STATE_HOME: dir });
  return { dir, p: paths() };
};

async function loadDaemon(t, stubs, suffix = '') {
  const url = new URL(`../src/daemon.mjs?${encodeURIComponent(suffix ? `${t.name}-${suffix}` : t.name)}`, import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL !== url) return nextResolve(specifier, context);
      const source = typeof stubs === 'function' ? stubs(specifier) : stubs[specifier];
      return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : nextResolve(specifier, context);
    },
  });
  try { return await import(url); }
  finally { hooks.deregister(); }
}

async function startServedDaemon(t, p, stubs, suffix = '') {
  const { serve, start, control } = await loadDaemon(t, {
    './protocol.mjs': 'export class Protocol { ready = Promise.resolve(); active = new Map(); steerSplits = new Map(); async close() {} }',
    './sessions.mjs': 'export class Sessions { async close() {} }',
    ...stubs,
  }, suffix);
  const sigtermBefore = new Set(process.listeners('SIGTERM'));
  const serving = serve();
  serving.catch(() => {});
  let stopped;
  const stop = () => (stopped ??= (async () => {
    await control('stop', p).catch(() => process.listeners('SIGTERM').find(fn => !sigtermBefore.has(fn))?.());
    await serving.catch(() => {});
  })());
  t.after(stop);
  try {
    const status = await waitFor(() => control('status', p).catch(() => null), 'daemon ready', 2000);
    return { serving, start, control, status, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

test('one of several daemons starting at once takes over a stale lock', async t => {
  const dir = await temporary(t);
  // Locks of a crashed daemon, in both formats.
  await writeFile(join(dir, 'daemon.lock'), '999999\n');
  await writeFile(join(dir, 'daemon.999998.lock'), '');
  const url = new URL('../src/daemon.mjs', import.meta.url).href;
  const contender = () => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const { acquireLock } = await import(${JSON.stringify(url)});
      try { await acquireLock(${JSON.stringify(dir)}); console.log('held'); await new Promise(r => setTimeout(r, 2000)); }
      catch (error) { console.log(error.message); }`]);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('exit', () => resolve(output.trim()));
  });
  const results = await Promise.all(Array.from({ length: 4 }, contender));
  assert.deepEqual(results.sort(), ['Codex Remote daemon is already running', 'Codex Remote daemon is already running', 'Codex Remote daemon is already running', 'held']);
  assert.equal(existsSync(join(dir, 'daemon.lock')), false);
});

test('stop clears what pair and start enable', async t => {
  const dir = await temporary(t);
  const statePaths = { state: join(dir, 'state'), enabled: join(dir, 'state', 'enabled') };
  await setEnabled(true, statePaths);
  assert.equal(existsSync(statePaths.enabled), true);
  await setEnabled(false, statePaths);
  await setEnabled(false, statePaths);
  assert.equal(existsSync(statePaths.enabled), false);
});

test('code outside a git checkout is known by its package version', async t => {
  const dir = await temporary(t);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  assert.equal(await codeVersion(dir), '1.2.3');
});

test('a retiring daemon hands over once idle, only to code on disk that loads, and not again to code that failed', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let disk = 'new';
  let idle = false;
  let loadable = false;
  const loaded = [];
  let handovers = 0;
  let versionError;
  const retire = createRetirement({ initial: 'old', current: async () => { if (versionError) throw versionError; return disk; }, idle: () => idle, loads: async () => { loaded.push(disk); return loadable; }, handover: () => handovers++ });
  const settle = async () => { t.mock.timers.tick(1000); await drain(); };
  assert.equal(await retire('old'), false, 'the same code does not retire');
  assert.equal(await retire('other'), false, 'a Pi that loaded code no longer on disk does not decide');
  versionError = new Error('git failed');
  await assert.rejects(retire('new'), versionError);
  versionError = undefined;
  assert.deepEqual(await Promise.all([retire('new'), retire('new')]), [true, false], 'concurrent requests retire once');
  assert.deepEqual([retire.pending('new'), retire.pending('other')], [true, false], 'the update the daemon waits to hand over to');
  await settle();
  assert.deepEqual([loaded, handovers], [[], 0], 'a busy daemon waits');
  idle = true;
  await settle();
  assert.deepEqual([loaded, handovers], [['new'], 0], 'code that does not load is tried once');
  assert.equal(retire.pending('new'), false, 'and is no update to wait for');
  assert.equal(await retire('new'), false);
  await settle();
  assert.deepEqual([loaded, handovers], [['new'], 0]);
  disk = 'fixed';
  loadable = true;
  assert.equal(await retire('fixed'), true);
  await settle();
  assert.deepEqual([loaded, handovers], [['new', 'fixed'], 1]);
  await settle();
  assert.deepEqual([loaded, handovers], [['new', 'fixed'], 1]);
});

test('a pending update does not hand over after disk rolls back while busy', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let disk = 'new';
  let idle = false;
  let checks = 0;
  let handovers = 0;
  const retire = createRetirement({ initial: 'old', current: async () => disk, idle: () => idle,
    loads: async () => { checks++; return true; }, handover: () => { handovers++; } });
  assert.equal(await retire('new'), true);
  disk = 'old';
  idle = true;
  t.mock.timers.tick(1000);
  await drain();
  assert.equal(handovers, 0);
  assert.equal(checks, 0);
});

test('a pending update follows the code that lands while the daemon is busy', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let disk = 'new', idle = false;
  const loaded = [];
  let handovers = 0;
  const retire = createRetirement({ initial: 'old', current: async () => disk, idle: () => idle,
    loads: async () => { loaded.push(disk); return true; }, handover: () => { handovers++; } });
  assert.equal(await retire('new'), true);
  disk = 'newer';
  t.mock.timers.tick(1000);
  await drain();
  idle = true;
  t.mock.timers.tick(1000);
  await drain();
  assert.deepEqual([loaded, handovers], [['newer'], 1]);
});

test('a request for newer code replaces the pending update, even mid-check', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let disk = 'b';
  const { promise: probing, resolve: finish } = Promise.withResolvers();
  const loaded = [];
  const handover = t.mock.fn();
  const retire = createRetirement({ initial: 'a', current: async () => disk, idle: () => true,
    loads: async () => { loaded.push(disk); if (disk === 'b') { await probing; return false; } return true; }, handover });
  assert.equal(await retire('b'), true);
  t.mock.timers.tick(1000);
  await drain();
  disk = 'c';
  assert.equal(await retire('c'), true);
  finish();
  await drain();
  t.mock.timers.tick(1000);
  await drain();
  assert.deepEqual(loaded, ['b', 'c']);
  assert.equal(handover.mock.callCount(), 1);
});

test('a runtime that comes back stops a handover no Pi asked for', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let disk = 'a2', runtime = false;
  const { promise: probing, resolve: finish } = Promise.withResolvers();
  const handover = t.mock.fn();
  createRetirement({ initial: 'a', current: async () => disk, runtimeExists: () => runtime, idle: () => true,
    loads: async () => { await probing; return true; }, handover });
  t.mock.timers.tick(1000);
  await drain();
  runtime = true; disk = 'b';
  finish();
  await drain();
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(1000); await drain(); }
  assert.equal(handover.mock.callCount(), 0);
});

test('a check made only for a missing runtime rejects no code, and every rejected version stays rejected', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let disk = 'b', runtime = false;
  const loads = t.mock.fn(async () => false);
  const retire = createRetirement({ initial: 'a', current: async () => disk, runtimeExists: () => runtime, idle: () => true, loads, handover: () => {} });
  const settle = async () => { t.mock.timers.tick(1000); await drain(); };
  await settle();
  assert.equal(loads.mock.callCount(), 1);
  runtime = true;
  assert.equal(await retire('b'), true, 'not rejected by the runtime check');
  await settle();
  disk = 'c';
  assert.equal(await retire('c'), true);
  await settle();
  disk = 'b';
  assert.equal(await retire('b'), false);
  assert.equal(loads.mock.callCount(), 3);
});

test('a Pi request during a runtime-only check is checked again on its own', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let runtime = false, results = [false, true];
  const { promise: probing, resolve: finish } = Promise.withResolvers();
  const handover = t.mock.fn();
  const retire = createRetirement({ initial: 'a', current: async () => 'b', runtimeExists: () => runtime, idle: () => true,
    loads: async () => { if (results.length === 2) await probing; return results.shift(); }, handover });
  t.mock.timers.tick(1000);
  await drain();
  runtime = true;
  assert.equal(await retire('b'), true);
  finish();
  await drain();
  t.mock.timers.tick(1000);
  await drain();
  assert.equal(handover.mock.callCount(), 1);
});

test('a check that read across new requests discards what it read', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let disk = 'b', hold;
  const handover = t.mock.fn();
  const retire = createRetirement({ initial: 'a', current: () => hold ?? disk, idle: () => true, loads: async () => true, handover });
  assert.equal(await retire('b'), true);
  // A read that samples the running version stays pending while requests for c and then b are accepted.
  const { promise, resolve } = Promise.withResolvers();
  hold = promise;
  t.mock.timers.tick(1000);
  hold = undefined;
  disk = 'c';
  assert.equal(await retire('c'), true);
  disk = 'b';
  assert.equal(await retire('b'), true);
  resolve('a');
  await drain();
  t.mock.timers.tick(1000);
  await drain();
  assert.equal(handover.mock.callCount(), 1);
});

test('a repeated request keeps its update against an older read', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let hold;
  const handover = t.mock.fn();
  const retire = createRetirement({ initial: 'a', current: () => hold ?? 'b', idle: () => true, loads: async () => true, handover });
  assert.equal(await retire('b'), true);
  const { promise, resolve } = Promise.withResolvers();
  hold = promise;
  t.mock.timers.tick(1000);
  hold = undefined;
  assert.equal(await retire('b'), false);
  resolve('a');
  await drain();
  t.mock.timers.tick(1000);
  await drain();
  assert.equal(handover.mock.callCount(), 1);
});

test('a check that cannot start Node leaves the update pending', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let runtime = true;
  const handover = t.mock.fn();
  const retire = createRetirement({ initial: 'a', current: async () => 'b', runtimeExists: () => runtime, idle: () => true,
    loads: async () => runtime ? true : undefined, handover });
  assert.equal(await retire('b'), true);
  runtime = false;
  t.mock.timers.tick(1000);
  await drain();
  runtime = true;
  t.mock.timers.tick(1000);
  await drain();
  assert.equal(handover.mock.callCount(), 1);
});

test('a failed check of a different version does not reject a pending update', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let disk = 'new';
  let idle = false;
  const { promise: loading, resolve: finish } = Promise.withResolvers();
  const loads = t.mock.fn(async () => { await loading; return disk !== 'broken'; });
  const handover = t.mock.fn();
  const retire = createRetirement({ initial: 'old', current: async () => disk, idle: () => idle, loads, handover });
  assert.equal(await retire('new'), true);
  idle = true;
  t.mock.timers.tick(1000);
  await drain();
  assert.equal(loads.mock.callCount(), 1);
  disk = 'broken';
  finish();
  await drain();
  assert.equal(handover.mock.callCount(), 0);
  disk = 'new';
  t.mock.timers.tick(1000);
  await drain();
  assert.equal(handover.mock.callCount(), 1, 'the pending update still hands over');
});

test('a version request cannot hand over before its disk version is validated', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { promise: current, resolve: finish } = Promise.withResolvers();
  let handovers = 0;
  const retire = createRetirement({ initial: 'old', current: () => current,
    idle: () => true, loads: async () => true, handover: () => { handovers++; } });
  const requested = retire('stale');
  t.mock.timers.tick(1000);
  await drain();
  const premature = handovers;
  finish('new');
  const accepted = await requested;
  // Let a valid request clear the monitor before asserting.
  await retire('new');
  t.mock.timers.tick(1000);
  await drain();
  assert.equal(premature, 0);
  assert.equal(accepted, false);
  assert.equal(handovers, 1);
});

test('only an executable file named pi-agents on PATH means pi-agents is installed', async t => {
  const dir = await temporary(t);
  await mkdir(join(dir, 'pi-agents'));
  assert.equal(hasPiAgents(dir), false);
  const bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pi-agents'), '#!/bin/sh\n');
  await chmod(join(bin, 'pi-agents'), 0o755);
  assert.equal(hasPiAgents(`${dir}:${bin}`), true);
});

test('Node launch resolves a replacement after its executable is removed', async t => {
  const dir = await temporary(t);
  const executable = join(dir, 'old-node');
  const entry = join(dir, 'node');
  await symlink(process.execPath, executable);
  await symlink(executable, entry);
  assert.equal(nodeCommand(executable, dir), entry);
  assert.equal(nodeCommand(executable, join(dir, 'absent')), executable);
  await rm(executable);
  await rm(entry);
  await symlink(process.execPath, entry);
  const blocked = join(dir, 'blocked');
  await mkdir(join(blocked, 'node'), { recursive: true });
  assert.equal(nodeCommand(executable, `${blocked}:${dir}`), entry);
});

test('a removed Node retires only when idle and its replacement loads', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = await temporary(t);
  const executable = join(dir, 'node');
  await symlink(process.execPath, executable);
  let idle = false;
  let loadable = false;
  let handovers = 0;
  const retire = createRetirement({ initial: 'same', current: async () => 'same',
    runtimeExists: () => existsSync(executable), idle: () => idle, loads: async () => loadable,
    handover: () => { handovers++; } });
  const settle = async () => { t.mock.timers.tick(1000); await drain(); };
  assert.equal(await retire('same'), false);
  await rm(executable);
  await settle();
  assert.equal(handovers, 0);
  idle = true;
  await settle();
  assert.equal(handovers, 0, 'a missing replacement must keep the running daemon');
  loadable = true;
  await settle();
  assert.equal(handovers, 1);
});

test('stop cancels an automatic start awaiting its log, without blocking an explicit start', async t => {
  const { dir, p } = await temporaryState(t);
  await setEnabled(true);
  const bin = join(dir, 'bin');
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  restoreEnv(t, { PATH: `${bin}:${process.env.PATH}` });
  const { promise: opened, resolve: ready } = Promise.withResolvers();
  const { promise: paused, resolve: resume } = Promise.withResolvers();
  let spawned = 0;
  const server = createServer(socket => socket.once('data', () => socket.end(`${JSON.stringify({ result: { status: 'connected' } })}\n`)));
  t.after(() => new Promise(resolve => server.close(resolve)));
  globalThis.codexRemoteOpen = async log => { ready(); await paused; return log; };
  globalThis.codexRemoteSpawn = command => {
    assert.equal(command, join(bin, 'node'));
    spawned++;
    server.listen(p.socket);
    return Object.assign(new EventEmitter(), { unref() {} });
  };
  t.after(() => { delete globalThis.codexRemoteOpen; delete globalThis.codexRemoteSpawn; });
  const { start } = await loadDaemon(t, {
    'node:fs/promises': `export * from 'node:fs/promises'; import { open as realOpen } from 'node:fs/promises'; export const open = async (...args) => globalThis.codexRemoteOpen(await realOpen(...args));`,
    'node:child_process': `export { execFile } from 'node:child_process'; export const spawn = (...args) => globalThis.codexRemoteSpawn(...args);`,
  });
  const automatic = start({ auto: true });
  await opened;
  await setEnabled(false);
  resume();
  assert.equal(await automatic, undefined);
  assert.equal(spawned, 0, 'an automatic start must not spawn after stop');
  assert.equal((await start()).status, 'connected');
  assert.equal(spawned, 1, 'an explicit start is not conditional on the auto-start flag');
});

async function loadExtension(t, overrides = {}) {
  const daemon = [
    `export const codeVersion = ${overrides.codeVersion ?? "async () => 'loaded'"};`,
    `export const paths = ${overrides.paths ?? "() => ({ enabled: '/nonexistent' })"};`,
    `export const setEnabled = ${overrides.setEnabled ?? 'async () => {}'};`,
    `export const start = ${overrides.start ?? "async () => ({ status: 'connected', log: 'log' })"};`,
    `export const control = ${overrides.control ?? 'async () => {}'};`,
    overrides.extra ?? '',
  ].join('\n');
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const source = specifier === './src/daemon.mjs' ? daemon
        : specifier === '@earendil-works/pi-coding-agent' ? 'export const resizeImage = () => {}; export const buildSessionContext = () => {}; export const keyHint = (key, text) => key + " " + text;'
          : specifier === '@earendil-works/pi-tui' ? 'export class Loader { setMessage() {} stop() {} } export class Text {} export const truncateToWidth = text => text;' : undefined;
      return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : nextResolve(specifier, context);
    },
  });
  try { return (await import(`../index.ts?${t.name}`)).default; }
  finally { hooks.deregister(); }
}

function register(codexRemote) {
  const handlers = new Map();
  let command;
  codexRemote({ on: (name, handler) => handlers.set(name, [...handlers.get(name) ?? [], handler]), registerCommand: (_name, options) => { command = options; }, registerTool: () => {} });
  return { handlers, command: () => command };
}

test('Pi sessions start an enabled daemon, retire one running other code, and stop keeps it stopped', async t => {
  const dir = await temporary(t);
  const enabled = join(dir, 'enabled');
  const calls = globalThis.codexRemoteDaemonCalls = [];
  globalThis.codexRemoteDaemonVersion = 'loaded';
  t.after(() => { delete globalThis.codexRemoteDaemonCalls; delete globalThis.codexRemoteDaemonVersion; });
  const codexRemote = await loadExtension(t, {
    extra: `import { rmSync, writeFileSync } from 'node:fs';`,
    paths: `() => ({ enabled: ${JSON.stringify(enabled)} })`,
    setEnabled: `async on => on ? writeFileSync(${JSON.stringify(enabled)}, '') : rmSync(${JSON.stringify(enabled)}, { force: true })`,
    start: `async () => { globalThis.codexRemoteDaemonCalls.push('start'); return { status: 'connected', log: 'log', version: globalThis.codexRemoteDaemonVersion }; }`,
    control: `async (action, _paths, params) => { globalThis.codexRemoteDaemonCalls.push(params ? [action, params] : action); return { status: 'connected', log: 'log' }; }`,
  });
  const { handlers, command } = register(codexRemote);
  const ui = { notify() {}, setWidget() {}, setStatus() {} };
  const sessionManager = { getSessionFile: () => undefined, getSessionId: () => 'session' };
  const sessionStart = async (mode = 'rpc') => {
    calls.length = 0;
    for (const handler of handlers.get('session_start')) await handler({}, { mode, ui, sessionManager });
    await new Promise(resolve => setTimeout(resolve, 10));
    return [...calls];
  };
  assert.deepEqual(await sessionStart(), [], 'nothing starts before pairing or start');
  await command().handler('start', { mode: 'tui', ui });
  assert.deepEqual(await sessionStart(), ['start']);
  globalThis.codexRemoteDaemonVersion = 'earlier';
  assert.deepEqual(await sessionStart(), ['start', ['retire', { version: 'loaded' }]]);
  await command().handler('stop', { mode: 'tui', ui });
  assert.deepEqual(await sessionStart(), [], 'stop sticks');
});

test('model changes notify only an enabled running daemon and notification failure does not fail the switch', async t => {
  const dir = await temporary(t);
  const enabled = join(dir, 'enabled');
  const socket = join(dir, 'control.sock');
  const calls = globalThis.codexRemoteModelCalls = [];
  t.after(() => { delete globalThis.codexRemoteModelCalls; });
  const codexRemote = await loadExtension(t, {
    paths: `() => (${JSON.stringify({ enabled, socket })})`,
    start: `async () => { throw new Error('must not start a daemon'); }`,
    control: `async (...args) => { globalThis.codexRemoteModelCalls.push(args); throw new Error('daemon stopped'); }`,
  });
  const { handlers } = register(codexRemote);
  const changed = async () => {
    for (const handler of handlers.get('model_select')) await handler({}, { sessionManager: { getSessionId: () => 'session' } });
    await drain();
  };
  await writeFile(socket, '');
  await changed();
  assert.deepEqual(calls, [], 'a disabled daemon is not notified');
  await rm(socket);
  await writeFile(enabled, '');
  await changed();
  assert.deepEqual(calls, [], 'a stopped daemon is not started');
  await writeFile(socket, '');
  await changed();
  assert.deepEqual(calls, [['settingsChanged', { enabled, socket }, { sessionId: 'session' }]]);
});

test('a failed loaded-code version check is handled before a session starts and reports the original error', async t => {
  const dir = await temporary(t);
  const enabled = join(dir, 'enabled');
  await writeFile(enabled, '');
  const codexRemote = await loadExtension(t, {
    codeVersion: `async () => { throw new Error('git failed'); }`,
    paths: `() => ({ enabled: ${JSON.stringify(enabled)} })`,
    start: `async () => ({ version: 'daemon' })`,
  });
  await drain();
  const { handlers } = register(codexRemote);
  const notices = [];
  const ctx = { mode: 'tui', ui: { notify: (...args) => notices.push(args) }, sessionManager: { getSessionFile: () => undefined, getSessionId: () => 'session' } };
  for (const handler of handlers.get('session_start')) await handler({}, ctx);
  await drain();
  assert.deepEqual(notices, [['Codex Remote did not start: git failed', 'warning']]);
});

test('the pair screen closes when the code is used, when it expires, and on Esc or Enter', async t => {
  globalThis.codexRemotePairing = { claimed: false, expiresAt: new Date(Date.now() + 60000).toISOString() };
  t.after(() => { delete globalThis.codexRemotePairing; });
  const codexRemote = await loadExtension(t, {
    control: `async action => action === 'pair'
      ? { url: 'https://chatgpt.com/codex/pair?pairing_code=P', pairingCode: 'P', manualCode: 'M', expiresAt: globalThis.codexRemotePairing.expiresAt }
      : { claimed: globalThis.codexRemotePairing.claimed }`,
  });
  const { command } = register(codexRemote);
  const pair = async act => {
    const notices = [];
    let screen;
    const ui = {
      setWidget() {}, notify: (text, type) => notices.push([type, text]),
      custom: factory => new Promise(resolve => {
        screen = factory({}, {}, { matches: (data, id) => data === id }, resolve);
        act(screen);
      }).finally(() => screen.dispose()),
    };
    await command().handler('pair', { mode: 'tui', ui });
    return { lines: screen.render(200), notices };
  };
  const { lines } = await pair(screen => screen.handleInput('tui.select.cancel'));
  assert.ok(lines.includes(' Manual code: M'));
  assert.equal(lines.at(-1), ' (tui.select.cancel to close)');
  assert.deepEqual((await pair(screen => screen.handleInput('tui.select.confirm'))).notices, []);
  assert.deepEqual((await pair(() => { globalThis.codexRemotePairing.claimed = true; })).notices, [['info', 'Codex Remote paired']]);
  globalThis.codexRemotePairing = { claimed: false, expiresAt: new Date(Date.now() + 50).toISOString() };
  assert.deepEqual((await pair(() => {})).notices, [['warning', 'Pairing code expired. Run /codex-remote pair for a new one.']]);

  // Without a terminal, the link and the manual code.
  const notices = [];
  await command().handler('pair', { mode: 'rpc', hasUI: true, ui: { notify: (text, type) => notices.push([type, text]) } });
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0], 'info');
  assert.match(notices[0][1], /^Codex Remote · open on the phone to pair:\nhttps:\/\/chatgpt\.com\/codex\/pair\?pairing_code=P\nManual code: M\nExpires: /);
});

test('control lines keep a UTF-8 character split across chunks', () => {
  // Client and server read control lines through readLine; each write is one data event here.
  const line = JSON.stringify({ action: 'status', text: '会话 ✓' });
  const bytes = Buffer.from(`${line}\n`);
  const split = bytes.indexOf(Buffer.from('✓')) + 1;
  const stream = new PassThrough();
  const lines = [];
  readLine(stream, value => lines.push(value), 4096);
  stream.write(bytes.subarray(0, split));
  assert.deepEqual(lines, []);
  stream.write(bytes.subarray(split));
  assert.deepEqual(lines, [line]);
});

test('SIGTERM during handover stops the daemon without spawning a replacement', async t => {
  const { p } = await temporaryState(t);
  await setEnabled(true);
  const sigintBefore = new Set(process.listeners('SIGINT'));
  const sigtermBefore = new Set(process.listeners('SIGTERM'));

  for (const stage of ['close', 'openLog']) {
    const { promise: paused, resolve: entered } = Promise.withResolvers();
    const { promise: released, resolve: resume } = Promise.withResolvers();
    let spawned = 0;
    let version = 'v1';
    globalThis.codexRemoteHandoverTest = {
      onClose: async () => { if (stage === 'close') { entered(); await released; } },
      onOpen: async (path, handle) => {
        if (stage === 'openLog' && path === p.log) { entered(); await released; }
        return handle;
      },
      onSpawn: (_cmd, args = []) => {
        const child = Object.assign(new EventEmitter(), { unref() {} });
        if (args.includes('--check')) queueMicrotask(() => child.emit('exit', 0));
        else { spawned++; queueMicrotask(() => child.emit('error', new Error('unexpected respawn'))); }
        return child;
      },
      onExec: async (_cmd, args) => ({ stdout: args.includes('HEAD') ? `${version}\n` : '' }),
    };

    const { serving, control, stop } = await startServedDaemon(t, p, {
      './remote.mjs': `export const remotePaths = () => ({ state: ${JSON.stringify(p.state)} });
        export class Remote { status = 'connected'; pending = new Map(); pendingBytes = 0;
          async initialize() {} async enroll() {} run() { return Promise.resolve(); } async close() {} }`,
      './protocol.mjs': `export class Protocol { ready = Promise.resolve(); active = new Map(); steerSplits = new Map();
        async close() { await globalThis.codexRemoteHandoverTest.onClose(); } }`,
      'node:fs/promises': `export * from 'node:fs/promises'; import { open as realOpen } from 'node:fs/promises';
        export const open = async (path, ...rest) => globalThis.codexRemoteHandoverTest.onOpen(path, await realOpen(path, ...rest));`,
      'node:child_process': `export const execFile = Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: (...args) => globalThis.codexRemoteHandoverTest.onExec(...args) });
        export const spawn = (...args) => globalThis.codexRemoteHandoverTest.onSpawn(...args);`,
    }, stage);
    try {
      version = 'v2';
      const retired = await control('retire', p, { version: 'v2' });
      assert.equal(retired.retiring, true);
      await paused;
      const sigterm = process.listeners('SIGTERM').find(fn => !sigtermBefore.has(fn));
      assert.ok(sigterm, `serve registered a SIGTERM handler (${stage})`);
      sigterm();
      resume();
      await serving;
      assert.equal(spawned, 0, `SIGTERM during handover (${stage}) must prevent respawning`);
      assert.deepEqual(process.listeners('SIGINT').filter(fn => !sigintBefore.has(fn)), []);
      assert.deepEqual(process.listeners('SIGTERM').filter(fn => !sigtermBefore.has(fn)), []);
    } finally {
      resume();
      await stop();
      delete globalThis.codexRemoteHandoverTest;
    }
  }
});

test('explicit start wakes a running daemon while automatic start leaves its backoff intact', async t => {
  const { p } = await temporaryState(t);
  await mkdir(p.state, { recursive: true });
  const requests = [];
  const server = createServer(socket => {
    readLine(socket, line => {
      const request = JSON.parse(line);
      requests.push(request);
      socket.end(`${JSON.stringify({ result: { status: request.reconnect ? 'connecting' : 'disconnected' } })}\n`);
    }, 4096);
  });
  await new Promise(resolve => server.listen(p.socket, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const { start } = await import('../src/daemon.mjs');
  assert.equal((await start({ auto: true })).status, 'disconnected');
  assert.equal((await start()).status, 'connecting');
  assert.deepEqual(requests, [{ action: 'status' }, { reconnect: true, action: 'status' }]);
});

test('serve invokes remote.reconnect only for status requests with reconnect set', async t => {
  const { p } = await temporaryState(t);
  globalThis.codexRemoteReconnectCount = 0;
  const { start, stop } = await startServedDaemon(t, p, {
    './remote.mjs': `export const remotePaths = () => ({ state: ${JSON.stringify(p.state)} });
      export class Remote { status = 'disconnected'; error = 'refused'; pending = new Map(); pendingBytes = 0;
        async initialize() {} run() { return Promise.resolve(); } async close() {}
        reconnect() { globalThis.codexRemoteReconnectCount++; this.status = 'connecting'; this.error = undefined; } }`,
  });
  try {
    const autoResult = await start({ auto: true });
    assert.equal(autoResult.status, 'disconnected');
    assert.equal(globalThis.codexRemoteReconnectCount, 0);
    const explicitResult = await start();
    assert.equal(explicitResult.status, 'connecting');
    assert.equal(explicitResult.error, undefined);
    assert.equal(globalThis.codexRemoteReconnectCount, 1);
  } finally {
    await stop();
    delete globalThis.codexRemoteReconnectCount;
  }
});

test('serve starts remote.run before listening so initial status is never stopped', async t => {
  const { p } = await temporaryState(t);
  const { status, stop } = await startServedDaemon(t, p, {
    './remote.mjs': `export const remotePaths = () => ({ state: ${JSON.stringify(p.state)} });
      export class Remote { status = 'stopped'; pending = new Map(); pendingBytes = 0;
        async initialize() {} run() { this.status = 'connecting'; return Promise.resolve(); } async close() {} reconnect() {} }`,
  });
  try {
    assert.equal(status.status, 'connecting');
  } finally {
    await stop();
  }
});

test('control allows 180s for pair while keeping 35s for other commands', async t => {
  const dir = await temporary(t);
  const statePaths = { socket: join(dir, 'control.sock'), log: '/state/daemon.log' };
  const sockets = [];
  const server = createServer(socket => { sockets.push(socket); });
  await new Promise(resolve => server.listen(statePaths.socket, resolve));
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise(resolve => server.close(resolve));
  });

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { control } = await import('../src/daemon.mjs');
  const statusReq = control('status', statePaths);
  const pairReq = control('pair', statePaths);
  let pairSettled = false;
  pairReq.then(() => { pairSettled = true; }, () => { pairSettled = true; });

  t.mock.timers.tick(35000);
  await assert.rejects(statusReq, { message: 'Codex Remote did not respond in time. See /state/daemon.log' });
  await drain();
  assert.equal(pairSettled, false, 'pair must not time out at 35s');

  t.mock.timers.tick(144999);
  await drain();
  assert.equal(pairSettled, false, 'pair must not time out before 180s');

  t.mock.timers.tick(1);
  await assert.rejects(pairReq, { message: 'Codex Remote did not respond in time. See /state/daemon.log' });
});

test('a session says in its live-session record that it takes the App mark out, and stops saying so on reload', async t => {
  const dir = await temporary(t), before = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = dir;
  t.after(() => { if (before === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = before; });
  const { handlers } = register(await loadExtension(t));
  const sessionFile = join(dir, 's.jsonl');
  await writeFile(sessionFile, '');
  const ctx = { mode: 'tui', ui: { notify: () => {} }, sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => 'session' } };
  const record = async () => JSON.parse(await readFile(join(dir, 'pi/codex-remote/live-sessions', (await readdir(join(dir, 'pi/codex-remote/live-sessions')))[0]), 'utf8'));
  for (const handler of handlers.get('session_start')) await handler({}, ctx);
  assert.equal((await record()).via, 1);
  for (const handler of handlers.get('session_shutdown')) await handler({ reason: 'reload' }, ctx);
  assert.equal((await record()).via, undefined);
});

test('input typed in Pi, as an App message taken back from the queue and sent again, goes without the App mark', async t => {
  const { handlers } = register(await loadExtension(t));
  const [input] = handlers.get('input');
  const { SENTINEL } = await import('../src/via.mjs');
  assert.deepEqual(await input({ type: 'input', text: `taken back ${SENTINEL} and edited`, source: 'interactive' }, {}), { action: 'transform', text: 'taken back and edited', images: undefined });
  assert.equal(await input({ type: 'input', text: 'plain', source: 'interactive' }, {}), undefined);
});

test('/codex-remote without an action shows the status; status is not an action of its own', async t => {
  const codexRemote = await loadExtension(t, { control: `async action => action === 'status' ? { status: 'connected', log: 'log' } : {}` });
  const { command } = register(codexRemote);
  const notices = [];
  const ui = { notify: (text, type) => notices.push([type, text]), setWidget: () => {} };
  await command().handler('', { mode: 'rpc', hasUI: true, ui });
  await command().handler('status', { mode: 'rpc', hasUI: true, ui });
  assert.deepEqual(notices, [['info', 'Codex Remote: connected\nLog: log'], ['error', 'Usage: /codex-remote start|pair|stop']]);
  assert.deepEqual(command().getArgumentCompletions('').map(a => a.value), ['start', 'pair', 'stop']);
});

test('the model sees the App\'s messages in their tag on the request as Pi sends it, the rest as they are', async t => {
  const codexRemote = await loadExtension(t);
  const { handlers } = register(codexRemote);
  assert.equal(handlers.get('context'), undefined, 'a `context` change would fold Pi\'s system messages into the first');
  const [wrap] = handlers.get('context_with_system');
  const ctx = {};
  // The prompt, an App message, a system message in the middle (a prompt or tools changed), and another client's.
  const system = { role: 'system', content: 'prompt' }, patch = { role: 'system', content: 'tools changed' };
  const mine = { role: 'user', via: 'codex-remote', content: 'from the App' }, other = { role: 'user', content: 'from the terminal' };
  const messages = [system, mine, patch, other];
  const seen = (await wrap({ messages }, ctx)).messages;
  for (const [at, message] of [[0, system], [2, patch], [3, other]]) assert.strictEqual(seen[at], message, 'each where it was, as it was');
  assert.equal(seen[1].content, '<user-message via="codex-remote">\nfrom the App\n</user-message>');
  // With none of the App's, the messages Pi built.
  assert.equal(await wrap({ messages: [system, other] }, ctx), undefined);
});

test('a stopped daemon: stop and the status say so as news, pairing fails', async t => {
  const dir = await temporary(t);
  const enabled = join(dir, 'enabled');
  const stopped = `async () => { throw Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }); }`;
  const codexRemote = await loadExtension(t, {
    extra: `import { rmSync, writeFileSync } from 'node:fs';`,
    paths: `() => ({ enabled: ${JSON.stringify(enabled)} })`,
    setEnabled: `async on => on ? writeFileSync(${JSON.stringify(enabled)}, '') : rmSync(${JSON.stringify(enabled)}, { force: true })`,
    start: stopped, control: stopped,
  });
  const { command } = register(codexRemote);
  const notices = [];
  const ui = { notify: (...args) => notices.push(args), setWidget() {}, setStatus() {} };
  for (const action of ['stop', '', 'pair']) await command().handler(action, { mode: 'tui', ui, hasUI: true });
  assert.deepEqual(notices, [
    ['Codex Remote is already stopped.', 'info'],
    ['Codex Remote is stopped. Run /codex-remote start.', 'info'],
    ['Codex Remote is stopped. Run /codex-remote start.', 'error'],
  ]);
});

test('a daemon that did not start is said once, with its log', async t => {
  const dir = await temporary(t);
  const enabled = join(dir, 'enabled');
  await writeFile(enabled, '');
  const codexRemote = await loadExtension(t, {
    codeVersion: `async () => 'loaded'`,
    paths: `() => ({ enabled: ${JSON.stringify(enabled)} })`,
    start: `async () => { throw Object.assign(new Error('Codex Remote did not start. See /log'), { code: 'START_TIMEOUT' }); }`,
  });
  await drain();
  const { handlers } = register(codexRemote);
  const notices = [];
  const ctx = { mode: 'tui', ui: { notify: (...args) => notices.push(args) }, sessionManager: { getSessionFile: () => undefined, getSessionId: () => 'session' } };
  for (const handler of handlers.get('session_start')) await handler({}, ctx);
  await drain();
  assert.deepEqual(notices, [['Codex Remote did not start. See /log', 'warning']]);
});

test('a daemon that closes control without answering says so, with its log', async t => {
  const dir = await temporary(t);
  const statePaths = { socket: join(dir, 'control.sock'), log: '/state/daemon.log' };
  const server = createServer(socket => socket.once('data', () => socket.end()));
  await new Promise(resolve => server.listen(statePaths.socket, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { control } = await import('../src/daemon.mjs');
  await assert.rejects(control('status', statePaths), { message: 'Codex Remote closed without responding. See /state/daemon.log' });
});

test('a start by hand that times out says it once, as an error', async t => {
  const dir = await temporary(t);
  const enabled = join(dir, 'enabled');
  const codexRemote = await loadExtension(t, {
    extra: `import { writeFileSync } from 'node:fs';`,
    paths: `() => ({ enabled: ${JSON.stringify(enabled)} })`,
    setEnabled: `async () => writeFileSync(${JSON.stringify(enabled)}, '')`,
    start: `async () => { throw Object.assign(new Error('Codex Remote did not start. See /log'), { code: 'START_TIMEOUT' }); }`,
  });
  const { command } = register(codexRemote);
  const notices = [];
  await command().handler('start', { mode: 'tui', ui: { notify: (...args) => notices.push(args), setWidget() {}, setStatus() {} } });
  assert.deepEqual(notices, [['Codex Remote did not start. See /log', 'error']]);
});
