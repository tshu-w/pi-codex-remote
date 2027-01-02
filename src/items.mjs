import { basename, resolve } from 'node:path';
import { homedir } from 'node:os';
import { agentItem } from './codex.mjs';

export const toolPath = (p, cwd) => resolve(cwd, p === '~' ? homedir() : p.startsWith('~/') ? `${homedir()}/${p.slice(2)}` : p);
export const toolOutput = r => (r?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
export const commandOutputDelta = (prev, next) => next.startsWith(prev) ? next.slice(prev.length) : '';

const cmdItem = (id, command, cwd, extra = {}) => ({
  type: 'commandExecution', id, command, cwd, commandActions: [], aggregatedOutput: null, durationMs: null,
  exitCode: null, processId: null, pluginId: null, scriptPath: null, source: 'agent', status: 'inProgress', ...extra,
});
const replace = (item, next) => { for (const k of Object.keys(item)) delete item[k]; Object.assign(item, next); };
const validId = v => typeof v === 'string' && v.length >= 8 && !/\s/.test(v);
const succeeded = s => s === 'succeeded' || s === 'completed';
const bashOut = text => /\nOutput:\n\n([\s\S]*)\n<\/bash-result>$/.exec(text)?.[1] ?? text;
// A background command Pi lost across a restart, of which Pi has no output: no step the App has a status for, so what Pi
// says of it, in its words, with the command; as any notice, should its text not read as pi-exec writes it. One whose
// stop did not reach its environment, of unknown outcome too, has its output, and is a step.
const lostCommand = (customType, details, text) => customType === 'bash-result' && details?.status === 'unknown' && typeof details.command === 'string'
  && !/^<bash-result[^\n]*>\nCommand: [^\n]*\nWall time [^\n]*\nOutput:\n\n/.test(text);
const lostWords = text => /^<bash-result[^\n]*>\nCommand: [^\n]*\n([\s\S]+)\n<\/bash-result>$/.exec(text)?.[1];

export function toolItem(id, name, args, { cwd = '', namespace = null } = {}) {
  const fileQuery = ['read', 'grep', 'find', 'ls'].includes(name) && args && (name !== 'read' || typeof args.path === 'string');
  const program = name === 'program' && args?.action === 'run' && typeof args.code === 'string';
  if ((['bash', 'powershell'].includes(name) && typeof args?.command === 'string') || fileQuery || program) {
    const pos = ['grep', 'find'].includes(name) ? ['pattern', 'path'] : ['path'];
    const command = fileQuery
      ? [name, ...pos.map(k => args[k] ?? (k === 'path' ? '.' : null)).filter(v => v != null).map(v => JSON.stringify(v)),
          ...Object.entries(args).filter(([k, v]) => !pos.includes(k) && v != null).map(([k, v]) => `${k}=${JSON.stringify(v)}`)].join(' ')
      : program ? args.code : args.command;
    const path = fileQuery ? toolPath(args.path ?? '.', cwd) : null;
    const action = name === 'read' ? { type: 'read', command, name: basename(path), path }
      : name === 'grep' ? { type: 'search', command, query: args.pattern ?? null, path } : { type: 'listFiles', command, path };
    return cmdItem(id, command, cwd, { commandActions: fileQuery ? [action] : [] });
  }
  return webSearchItem(id, name, args) ?? { type: 'dynamicToolCall', id, tool: name, arguments: args ?? null, namespace, contentItems: null, durationMs: null, status: 'inProgress', success: null };
}

// The web plugin's tools, as the App shows its own web searches; the query is the line the App shows for the action.
function webSearchItem(id, name, args) {
  if (name === 'web_search' && typeof args?.query === 'string' && args.query.trim()) {
    return { type: 'webSearch', id, query: args.query, action: { type: 'search', query: args.query, queries: null }, results: null };
  }
  if (name !== 'web_fetch' || typeof args?.url !== 'string' || !args.url.trim()) return null;
  const action = typeof args.pattern === 'string' && args.pattern ? { type: 'findInPage', url: args.url, pattern: args.pattern } : { type: 'openPage', url: args.url };
  return { type: 'webSearch', id, query: action.pattern ? `'${action.pattern}' in ${args.url}` : args.url, action, results: null };
}

/** Marks a tool Pi did not finish as failed; a web search has no outcome to mark, as history has none. */
export function failToolItem(item, durationMs) {
  if (item.type === 'webSearch') return;
  item.status = 'failed';
  if (item.type === 'dynamicToolCall') item.success = false;
  if (item.type !== 'fileChange') item.durationMs = durationMs;
}

function collabToolItem(id, name, args, result, senderThreadId) {
  const d = result?.details;
  if (name !== 'agent' || typeof senderThreadId !== 'string' || !senderThreadId || !d || typeof d !== 'object') return null;
  // An interface it shows (details.mcpApp) is beside what it did.
  const only = keys => Object.keys(d).every(k => k === 'mcpApp' || keys.includes(k));
  const action = args?.action;
  let spec;
  if (action === 'wait' && Array.isArray(d.results) && Array.isArray(d.pending) && d.pending.every(validId) &&
      d.results.every(e => e && validId(e.id) && typeof e.name === 'string' && ['completed', 'failed', 'cancelled', 'aborted'].includes(e.state) && typeof e.history === 'boolean' && (e.result === undefined || typeof e.result === 'string'))) {
    spec = ['wait', [...new Set([...d.results.map(e => e.id), ...d.pending])], {}];
  } else if (action === 'wait' && only(['pending', 'timedOut', 'interrupted']) && Array.isArray(d.pending) && d.pending.every(e => e && validId(e.id) && typeof e.name === 'string')) {
    spec = ['wait', d.pending.map(e => e.id), {}];
  } else if (action === 'list' && Number.isSafeInteger(d.total) && d.total >= 0 && Array.isArray(d.agents) && d.total >= d.agents.length &&
      d.agents.every(e => e && validId(e.id) && (e.name === undefined || typeof e.name === 'string') && (e.ownerId === undefined || validId(e.ownerId)) && ['running', 'waiting', 'queued', 'idle'].includes(e.state))) {
    spec = ['listAgents', [...new Set(d.agents.map(e => e.id))], Object.fromEntries(d.agents.filter(e => e.state !== 'idle').map(e => [e.id, { status: 'running', message: null }]))];
  } else if (action === 'spawn' && validId(d.id) && typeof d.name === 'string' && d.name && typeof d.queued === 'boolean' && only(['id', 'name', 'queued'])) {
    spec = ['spawnAgent', [d.id], { [d.id]: { status: d.queued ? 'pendingInit' : 'running', message: null } }];
  } else if (action === 'send' && args.deliverAs === 'write' && only(['ids']) && Array.isArray(d.ids) && d.ids.length && d.ids.every(validId)) {
    spec = ['sendMessage', d.ids, {}];
  } else if (action === 'send' && ['followUp', 'steer', undefined].includes(args.deliverAs) && validId(d.id) && typeof d.queued === 'boolean' && only(['id', 'queued'])) {
    spec = ['sendInput', [d.id], {}];
  } else if ((action === 'interrupt' && validId(d.id) && d.interrupted === true && only(['id', 'interrupted'])) || (action === 'abort' && validId(d.id) && d.aborted === true && only(['id', 'aborted']))) {
    spec = ['interruptAgent', [d.id], {}];
  } else return null;
  const [tool, receiverThreadIds, agentsStates] = spec;
  return {
    type: 'collabAgentToolCall', id, tool, status: 'inProgress', senderThreadId, receiverThreadIds, agentsStates,
    prompt: typeof args.message === 'string' ? args.message : null,
    model: action === 'spawn' ? args.model ?? null : null,
    reasoningEffort: action === 'spawn' ? args.thinkingLevel ?? null : null,
  };
}

export function updateToolItem(item, result, { complete = false, isError = false, durationMs, name, args, cwd = '', senderThreadId } = {}) {
  const d = result?.details;
  // A web search has no outcome; one that failed shows as the failed tool it was.
  if (item.type === 'webSearch') {
    if (!complete || !isError) return;
    replace(item, { type: 'dynamicToolCall', id: item.id, tool: name, arguments: args ?? null, namespace: null, contentItems: null, durationMs: null, status: 'inProgress', success: null });
  }
  if (item.type === 'commandExecution' && item.commandActions[0]?.type === 'read' && result?.content?.some(b => b.type === 'image')) {
    replace(item, { type: 'dynamicToolCall', id: item.id, tool: 'read', arguments: args ?? null, namespace: null, contentItems: null, durationMs: null, status: 'inProgress', success: null });
  }
  const change = d?.codexRemoteChange ?? (name === 'edit' && typeof d?.patch === 'string' && typeof args?.path === 'string'
    ? { path: toolPath(args.path, cwd), kind: { type: 'update' }, diff: d.patch }
    : name === 'write' && typeof args?.path === 'string' && typeof args?.content === 'string'
      ? { path: toolPath(args.path, cwd), kind: { type: 'add' }, diff: args.content } : null);
  if (complete && !isError && ['edit', 'write'].includes(name) && change) replace(item, { type: 'fileChange', id: item.id, changes: [change], status: 'inProgress' });
  if (item.type === 'dynamicToolCall' && typeof d?.server === 'string' && typeof d?.tool === 'string') {
    replace(item, { type: 'mcpToolCall', id: item.id, server: d.server, tool: d.tool, arguments: item.arguments, result: null, error: null, durationMs: null, status: 'inProgress' });
  }
  if (complete && !isError && item.type === 'dynamicToolCall') { const c = collabToolItem(item.id, name, args, result, senderThreadId); if (c) replace(item, c); }
  if (item.type === 'commandExecution') {
    item.aggregatedOutput = toolOutput(result);
    if (complete) item.exitCode = !item.commandActions.length && name !== 'program' && Number.isInteger(result?.structuredContent?.exit_code) ? result.structuredContent.exit_code : isError ? 1 : 0;
  } else if (item.type === 'mcpToolCall') {
    item.result = { content: result?.content ?? [] };
    if (isError) item.error = { message: toolOutput(result) || 'MCP tool failed' };
  } else if (item.type === 'dynamicToolCall') {
    if (item.arguments == null && args !== undefined) item.arguments = args;
    item.contentItems = (result?.content ?? []).flatMap(b => b.type === 'text' ? [{ type: 'inputText', text: b.text }] : b.type === 'image' ? [{ type: 'inputImage', imageUrl: `data:${b.mimeType};base64,${b.data}` }] : []);
    if (complete) item.success = !isError;
  }
  if (complete) {
    item.status = isError ? 'failed' : 'completed';
    if (item.type !== 'fileChange' && item.type !== 'collabAgentToolCall') item.durationMs = durationMs ?? null;
  }
}

const withoutNote = (customType, text, details) => {
  if (customType !== 'pi-agents') return text;
  if (!Array.isArray(details?.notes)) return text.replace(/\n\n\[User last wrote at [^\]\n]*\]$/, '');
  for (const note of [...details.notes].reverse()) if (typeof note === 'string' && text.endsWith(`\n\n${note}`)) text = text.slice(0, -note.length - 2);
  return text;
};

export function noticeText({ customType, content, details }) {
  const text = withoutNote(customType, typeof content === 'string' ? content : toolOutput({ content }), details);
  const fenced = (v, lang = '') => { const f = '`'.repeat(Math.max(3, ...[...v.matchAll(/`+/g)].map(([r]) => r.length + 1))); return `${f}${lang}\n${v}\n${f}`; };
  const lost = lostCommand(customType, details, text) && lostWords(text);
  if (lost) {
    const [said, ...rest] = lost.split('\n');
    return [said, fenced(details.command, 'sh'), ...rest].join('\n\n');
  }
  if (customType === 'bash-result' && typeof details?.command === 'string' && !lostCommand(customType, details, text)) {
    const out = bashOut(text).replace(/\n+$/, '');
    return [`Background command ${details.status}${Number.isFinite(details.seconds) ? ` in ${details.seconds.toFixed(1)} s` : ''}`, fenced(details.command, 'sh'), ...(out ? [fenced(out)] : [])].join('\n\n');
  }
  return text.replace(/^<([a-z][\w-]*)((?: [\w-]+="[^"]*")*)>\n([\s\S]*?)\n<\/\1>$/gm, (_, tag, attrs, body) => {
    const { name, id, status, note, ...rest } = Object.fromEntries([...attrs.matchAll(/ ([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    const agent = [name && `**${name}**`, id && `(${id})`].filter(Boolean).join(' ');
    const header = tag === 'agent-result' ? `Agent result from ${agent}${status ? `: ${status}` : ''}`
      : tag === 'agent-message' ? `Message from ${agent}`
        : [`**${tag}**`, agent, status, ...Object.entries(rest).map(([k, v]) => `${k}=${v}`)].filter(Boolean).join(' ');
    return `${header}\n\n${body}`;
  });
}

export function noticeItems(id, message, { cwd = '', agents = [] } = {}) {
  const { customType, details } = message, text = withoutNote(customType, typeof message.content === 'string' ? message.content : toolOutput(message), details);
  if (customType === 'bash-result' && typeof details?.command === 'string' && !lostCommand(customType, details, text)) {
    const out = bashOut(text), code = succeeded(details.status) ? 0 : Number(/\n\nCommand exited with code (\d+)\n*$/.exec(out)?.[1]);
    return [cmdItem(id, details.command, cwd, { aggregatedOutput: out, durationMs: Number.isFinite(details.seconds) ? Math.round(details.seconds * 1000) : null, exitCode: Number.isInteger(code) ? code : null, status: succeeded(details.status) ? 'completed' : 'failed' })];
  }
  if (customType === 'pi-agents' && (details?.sender ? !details.results?.length : /^<agent-message [^>\n]*>\n[\s\S]*\n<\/agent-message>$/.test(text))) return [];
  const results = customType === 'pi-agents' && Array.isArray(details?.results) ? details.results : [];
  if (results.length && results.every(r => r && typeof r.id === 'string' && typeof r.body === 'string' && r.name === undefined) && /^<program-result [^>\n]*>\n/.test(text)) {
    return results.map((r, i) => cmdItem(i ? `${id}:${i}` : id, `program ${r.id}`, cwd, { aggregatedOutput: r.notice ? [r.body, r.notice].filter(Boolean).join('\n\n') : r.body, durationMs: Number.isFinite(r.seconds) ? Math.round(r.seconds * 1000) : null, exitCode: succeeded(r.status) ? 0 : 1, status: succeeded(r.status) ? 'completed' : 'failed' }));
  }
  const resolved = results.map(r => agents.findLast(a => typeof r.id === 'string' && a.id.startsWith(r.id) && a.name === r.name));
  if (!results.length || resolved.some(a => !a)) return [agentItem(id, noticeText(message), 'commentary')];
  return results.map((r, i) => ({ type: 'subAgentActivity', id: i ? `${id}:${i}` : id, kind: r.status === 'completed' ? 'completed' : 'interrupted', agentThreadId: resolved[i].id, agentPath: r.name, model: null, reasoningEffort: null }));
}
