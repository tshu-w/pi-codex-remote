import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { invalid, invalidRequest } from '../codex.mjs';
import { sandboxCommand, sandboxFolder } from './sandbox.mjs';

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
// What of the daemon's environment a command gets: where and how a shell runs, never a value a tool may keep secrets in.
const inherited = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TERM|TMPDIR)$/;
const nonNeg = (v, n) => { if (v != null && (!Number.isSafeInteger(v) || v < 0)) throw invalid(`command/exec ${n} must be a non-negative integer.`); return v; };

function sandboxProfile({ sandboxPolicy, permissionProfile }) {
  if (sandboxPolicy != null && permissionProfile != null) throw invalid('`permissionProfile` cannot be combined with `sandboxPolicy`');
  if (permissionProfile != null) {
    if (permissionProfile !== ':read-only' && permissionProfile !== ':workspace') throw invalid('command/exec supports the :read-only and :workspace permission profiles.');
    return permissionProfile;
  }
  if (sandboxPolicy == null || sandboxPolicy.type === 'readOnly') {
    if (sandboxPolicy?.networkAccess) throw invalid('command/exec does not grant network access.');
    return ':read-only';
  }
  if (sandboxPolicy.type === 'workspaceWrite') {
    if (sandboxPolicy.networkAccess || sandboxPolicy.writableRoots?.length) throw invalid('command/exec workspaceWrite supports only the working directory, without network access.');
    return ':workspace';
  }
  throw invalid('command/exec requires a readOnly or workspaceWrite sandbox; unsandboxed commands are not supported.');
}

export const execHandlers = {
  async 'command/exec'(params, emit) {
    const { command, processId, tty, streamStdin, streamStdoutStderr, disableOutputCap, disableTimeout } = params;
    // A program named `NAME=value` would be taken for a variable by env(1), which starts it in the sandbox.
    if (!Array.isArray(command) || !command.length || !command.every(p => typeof p === 'string' && !p.includes('\0')) || !command[0] || command[0].includes('=')) throw invalid('command must be a non-empty string array.');
    if (params.env != null && (typeof params.env !== 'object' || Array.isArray(params.env) || Object.entries(params.env).some(([k, v]) => !envName.test(k) || (v != null && (typeof v !== 'string' || v.includes('\0')))))) throw invalid('env must map variable names to strings or null.');
    if (tty || params.size != null) throw invalid('command/exec PTY mode is not supported.');
    if ((streamStdin || streamStdoutStderr) && typeof processId !== 'string') throw invalid('command/exec streaming requires a client-supplied processId');
    if (disableOutputCap && params.outputBytesCap != null) throw invalid('command/exec cannot set both outputBytesCap and disableOutputCap');
    if (disableTimeout && params.timeoutMs != null) throw invalid('command/exec cannot set both timeoutMs and disableTimeout');
    const cap = disableOutputCap ? Infinity : nonNeg(params.outputBytesCap, 'outputBytesCap') ?? 1024 * 1024;
    const timeoutMs = disableTimeout ? null : nonNeg(params.timeoutMs, 'timeoutMs') ?? 10_000;
    const profile = sandboxProfile(params);
    const processes = this.execProcesses.get(emit) ?? new Map();
    if (processId != null && processes.has(processId)) throw invalid(`command/exec processId ${JSON.stringify(processId)} is already running`);
    // Its ID taken at once, as its input may follow before it starts: write and terminate wait for it.
    let started;
    const entry = { streamStdin, kill: () => {}, started: new Promise(resolve => { started = resolve; }) }, key = processId ?? Symbol();
    processes.set(key, entry);
    this.execProcesses.set(emit, processes);
    const drop = () => { if (processes.get(key) === entry) processes.delete(key); if (!processes.size && this.execProcesses.get(emit) === processes) this.execProcesses.delete(emit); };
    let run, child, timer;
    try {
      // Where spawn runs too, as the file layer answers for it: never Codex Remote's state nor where credentials are kept.
      const cwd = await sandboxFolder(this, emit, resolve(this.cwd, params.cwd ?? '.'));
      if (!cwd) throw invalidRequest('command/exec cwd must be a folder Codex Remote may run commands in.');
      // The command's environment: of the daemon's, only what says where and how a shell runs, and the App's; Codex gets none of it.
      const env = Object.assign(Object.create(null), Object.fromEntries(Object.entries(process.env).filter(([k]) => inherited.test(k))));
      for (const [k, v] of Object.entries(params.env ?? {})) v == null ? delete env[k] : (env[k] = v);
      run = await sandboxCommand(this.stateDir, { cwd, command, env, write: profile === ':workspace' });
      if (run?.cwdRefused) throw invalidRequest('command/exec cwd must be a folder Codex Remote may run commands in.');
      // Nor without the sandbox, nor for a connection gone, or a daemon closing, while it was set up.
      if (!run || this.queueClosing || this.spawnGone.has(emit) || this.execProcesses.get(emit) !== processes || processes.get(key) !== entry) throw invalidRequest('command/exec could not start.');
      child = spawn(run.program, run.args, { ...run.options, detached: true, stdio: [streamStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (e) { drop(); started(); throw e.code ? e : invalidRequest('command/exec could not start.'); }
    child.stdin?.on('error', () => {});
    // Its group, only while its leader runs, so that the number is surely still its.
    let exited = false;
    // Once it has exited, what it left holding its output has a moment to finish, and no more: its output then closes.
    // And what it left in its group ends with it, as its leader exits: the group is still surely its, as process/spawn does.
    child.once('exit', () => {
      kill();
      exited = true;
      // Its time ran while it ran; what is left is its output's drain.
      clearTimeout(timer);
      setTimeout(() => { for (const io of [child.stdin, child.stdout, child.stderr]) io?.destroy(); }, 1000).unref();
    });
    const kill = () => { if (!exited && child.pid > 1) try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    Object.assign(entry, { child, kill });
    started();
    const collect = stream => {
      const chunks = []; let size = 0;
      child[stream].on('data', chunk => {
        if (size >= cap) return;
        const kept = chunk.subarray(0, cap - size); size += kept.length;
        streamStdoutStderr ? this.emitDirect(emit, 'command/exec/outputDelta', { processId, stream, deltaBase64: kept.toString('base64'), capReached: size >= cap }) : chunks.push(kept);
      });
      return () => Buffer.concat(chunks).toString('utf8');
    };
    const stdout = collect('stdout'), stderr = collect('stderr');
    let timedOut = false;
    timer = timeoutMs == null ? null : setTimeout(() => { if (!exited) { timedOut = true; kill(); } }, timeoutMs);
    try {
      const [code, signal] = await new Promise((done, fail) => { child.once('error', fail); child.once('close', (c, s) => done([c, s])); });
      return { exitCode: timedOut ? 124 : code ?? 128 + (constants.signals[signal] ?? 0), stdout: stdout(), stderr: stderr() };
    } finally {
      clearTimeout(timer);
      drop();
    }
  },
  async 'command/exec/write'({ processId, deltaBase64, closeStdin }, emit) {
    if (deltaBase64 == null && !closeStdin) throw invalid('command/exec/write requires deltaBase64 or closeStdin');
    const e = this.execProcesses.get(emit)?.get(processId);
    if (!e) throw invalid(`command/exec ${JSON.stringify(processId)} is no longer running`);
    await e.started;
    if (!e.child) throw invalid(`command/exec ${JSON.stringify(processId)} is no longer running`);
    if (!e.streamStdin) throw invalid('stdin streaming is not enabled for this command/exec');
    if (e.child.stdin.destroyed || e.child.stdin.writableEnded) throw invalid('stdin is already closed');
    if (deltaBase64) await new Promise((done, fail) => e.child.stdin.write(Buffer.from(deltaBase64, 'base64'), err => err ? fail(err) : done()));
    if (closeStdin) e.child.stdin.end();
    return {};
  },
  async 'command/exec/terminate'({ processId }, emit) {
    const e = this.execProcesses.get(emit)?.get(processId);
    if (!e) throw invalid(`command/exec ${JSON.stringify(processId)} is no longer running`);
    await e.started;
    e.kill();
    return {};
  },
};
