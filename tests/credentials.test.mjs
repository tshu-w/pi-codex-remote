import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stubProtocol } from './harness.mjs';
import { processControl } from '../src/handlers/process.mjs';

// Stops are recorded, never sent; commands end by themselves.
processControl.kill = () => {};

// Where tools keep tokens in plain text, under a home folder.
const kept = [
  '.kube/config', '.azure/msal_token_cache.json', '.config/gcloud/application_default_credentials.json', '.config/gcloud/credentials.db',
  'application_default_credentials.json', '.config/git/credentials', '.docker/config.json', '.pgpass', '.vault-token', '.boto', '.s3cfg',
  '.terraformrc', '.terraform.d/credentials.tfrc.json', '.cargo/credentials.toml', '.cargo/credentials', '.gem/credentials',
  'PGPASS-upper/.PGPASS', '.my.cnf',
];

test('neither the file layer nor a command reads where tools keep their tokens; files beside them stay readable', { timeout: 120000 }, async t => {
  const { dir, client } = await stubProtocol(t, { prefix: 'codex-remote-credentials-', real: true });
  const home = join(dir, '..', `${dir.split('/').at(-1)}-home`);
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const name of [...kept, '.docker/daemon.json', '.config/git/config', 'notes/credentials-howto.md']) {
    await mkdir(dirname(join(home, name)), { recursive: true });
    await writeFile(join(home, name), `TOKEN ${name}`);
  }
  let n = 0;
  const run = async command => {
    const processHandle = `p${++n}`;
    const response = await client.raw('process/spawn', { command, cwd: home, processHandle, streamStdoutStderr: true, env: {} });
    for (let i = 0; i < 400 && !client.records.some(r => r.method === 'process/exited' && r.params.processHandle === processHandle); i++) await delay(25);
    const out = client.records.filter(r => r.method === 'process/outputDelta' && r.params.processHandle === processHandle && r.params.stream === 'stdout').map(r => Buffer.from(r.params.deltaBase64, 'base64').toString()).join('');
    return { response, out };
  };
  for (const name of kept) {
    const path = join(home, name);
    assert.ok((await client.raw('fs/readFile', { path })).error, `fs/readFile ${name}`);
    const { response, out } = await run(['/bin/cat', path]);
    assert.ok(response.result, name);
    assert.doesNotMatch(out, /TOKEN/, `cat ${name}`);
  }
  for (const name of ['.docker/daemon.json', '.config/git/config', 'notes/credentials-howto.md']) {
    const path = join(home, name);
    assert.ok((await client.raw('fs/readFile', { path })).result, `fs/readFile ${name}`);
    assert.match((await run(['/bin/cat', path])).out, /TOKEN/, `cat ${name}`);
  }
});
