import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The sources the models describe, and their hash when someone last checked the models against them. Once any of them
// changes, verify.mjs (and so npm test) fails until the models are brought up to date and SYNC is set to what
// `node verify.mjs --sync` prints. The hash marks that review; it cannot show the models match.
export const SOURCES = ['src/codex.mjs', 'src/handlers/turns.mjs', 'src/handlers/threads.mjs', 'src/handlers/queue.mjs', 'src/handlers/history.mjs', 'src/protocol.mjs', 'src/history.mjs', 'src/pages.mjs', 'src/sessions.mjs'];
export const SYNC = '04f70cb5ceb14896';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

export function sourceHash() {
  const hash = createHash('sha256');
  for (const file of SOURCES) hash.update(`${file}\0`).update(readFileSync(root + file)).update('\0');
  return hash.digest('hex').slice(0, 16);
}
