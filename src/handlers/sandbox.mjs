// The sandbox the App's commands run in (`process/spawn`): Codex's own Seatbelt policy, read-only, from a permissions
// profile of ours in a Codex home of ours, so that the user's Codex configuration stays as it is. Commands read the disk
// as the file layer does, except the credential files it refuses and Codex Remote's own state; they write nothing and
// reach no network.
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SANDBOX_PROFILE = 'codex-remote-spawn';

// A letter in either case, as the file layer matches names.
const anyCase = s => s.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`);
// The names the file layer refuses (src/handlers/files.mjs isBlocked), wherever they are.
const credentials = [
  '.ssh', '.gnupg', '.aws', '.env*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', 'id_dsa*',
  'authorized_keys', 'auth.json', '.npmrc', '.netrc', '.pypirc', '.git-credentials', 'gh/hosts.yml', 'gh/hosts.yaml',
// A rule on a name covers the entry itself; what is inside a folder so named takes `/**` after it.
].flatMap(name => [`/**/${anyCase(name)}`, `/**/${anyCase(name)}/**`]);

const toml = s => `"${s.replace(/["\\]/g, '\\$&')}"`;
// Codex reads a rule's path with these as a pattern; a path with one is not the folder it names.
const literal = path => !/[*?[\]{}]/.test(path);

/** The profile's configuration, as Codex reads it. */
export function sandboxConfig({ stateDir }) {
  if (!literal(stateDir)) throw new Error('A sandbox path has a pattern character.');
  return [
    `default_permissions = ${toml(SANDBOX_PROFILE)}`,
    `[permissions.${SANDBOX_PROFILE}]`,
    'extends = ":read-only"',
    `[permissions.${SANDBOX_PROFILE}.filesystem]`,
    '":root" = "read"',
    `${toml(stateDir)} = "deny"`,
    ...credentials.map(c => `${toml(c)} = "deny"`),
    '',
  ].join('\n');
}

// Per state directory, the Codex home its profile is in, written once.
const homes = new Map();

/** The Codex home the sandbox reads its profile from: in Codex Remote's state, which no command may read. */
export function sandboxHome(stateDir) {
  if (!homes.has(stateDir)) {
    const making = (async () => {
      const state = await realpath(stateDir), home = join(state, 'spawn-sandbox');
      await mkdir(home, { recursive: true, mode: 0o700 });
      await writeFile(join(home, 'config.toml'), sandboxConfig({ stateDir: state }), { mode: 0o600 });
      return home;
    })();
    homes.set(stateDir, making);
    making.catch(() => homes.delete(stateDir));
  }
  return homes.get(stateDir);
}

// How a stop ends a process and what it started: its process group. Tests record it instead.
export const processControl = { kill: (pid, signal) => process.kill(pid, signal) };
