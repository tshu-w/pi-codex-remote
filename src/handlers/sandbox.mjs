// The sandbox the App's commands run in (`process/spawn`, `command/exec`): Codex's own Seatbelt policies, from
// permission profiles of ours in a Codex home of ours, so that the user's Codex configuration stays as it is. Commands read
// the disk as the file layer does, except the credential files it refuses and Codex Remote's own state, and reach no
// network; they write nothing, or, asked for `:workspace`, only where it lets them, never those places either.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { remotePaths } from '../remote.mjs';
import { credentialNames, filesHandlers } from './files.mjs';

export const SANDBOX_PROFILE = 'codex-remote-spawn', SANDBOX_WRITE_PROFILE = 'codex-remote-exec-write';

// A letter in either case, as the file layer matches names.
const anyCase = s => s.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`);
// The names the file layer refuses, wherever they are. A rule on a name covers the entry itself; what is inside a
// folder so named takes `/**` after it.
const credentials = [...credentialNames.folders, ...credentialNames.files, ...credentialNames.paths]
  .flatMap(name => [`/**/${anyCase(name)}`, `/**/${anyCase(name)}/**`]);

const toml = s => `"${s.replace(/["\\]/g, '\\$&')}"`;
// Codex reads a rule's path with these as a pattern; a path with one is not the folder it names.
const literal = path => !/[*?[\]{}]/.test(path);

/**
 * The profiles' configuration, as Codex reads it: one that writes nothing, and one that writes as `:workspace` does, except
 * where the launcher starts Codex from (`launch`: files, and folders with all they hold), which it only reads. Without
 * that profile when a place of the launcher cannot be named as a rule.
 */
export function sandboxConfig({ stateDir, launch = { files: [], folders: [] }, secrets = [] }) {
  if (![stateDir, ...secrets].every(literal)) throw new Error('A sandbox path has a pattern character.');
  const profile = (name, base, extra = []) => [
    `[permissions.${name}]`,
    `extends = "${base}"`,
    `[permissions.${name}.filesystem]`,
    '":root" = "read"',
    ...extra,
    `${toml(stateDir)} = "deny"`,
    ...secrets.map(f => `${toml(f)} = "deny"`),
    ...credentials.map(c => `${toml(c)} = "deny"`),
  ];
  const writes = [...launch.files, ...launch.folders].every(literal);
  const readOnly = [...launch.files.map(f => `${toml(f)} = "read"`), ...launch.folders.flatMap(d => [`${toml(d)} = "read"`, `${toml(`${d === '/' ? '' : d}/**`)} = "read"`])];
  return [`default_permissions = ${toml(SANDBOX_PROFILE)}`, ...profile(SANDBOX_PROFILE, ':read-only'),
    ...(writes ? profile(SANDBOX_WRITE_PROFILE, ':workspace', readOnly) : []), ''].join('\n');
}

// Per state directory and places of the launcher, the Codex home its profiles are in, written once.
const homes = new Map();

/**
 * The Codex home the sandbox reads its profiles from: in Codex Remote's state, which no command may read; one for each set
 * of places the launcher starts from, as an update of Codex moves them. `{ home, writes }`: whether it has the profile
 * that writes.
 */
export function sandboxHome(stateDir, launch, secrets = []) {
  const key = JSON.stringify([stateDir, launch, secrets]);
  if (!homes.has(key)) {
    const making = (async () => {
      const state = await realpath(stateDir), config = sandboxConfig({ stateDir: state, launch, secrets });
      const home = join(state, 'spawn-sandbox', createHash('sha256').update(config).digest('hex').slice(0, 16));
      await mkdir(home, { recursive: true, mode: 0o700 });
      await writeFile(join(home, 'config.toml'), config, { mode: 0o600 });
      return { home, writes: config.includes(`[permissions.${SANDBOX_WRITE_PROFILE}]`) };
    })();
    homes.set(key, making);
    making.catch(() => homes.delete(key));
  }
  return homes.get(key);
}

/**
 * The folder a command of the App's may run in, at its real place: one the file layer answers for, outside Codex Remote's
 * state, the attachment cache, and the previews, and not where credentials are kept; otherwise undefined.
 */
export async function sandboxFolder(protocol, emit, path) {
  const state = await realpath(protocol.stateDir).catch(() => protocol.stateDir);
  const folder = async p => !protocol.attachments.owns(p, emit) && !protocol.previews.contains(p)
    && (await filesHandlers['fs/getMetadata'].call(protocol, { path: p }, emit).catch(() => undefined))?.isDirectory === true;
  const cwd = await folder(path) ? await realpath(path).catch(() => undefined) : undefined;
  return cwd && await folder(cwd) && cwd !== state && !cwd.startsWith(`${state}/`) ? cwd : undefined;
}

// Codex, where the daemon's own PATH finds it now (an update may move it).
async function codexProgram() {
  for (const f of (process.env.PATH ?? '').split(':').filter(d => isAbsolute(d)).map(d => join(d, 'codex'))) {
    if (await access(f, constants.X_OK).then(() => stat(f), () => undefined).then(s => s?.isFile(), () => false)) return f;
  }
}

// Where a program is installed: the node_modules it is in, as an npm install runs a script whose binary is another package
// of it; the version of a Homebrew formula or cask, with what it loads; or else its own folder.
const installRoot = real => {
  const parts = real.split('/'), modules = parts.lastIndexOf('node_modules');
  if (modules > 0) return parts.slice(0, modules + 1).join('/');
  const brew = /^(.*\/(?:Cellar|Caskroom)\/[^/]+\/[^/]+)\//.exec(real);
  return brew ? brew[1] : dirname(real);
};
// The interpreter a script names on its first line, by path or through env(1) on the daemon's PATH.
async function interpreterOf(real) {
  let head = '';
  const handle = await open(real, 'r').catch(() => undefined);
  if (handle) try { const buf = Buffer.alloc(256); head = buf.subarray(0, (await handle.read(buf, 0, 256, 0)).bytesRead).toString('latin1'); } finally { await handle.close(); }
  const m = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(head);
  if (!m) return;
  if (!/\/env$/.test(m[1])) return m[1];
  for (const d of (process.env.PATH ?? '').split(':').filter(d => isAbsolute(d))) {
    const f = join(d, m[2] ?? '');
    if (m[2] && await access(f, constants.X_OK).then(() => true, () => false)) return f;
  }
}

const system = p => /^\/(bin|sbin|usr\/(bin|sbin|lib|libexec)|System)(\/|$)/.test(p);

/**
 * Where the launcher starts Codex from, by name and by real place: the files it runs (Codex, and the interpreter its script
 * names, unless the system's, which no user can change), and the folders whose files it may load (where those are
 * installed, Homebrew's formulas and casks, each folder of the daemon's PATH, and the cache a launcher may run Codex from).
 */
async function launchPlaces(program) {
  const real = await realpath(program).catch(() => program);
  let interpreter = await interpreterOf(real), interpreterReal = interpreter && await realpath(interpreter).catch(() => interpreter);
  if (interpreterReal && system(interpreterReal)) interpreter = interpreterReal = undefined;
  const files = [program, real, ...(interpreter ? [interpreter, interpreterReal] : [])];
  // Homebrew's formulas and casks too, as a launcher may copy Codex from one into its cache; one that cannot be checked
  // is kept, and counts as a place.
  const brew = (await Promise.all(['/opt/homebrew', '/usr/local'].flatMap(p => ['Cellar', 'Caskroom'].map(d => join(p, d)))
    .map(async d => (await stat(d).then(i => i.isDirectory(), e => !['ENOENT', 'ENOTDIR'].includes(e.code))) ? d : undefined))).filter(Boolean);
  const folders = [installRoot(real), ...(interpreter ? [installRoot(interpreterReal)] : []), ...brew,
    ...(process.env.PATH ?? '').split(':').filter(d => isAbsolute(d)), process.env.XDG_CACHE_HOME || join(process.env.HOME ?? '/', '.cache')];
  const both = async list => [...new Set((await Promise.all(list.map(async p => [p.replace(/\/+$/, '') || '/', await realpath(p).catch(() => p)]))).flat())].sort();
  return { files: await both(files), folders: await both(folders) };
}

/**
 * Whether a folder is, or lies inside, one of the launcher's places: by name, and by identity, as one folder may have more
 * than one name (an APFS firmlink). A place that is not there is none; one that cannot be checked, or a folder on the way
 * that cannot be, counts as inside.
 */
export async function insideLaunch(cwd, places) {
  if (places.some(place => cwd === place || cwd.startsWith(place === '/' ? '/' : `${place}/`))) return true;
  const found = await Promise.all(places.map(p => stat(p, { bigint: true }).catch(e => ['ENOENT', 'ENOTDIR'].includes(e.code) ? null : undefined)));
  if (found.includes(undefined)) return true;
  const ids = new Set(found.filter(Boolean).map(i => `${i.dev}:${i.ino}`));
  for (let d = cwd; ; d = dirname(d)) {
    const info = await stat(d, { bigint: true }).catch(() => undefined);
    if (!info || ids.has(`${info.dev}:${info.ino}`)) return true;
    if (d === dirname(d)) return false;
  }
}

/**
 * How to run a command in the sandbox, in `cwd` (from sandboxFolder): Codex by its full path, from our Codex home, with an
 * environment of ours alone, as it starts before the sandbox does; `env` reaches only the command, inside it. Undefined
 * when Codex or the profiles are not there to run it with: then nothing runs. `{ cwdRefused }` for a command that writes in
 * a folder the launcher starts Codex from, or one inside it, where its own folder's write would come before their reads.
 */
export async function sandboxCommand(stateDir, { cwd, command, env, write = false }) {
  const program = await codexProgram();
  if (!program) return;
  // A command that writes may write where `:workspace` lets it, but only read where the launcher starts Codex from.
  // The Codex login Codex Remote reads, by name and where its name leads, whatever that is called.
  const auth = remotePaths().auth, secrets = [...new Set([auth, await realpath(auth).catch(() => auth)])].sort();
  const launch = await launchPlaces(program);
  if (write && await insideLaunch(cwd, [...launch.files, ...launch.folders])) return { cwdRefused: true };
  const made = await sandboxHome(stateDir, launch, secrets).catch(() => undefined);
  if (!made || (write && !made.writes)) return;
  const { home } = made;
  const launcher = { PATH: (process.env.PATH ?? '').split(':').filter(d => isAbsolute(d)).join(':'), HOME: process.env.HOME ?? '/', CODEX_HOME: home };
  // Its own temporary folder, which :workspace lets commands write in, as it did when Codex got the daemon's environment.
  for (const k of ['XDG_CACHE_HOME', 'TMPDIR']) if (process.env[k]) launcher[k] = process.env[k];
  const args = ['sandbox', '-P', write ? SANDBOX_WRITE_PROFILE : SANDBOX_PROFILE, '-C', cwd, '--', '/usr/bin/env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...command];
  return { program, args, options: { cwd: home, env: launcher } };
}

// How a stop ends a process and what it started: its process group. Tests record it instead.
export const processControl = { kill: (pid, signal) => process.kill(pid, signal) };
