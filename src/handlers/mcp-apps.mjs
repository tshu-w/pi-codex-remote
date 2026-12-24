// Visuals as MCP Apps of a server `pi`, which the App renders in its MCP Apps host, behind a switch: the file
// `mcp-apps` in the state directory, read as the daemon starts. Off, none of this is offered; visuals show inline.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { invalid } from '../codex.mjs';
import { dateOf, readVisualization, uuidV7 } from './files.mjs';

export const MCP_APPS_SWITCH = 'mcp-apps';
export const mcpAppsOn = stateDir => existsSync(join(stateDir, MCP_APPS_SWITCH));

const uriParts = /^ui:\/\/pi\/([A-Za-z0-9_.-]+)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;
// Where scripts, styles, and fonts may come from, as for the App's inline visualizations; nothing may be fetched.
const resourceDomains = ['https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net', 'https://esm.sh', 'https://fonts.bunny.net', 'https://fonts.googleapis.com', 'https://fonts.gstatic.com', 'https://unpkg.com'];

/** The item by which the App shows a result's `details.mcpApp` as an MCP App of the server pi. */
export function appItem(id, details) {
  const app = details.mcpApp;
  return {
    type: 'mcpToolCall', id, server: 'pi', tool: uriParts.exec(app.uri)[1], arguments: {}, status: 'completed',
    result: { content: [{ type: 'text', text: typeof app.title === 'string' && app.title ? app.title : app.uri }], structuredContent: null, _meta: null },
    error: null, durationMs: null, mcpAppUi: { resourceUri: app.uri, preferredModelDisplayMode: app.display === 'fullscreen' ? 'fullscreen' : 'inline' },
    mcpAppResourceUri: app.uri, appContext: null, pluginId: null, readOnlyHint: null, environmentId: null,
  };
}

// The view's side of the MCP Apps handshake, its size, and `window.openai` where the host gives none: a follow-up as
// `ui/message`, saved state as `ui/update-model-context`, a link as `ui/open-link`.
const bridge = `<script>(() => {
  let n = 0;
  const pending = new Map(), post = m => parent.postMessage({ jsonrpc: '2.0', ...m }, '*');
  const request = (method, params) => new Promise((resolve, reject) => { const id = ++n; pending.set(id, { resolve, reject }); post({ id, method, params }); });
  addEventListener('message', e => {
    const m = e.data;
    if (e.source !== parent || !m || m.jsonrpc !== '2.0') return;
    // A request of the host's, as to tear the view down, done at once.
    if ('method' in m) { if ('id' in m) post({ id: m.id, result: {} }); return; }
    if (!pending.has(m.id)) return;
    const p = pending.get(m.id); pending.delete(m.id);
    m.error ? p.reject(m.error) : p.resolve(m.result);
  });
  const ready = request('ui/initialize', { appInfo: { name: 'pi', version: '1' }, appCapabilities: {}, protocolVersion: '2026-01-26' })
    .then(() => post({ method: 'ui/notifications/initialized', params: {} }));
  // The content's height, not the frame's.
  const size = () => post({ method: 'ui/notifications/size-changed', params: { height: Math.ceil(document.body.getBoundingClientRect().height) } });
  ready.then(() => { size(); new ResizeObserver(size).observe(document.body); });
  window.openai ??= {
    sendFollowUpMessage: ({ prompt }) => ready.then(() => request('ui/message', { role: 'user', content: [{ type: 'text', text: String(prompt) }] })),
    setWidgetState: ({ modelContent } = {}) => ready.then(() => request('ui/update-model-context', { structuredContent: modelContent && typeof modelContent === 'object' && !Array.isArray(modelContent) ? modelContent : { value: modelContent ?? null } })),
    openExternal: ({ href }) => ready.then(() => request('ui/open-link', { url: String(href) })),
  };
})();</script>`;
// No margins of the page's own, and none of its content's collapsing through it, so that the height it tells is its content's.
const documentOf = fragment => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html, body { margin: 0; } body { display: flow-root; }</style>${bridge}</head><body>${fragment}</body></html>`;

const off = method => Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });

export const mcpAppsHandlers = {
  /** Off, no server; on, the server pi, without tools, whose resources are the visuals of each conversation. */
  async 'mcpServerStatus/list'(p) {
    return { data: this.mcpApps && (p?.serverName == null || p.serverName === 'pi') ? [{ name: 'pi', authStatus: 'unsupported', tools: {}, resources: [], resourceTemplates: [], serverInfo: { name: 'pi', title: 'Pi', version: '1' } }] : [], nextCursor: null };
  },
  /** A visual of a conversation, `ui://pi/<tool>/<name>`, read as fs/readFile reads it there, as an MCP App's document. */
  async 'mcpServer/resource/read'(p) {
    if (!this.mcpApps) throw off('mcpServer/resource/read');
    if (p?.server !== 'pi') throw invalid('Codex Remote has resources of the server pi only.');
    const m = typeof p.uri === 'string' ? uriParts.exec(p.uri) : null;
    if (!m) throw invalid('uri must be ui://pi/<tool>/<name>.');
    if (typeof p.threadId !== 'string' || !uuidV7.test(p.threadId)) throw invalid('threadId must name a conversation.');
    const path = join(this.stateDir, 'visualizations', ...dateOf(p.threadId), p.threadId, `${m[2]}.html`);
    const fragment = (await readVisualization(this, path)).toString('utf8');
    return { contents: [{
      uri: p.uri, mimeType: 'text/html;profile=mcp-app', text: documentOf(fragment),
      _meta: { ui: { csp: { connectDomains: [], resourceDomains }, prefersBorder: true } },
    }] };
  },
};
