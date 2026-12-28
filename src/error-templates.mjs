// The fixed text of the errors Codex Remote's source and Pi's give, each up to the first value they put in: what of an
// error's message may show in the log, and in what the log is counted by, so that nothing a request carries can.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Each as the text before the first value, ending in `…` when one follows, the separator before it kept for matching.
const sourceMessages = (dir, ext, sentences) => readdirSync(dir, { recursive: true }).filter(f => f.endsWith(ext) && !/(^|\/)vendor\/|\.min\.js$/.test(f)).flatMap(f => {
  const code = readFileSync(join(dir, f), 'utf8'), found = [];
  for (const m of code.matchAll(/\b(?:invalid(?:Request)?|Error)\(\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`)/g)) {
    const text = (m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, '$1'), fixed = m[3] !== undefined ? text.split('${')[0] : text;
    if (fixed.trim().length >= 8) found.push(fixed.length < text.length ? `${fixed}…` : text);
  }
  // And sentences the source keeps elsewhere, as in tables of checks.
  if (sentences) for (const m of code.matchAll(/(['"])([A-Z][^'"\\\n]{10,}\.)\1/g)) found.push(m[2]);
  return found;
});

// Pi's, which Codex Remote passes on as Pi gives them: those of the Pi installed with it, its own code alone.
const piMessages = () => {
  try {
    const dist = fileURLToPath(new URL('.', import.meta.resolve('@earendil-works/pi-coding-agent')));
    return ['core', 'modes'].flatMap(d => existsSync(join(dist, d)) ? sourceMessages(join(dist, d), '.js', false) : []);
  } catch { return []; }
};

const src = fileURLToPath(new URL('./', import.meta.url));
const sorted = list => [...new Set(list)].sort((a, b) => b.length - a.length);
const cache = {};
/**
 * The templates, longest first; one ending in `…` stands for any message that starts with what comes before it.
 * `loose` adds sentences the source keeps outside errors, which only what the log holds is counted by.
 */
export const errorTemplates = ({ loose = false } = {}) => cache[loose] ??= sorted([...sourceMessages(src, '.mjs', loose), ...piMessages()]);

const shown = t => t.endsWith('…') ? `${t.slice(0, -1).trimEnd()}…` : t;
/** The template a message is, as shown (no space before `…`), or undefined; `loose` also takes one the log shows so. */
export function templateOf(message, options) {
  if (!message) return;
  const list = errorTemplates(options);
  // One the log shows so, first, before a shorter one it starts as.
  if (options?.loose && message.endsWith('…')) { const r = list.map(shown).find(t => t === message); if (r) return r; }
  const m = list.find(t => t.endsWith('…') ? message.startsWith(t.slice(0, -1)) : message === t);
  if (m) return shown(m);
}
