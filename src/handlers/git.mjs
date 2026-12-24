// Read-only git for the App's Git panel (`process/spawn`): only the subcommands and options it reads with, each option
// spelled out in full as the App spells it, run in a macOS sandbox of its own (no program but git, no writes, no network,
// no credential files) in a folder the file layer answers for, with an environment of our own.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

// Settings the App puts before every subcommand; any other `-c` is refused.
const appSettings = new Set([
  'safe.bareRepository=explicit', 'core.hooksPath=/dev/null', 'core.fsmonitor=', 'core.splitIndex=false',
  'core.ignoreCase=false', 'attr.tree=', 'core.filesRefLockTimeout=0', 'core.packedRefsTimeout=0',
]);
// Ours, after the App's: no hook, monitor, pager, transport, password prompt, or signature program runs.
const forced = [
  'core.hooksPath=/dev/null', 'core.fsmonitor=', 'core.pager=cat', 'core.askPass=false', 'core.sshCommand=false',
  'protocol.allow=never', 'protocol.file.allow=never', 'protocol.ext.allow=never', 'protocol.ssh.allow=never',
  'protocol.git.allow=never', 'protocol.http.allow=never', 'protocol.https.allow=never',
  'log.showSignature=false', 'gpg.program=false', 'gpg.ssh.program=false', 'gpg.x509.program=false',
  'diff.ignoreSubmodules=all', 'status.submoduleSummary=false', 'submodule.recurse=false',
].flatMap(s => ['-c', s]);

const nat = /^\d{1,6}$/;
// A format the App passes; signature placeholders (%G…) would run a signature program.
const format = v => !/%G/.test(v);
const sub = v => ['all', 'none', 'dirty', 'untracked'].includes(v);

/**
 * Per subcommand, its options exactly as the App passes them: `flags` alone, `values` as `--name=<value>` with a check
 * of the value, `takes` followed by one argument; `positional` checks what is not an option. Paths follow `--`.
 */
const specs = {
  status: { flags: ['--renames', '--no-renames', '-z', '--branch', '--no-ahead-behind'], values: { '--porcelain': v => v === 'v1' || v === 'v2', '--untracked-files': v => ['normal', 'all', 'no'].includes(v), '--ignored': v => v === 'matching', '--ignore-submodules': sub }, positional: 0 },
  'rev-parse': { flags: ['--show-toplevel', '--git-dir', '--shared-index-path', '--verify', '--quiet', '-q', '--git-common-dir', '--absolute-git-dir', '--is-inside-work-tree', '--show-prefix', '--abbrev-ref', '--symbolic-full-name', '--short'], values: { '--path-format': v => v === 'absolute' || v === 'relative' }, takes: ['--git-path', '--resolve-git-dir'], positional: 8 },
  'rev-list': { flags: ['--left-right', '--count', '--no-walk', '--no-commit-header', '--objects', '--no-object-names', '--first-parent', '--reverse'], values: { '--format': format, '--max-count': v => nat.test(v) }, positional: 8 },
  'merge-base': { flags: ['--is-ancestor', '--all'], positional: 4 },
  'for-each-ref': { flags: [], values: { '--format': format, '--count': v => nat.test(v), '--sort': v => /^-?[a-z:()]+$/.test(v) }, positional: 64 },
  'show-ref': { flags: ['--verify', '--quiet', '-q', '--hash', '--heads', '--tags'], positional: 8 },
  'symbolic-ref': { flags: ['--quiet', '-q', '--short'], positional: 1, exact: true },
  'cat-file': { flags: ['-e', '-t', '-s', '-p', '-z', '--batch', '--batch-check', '--batch-all-objects', '--unordered', '--buffer'], values: { '--batch': format, '--batch-check': format }, positional: 2, types: true },
  'ls-files': { flags: ['--others', '--directory', '--no-empty-directory', '--sparse', '-z', '--exclude-standard', '--cached', '--ignored', '--deleted', '--modified', '--stage'], values: { '--exclude': v => !v.startsWith('/'), '--exclude-from': () => true }, positional: 0 },
  config: { flags: ['--null', '-z', '--fixed-value', '--get', '--get-all'], values: { '--type': v => v === 'bool' || v === 'int' || v === 'path' }, positional: 2, config: true },
  remote: { flags: ['-v', '--verbose'], positional: 2, remote: true },
  worktree: { flags: ['--porcelain', '-z'], positional: 1, worktree: true },
  'check-ignore': { flags: ['--quiet', '-q', '-z', '--stdin', '--no-index', '-v', '--verbose', '-n', '--non-matching'], positional: 0 },
  diff: { flags: ['--no-ext-diff', '--no-textconv', '--cached', '--staged', '--quiet', '--exit-code', '--name-only', '--name-status', '--no-renames', '--raw', '--no-abbrev', '-z', '--numstat', '--shortstat', '--stat', '--binary', '--full-index', '--patch', '-p', '--find-renames', '-M'], values: { '--color': v => v === 'never', '--src-prefix': v => v === 'a/', '--dst-prefix': v => v === 'b/', '--diff-filter': v => /^[ACDMRTUXB*]+$/i.test(v), '--ignore-submodules': sub, '--unified': v => nat.test(v), '--find-renames': v => /^\d{1,3}%?$/.test(v) }, positional: 2 },
  log: { flags: ['--no-show-signature', '--no-merges', '--first-parent', '--reverse', '-1'], values: { '--max-count': v => nat.test(v), '--format': format, '--pretty': format }, positional: 4 },
  show: { flags: [], positional: 1, show: true },
  'ls-tree': { flags: ['-r', '--name-only', '-z', '-t'], positional: 1 },
  'diff-tree': { flags: ['--raw', '-z', '-r', '-t', '--no-abbrev', '--no-renames', '--no-commit-id', '--root'], positional: 2 },
  'diff-index': { flags: ['--cached', '--quiet'], values: { '--ignore-submodules': sub }, positional: 1 },
  blame: { flags: ['--incremental', '--no-textconv', '--porcelain', '--line-porcelain'], positional: 0 },
  var: { flags: [], positional: 1, var: true },
};
// Subcommands whose output can come through a diff driver or text conversion, and those that look into submodules.
const diffing = new Set(['diff', 'log', 'show', 'diff-tree', 'diff-index']);
const submodules = new Set(['status', 'diff', 'diff-index']);

/** Whether the arguments of a subcommand are only the App's options, in full, and what it reads. */
function fits(name, rest) {
  const spec = specs[name], flags = new Set(spec.flags), values = spec.values ?? {}, takes = new Set(spec.takes ?? []);
  const dashdash = rest.indexOf('--'), before = dashdash < 0 ? rest : rest.slice(0, dashdash), paths = dashdash < 0 ? [] : rest.slice(dashdash + 1);
  const positional = [];
  for (let i = 0; i < before.length; i++) {
    const a = before[i];
    // A revision, never a path to a file elsewhere, which would have git compare files instead.
    if (!a.startsWith('-')) { if (/^[/.~]/.test(a)) return false; positional.push(a); continue; }
    if (flags.has(a)) continue;
    if (takes.has(a)) { if (i + 1 >= before.length || before[i + 1].startsWith('-')) return false; i++; continue; }
    const eq = a.indexOf('=');
    if (eq > 0 && Object.hasOwn(values, a.slice(0, eq)) && values[a.slice(0, eq)](a.slice(eq + 1))) continue;
    // Counts as `-<n>`, as the App's `log -1`.
    if (name === 'log' && /^-\d{1,6}$/.test(a)) continue;
    return false;
  }
  if (positional.length > spec.positional || (spec.exact && positional.length !== spec.positional)) return false;
  if (spec.types && positional.length === 2 && !['blob', 'commit', 'tree', 'tag'].includes(positional[0])) return false;
  if (spec.config && (before.filter(a => a === '--get' || a === '--get-all').length !== 1 || positional.length < 1)) return false;
  if (spec.remote && !(positional.length === 0 || (positional[0] === 'get-url' && positional.length + paths.length === 2))) return false;
  if (spec.worktree && positional[0] !== 'list') return false;
  if (spec.show && !(positional.length === 1 && /^[^:]*:./s.test(positional[0]) && paths.length === 0)) return false;
  if (spec.var && !['GIT_CONFIG_SYSTEM', 'GIT_ATTR_GLOBAL', 'GIT_ATTR_SYSTEM'].includes(positional[0])) return false;
  if (paths.some(p => p.startsWith('/'))) return false;
  return true;
}

/**
 * The git a spawn asks for, as `{ sub, args }` with our settings in place, or `{ miss }` naming what does not fit.
 * `command` is the App's argv: `git`, then only `-c <setting>` pairs of its own, then the subcommand.
 */
export function gitOf(command) {
  let i = 1;
  const settings = [];
  while (command[i] === '-c') {
    if (!appSettings.has(command[i + 1])) return { miss: 'git-config' };
    settings.push('-c', command[i + 1]); i += 2;
  }
  const name = command[i], rest = command.slice(i + 1);
  if (!Object.hasOwn(specs, name)) return { miss: 'git-subcommand' };
  if (!fits(name, rest)) return { miss: 'git-option' };
  const guard = diffing.has(name) ? ['--no-ext-diff', '--no-textconv'] : name === 'blame' ? ['--no-textconv'] : [];
  // Submodules stay out: their own settings are not ours.
  const args = submodules.has(name) ? rest.map(a => a.startsWith('--ignore-submodules=') ? '--ignore-submodules=all' : a) : rest;
  const dd = args.indexOf('--'), ignore = submodules.has(name) && !args.includes('--ignore-submodules=all') ? ['--ignore-submodules=all'] : [];
  const tail = dd < 0 ? [...args, ...ignore] : [...args.slice(0, dd), ...ignore, ...args.slice(dd)];
  return { sub: name, args: [...settings, ...forced, name, ...guard, ...tail] };
}

// The App's own probe for git, run as written.
export const GIT_PROBE = 'git="$(command -v git)" || exit 127; git_dir="$(CDPATH= cd "${git%/*}" 2>/dev/null && pwd -P)" || exit 127; git="$git_dir/${git##*/}"; if test "$(uname -s)" = Darwin && test "$git" = /usr/bin/git; then /usr/bin/xcode-select -p >/dev/null 2>&1 || exit 127; fi; exec "$git" --version';

// What the App sets; anything else in its env is refused. Values that would name a file or a program are not among them.
const appEnv = {
  LC_MESSAGES: v => v === 'C', LANGUAGE: v => v === 'C', LC_ALL: v => v === 'C',
  GIT_TERMINAL_PROMPT: v => v === '0', GIT_OPTIONAL_LOCKS: v => v === '0', GIT_NO_LAZY_FETCH: v => v === '1',
  GIT_LITERAL_PATHSPECS: v => v === '0' || v === '1', GIT_ICASE_PATHSPECS: v => v === '0' || v === '1',
  GIT_NO_REPLACE_OBJECTS: v => v === '1', GIT_TRACE2_EVENT: v => v === '2', GIT_TRACE2_EVENT_NESTING: v => /^\d{1,2}$/.test(v),
};

/** The environment git runs with: ours (PATH, HOME, no prompts, optional locks, or lazy fetches), plus the App's of the above. */
export function gitEnv(env) {
  const out = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/' };
  for (const [k, v] of Object.entries(env ?? {})) {
    if (k === 'PATH' || v === null) continue;
    if (!Object.hasOwn(appEnv, k) || !appEnv[k](v)) return;
    out[k] = v;
  }
  return { ...out, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
}

/**
 * Settings that turn every filter driver the folder's config names into a plain copy, so that no clean, smudge, or process
 * filter runs while git reads the working tree. Undefined when a driver's name could not be passed as a setting.
 */
export function filterOverrides(listing) {
  const drivers = new Set();
  for (const name of listing.split('\0').filter(Boolean)) {
    const m = /^filter\.(.+)\.[a-z]+$/s.exec(name);
    if (!m) return;
    if (/[=\x00-\x1f]/.test(m[1])) return;
    drivers.add(m[1]);
  }
  return [...drivers].flatMap(d => ['-c', `filter.${d}.clean=`, '-c', `filter.${d}.smudge=`, '-c', `filter.${d}.process=`, '-c', `filter.${d}.required=false`]);
}

export const FORCED = forced;

const sbpl = s => `"${s.replace(/["\\]/g, '\\$&')}"`;
// A letter of a pattern in either case, as the file layer matches names.
const anyCase = s => s.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`);
const mine = info => (info.uid === 0 || info.uid === process.getuid?.()) && !(info.mode & 0o022);

// Where git may be, in this order: installs whose owner is root or this user alone.
const gitCandidates = ['/Library/Developer/CommandLineTools/usr/bin/git', '/Applications/Xcode.app/Contents/Developer/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'];
let located;

/**
 * The git binary to run, as `{ git, prefix }`: the first of a fixed list that is a real file, as is every folder up from
 * it, of root or this user and writable by no one else; `prefix` is its install, which it reads. Nothing is run to find
 * it. Undefined when there is none.
 */
export function locateGit(candidates = gitCandidates) {
  if (located !== undefined && candidates === gitCandidates) return located || undefined;
  let found;
  for (const c of candidates) {
    try {
      const git = realpathSync(c), info = statSync(git);
      if (!info.isFile() || !mine(info)) continue;
      let ok = true;
      // A shared folder with the sticky bit, as /tmp, lets no one else move what is in it.
      for (let d = dirname(git); ok; d = dirname(d)) { const i = statSync(d); if (!mine(i) && !(i.mode & 0o1000 && (i.uid === 0 || i.uid === process.getuid?.()))) ok = false; if (d === '/') break; }
      if (ok) { found = { git, prefix: dirname(dirname(git)) }; break; }
    } catch {}
  }
  if (candidates === gitCandidates) located = found ?? false;
  return found;
}

// A small regular file, read without following a link or waiting on a pipe, checked on the file it opened.
function small(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 4096) return;
    const buf = Buffer.alloc(info.size);
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
  } catch { return; } finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * The folders of a repository git reads: its working tree (the folder, which holds `.git`) and, for a linked worktree,
 * the git folder its `.git` names and the common one that names, when each names the other back: the git folder lies in
 * the common one's `worktrees`, and its `gitdir` names this `.git`. A folder is read from only once `allowed` takes it.
 * Undefined for a folder that is no repository's top, or one that names folders `allowed` does not take.
 */
export async function repositoryFolders(top, allowed = async () => true) {
  if (!(await allowed(top))) return;
  let info;
  try { info = lstatSync(join(top, '.git')); } catch { return; }
  if (info.isDirectory()) return [top];
  const gitdir = /^gitdir: (.+)$/m.exec(small(join(top, '.git')) ?? '')?.[1]?.trim();
  if (!gitdir) return;
  try {
    const dir = realpathSync(resolve(top, gitdir));
    if (!(await allowed(dir))) return;
    const named = small(join(dir, 'commondir'))?.trim(), back = small(join(dir, 'gitdir'))?.trim();
    if (!named || !back) return;
    const common = realpathSync(isAbsolute(named) ? named : resolve(dir, named));
    if (dirname(dir) !== join(common, 'worktrees') || realpathSync(resolve(dir, back)) !== join(top, '.git') || !(await allowed(common))) return;
    return [top, dir, common];
  } catch { return; }
}

/** The nearest folder at or above `start` that holds `.git`, as git finds its repository; undefined when there is none. */
export function repositoryTop(start) {
  for (let d = start; ; d = dirname(d)) {
    try { lstatSync(join(d, '.git')); return d; } catch {}
    if (d === '/') return;
  }
}

// The user's own git settings, where they really are: a file as itself, the git folder of XDG as a whole.
const userConfig = () => {
  const home = process.env.HOME ?? '/', out = [];
  for (const [p, kind] of [[join(home, '.gitconfig'), 'literal'], [join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'git'), 'subpath']]) {
    try { const r = realpathSync(p), i = statSync(r); if (kind === 'literal' ? i.isFile() : i.isDirectory()) out.push([kind, r]); } catch {}
  }
  return out;
};

/**
 * The macOS sandbox git runs in: it starts no program but this git, writes nothing but /dev/null, and reaches no network.
 * It reads the system, its own install, the user's git settings, and the repository, and within them none of the files
 * the file layer refuses, nor Codex Remote's own state.
 */
export function gitProfile({ git, prefix }, stateDir, folders = []) {
  const reads = [['literal', '/'], ...['/dev/null', '/dev/urandom', '/dev/random', '/dev/dtracehelper', '/private/etc/gitconfig', git].map(f => ['literal', f]),
    ...['/System', '/usr/lib', '/usr/share', join(prefix, 'share/git-core'), join(prefix, 'lib')].map(d => ['subpath', d]), ...userConfig(), ...folders.map(f => ['subpath', f])];
  return [
    '(version 1)', '(allow default)', '(deny network*)',
    '(deny file-write*)', '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))',
    '(deny process-exec)', `(allow process-exec (literal ${sbpl(git)}))`,
    '(deny file-read-data)',
    `(allow file-read-data ${reads.map(([kind, r]) => `(${kind} ${sbpl(r)})`).join(' ')})`,
    '(deny file-read*',
    `  (regex #"/\\.(${anyCase('ssh|gnupg|aws')})(/|$)")`,
    `  (regex #"/\\.${anyCase('env')}[^/]*$")`,
    `  (regex #"/[^/]+\\.(${anyCase('pem|key')}|[Pp]12|${anyCase('pfx')})$")`,
    `  (regex #"/${anyCase('id')}_(${anyCase('rsa|ed25519|ecdsa|dsa')})[^/]*$")`,
    `  (regex #"/(${anyCase('authorized_keys')}|${anyCase('auth')}\\.${anyCase('json')}|\\.(${anyCase('npmrc|netrc|pypirc|git-credentials')}))$")`,
    `  (regex #"/${anyCase('gh')}/${anyCase('hosts')}\\.${anyCase('ya')}?${anyCase('ml')}$")`,
    `  (subpath ${sbpl(stateDir)}))`,
  ].join('\n');
}
