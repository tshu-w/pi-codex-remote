import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { invalid } from '../codex.mjs';

const secretName = /KEY|SECRET|TOKEN/i;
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
    if (!Array.isArray(command) || !command.length || !command.every(p => typeof p === 'string')) throw invalid('command must be a non-empty string array.');
    if (tty || params.size != null) throw invalid('command/exec PTY mode is not supported.');
    if ((streamStdin || streamStdoutStderr) && typeof processId !== 'string') throw invalid('command/exec streaming requires a client-supplied processId');
    if (disableOutputCap && params.outputBytesCap != null) throw invalid('command/exec cannot set both outputBytesCap and disableOutputCap');
    if (disableTimeout && params.timeoutMs != null) throw invalid('command/exec cannot set both timeoutMs and disableTimeout');
    const cap = disableOutputCap ? Infinity : nonNeg(params.outputBytesCap, 'outputBytesCap') ?? 1024 * 1024;
    const timeoutMs = disableTimeout ? null : nonNeg(params.timeoutMs, 'timeoutMs') ?? 10_000;
    const profile = sandboxProfile(params), cwd = resolve(this.cwd, params.cwd ?? '.');
    const processes = this.execProcesses.get(emit) ?? new Map();
    if (processId != null && processes.has(processId)) throw invalid(`command/exec processId ${JSON.stringify(processId)} is already running`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !secretName.test(k)));
    for (const [k, v] of Object.entries(params.env ?? {})) v == null ? delete env[k] : (env[k] = v);
    const child = spawn('codex', ['sandbox', '-P', profile, '-C', cwd, '--', ...command], { cwd, env, detached: true, stdio: [streamStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    child.stdin?.on('error', () => {});
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    const entry = { child, kill, streamStdin }, key = processId ?? Symbol();
    processes.set(key, entry);
    this.execProcesses.set(emit, processes);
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
    const timer = timeoutMs == null ? null : setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    try {
      const [code, signal] = await new Promise((done, fail) => { child.once('error', fail); child.once('close', (c, s) => done([c, s])); });
      return { exitCode: timedOut ? 124 : code ?? 128 + (constants.signals[signal] ?? 0), stdout: stdout(), stderr: stderr() };
    } finally {
      clearTimeout(timer);
      if (processes.get(key) === entry) processes.delete(key);
      if (!processes.size && this.execProcesses.get(emit) === processes) this.execProcesses.delete(emit);
    }
  },
  async 'command/exec/write'({ processId, deltaBase64, closeStdin }, emit) {
    if (deltaBase64 == null && !closeStdin) throw invalid('command/exec/write requires deltaBase64 or closeStdin');
    const e = this.execProcesses.get(emit)?.get(processId);
    if (!e) throw invalid(`command/exec ${JSON.stringify(processId)} is no longer running`);
    if (!e.streamStdin) throw invalid('stdin streaming is not enabled for this command/exec');
    if (e.child.stdin.destroyed || e.child.stdin.writableEnded) throw invalid('stdin is already closed');
    if (deltaBase64) await new Promise((done, fail) => e.child.stdin.write(Buffer.from(deltaBase64, 'base64'), err => err ? fail(err) : done()));
    if (closeStdin) e.child.stdin.end();
    return {};
  },
  async 'command/exec/terminate'({ processId }, emit) {
    const e = this.execProcesses.get(emit)?.get(processId);
    if (!e) throw invalid(`command/exec ${JSON.stringify(processId)} is no longer running`);
    e.kill();
    return {};
  },
};
