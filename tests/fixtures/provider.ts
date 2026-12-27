
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

// What the model sees, and the words in it: a message from the App comes in a <user-message> tag.
const seen = content => typeof content === 'string' ? content : content.filter(b => b.type === 'text').map(b => b.text).join('');
const text = content => seen(content).replace(/^<user-message via="codex-remote">\n([\s\S]*)\n<\/user-message>$/, '$1');

export default function (pi) {
  let release, flaked = false;
  pi.registerCommand('fixture-args', { description: 'Record its arguments', handler: async args => { appendFileSync(process.env.FIXTURE_CALLS, `${JSON.stringify({ command: 'fixture-args', args })}\n`); } });
  pi.registerCommand('fixture-release', { description: 'Release a held reply', handler: async () => release?.() });
  // Like pi-exec, a background command's result that starts a turn.
  pi.registerCommand('fixture-notify', { description: 'Deliver a bash result', handler: async command => pi.sendMessage({
    customType: 'bash-result', display: true, details: { pgid: 1, command, status: 'completed', seconds: 1.5 },
    content: `<bash-result pgid="1" status="completed">\nCommand: ${command}\nWall time 1.5 seconds\nOutput:\n\nok\n\n</bash-result>`,
  }, { triggerTurn: true }) });
  // Like pi-control's bridge command, a visible result appended without a run.
  pi.registerCommand('fixture-note', { description: 'Append a visible note', handler: async text => pi.sendMessage({ customType: 'fixture-note', display: true, content: text }) });
  // Like pi-agents, an Agent's result appended without a run.
  pi.registerCommand('fixture-agent-note', { description: 'Append an Agent result', handler: async name => pi.sendMessage({
    customType: 'pi-agents', display: true, content: `<agent-result name="${name}" id="0${name}" status="completed">\ndone\n</agent-result>`,
    details: { delivery: 'steer', results: [{ name, id: `0${name}`, status: 'completed', body: 'done' }] },
  }) });
  // Like an extension that finishes work as Pi settles, a reply to "settle-slow" keeps Pi settling for 1.5 seconds.
  let slowSettle = false;
  pi.on('agent_settled', async () => { if (slowSettle) { slowSettle = false; await new Promise(resolve => setTimeout(resolve, 1500)); } });
  // Like pi-tape's `tape compact`, a reply to "compact-after" (or a prompt ending in "then-compact") compacts as Pi settles, and the compaction takes 3 seconds.
  let compactAfter = false, slowCompact = false;
  pi.on('agent_settled', async (_event, ctx) => {
    if (!compactAfter) return;
    compactAfter = false; slowCompact = true;
    await new Promise(done => ctx.compact({ onComplete: done, onError: done }));
  });
  // A message from the App still holds its mark here (src/via.mjs).
  pi.on('input', event => {
    const text = event.text.replace(/ \u2063\u200b\u2063\u200b\u2063$/, '');
    if (text === 'settle-slow') slowSettle = true;
    if (text === 'compact-after' || text.endsWith(' then-compact')) compactAfter = true;
  });
  // Children outlive this Pi process, which Remote releases after each turn.
  const childrenFile = process.env.FIXTURE_CALLS + '.children.json';
  const children = new Map(existsSync(childrenFile) ? JSON.parse(readFileSync(childrenFile, 'utf8')) : []);
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName === 'write' && event.input.path === 'blocked.txt' && !(await ctx.ui.confirm('Fixture permission', 'Allow write?'))) return { block: true, reason: 'Fixture write denied' };
  });
  // So does any compaction of a session where the user said "compact-slowly", in whichever Pi process runs it.
  pi.on('session_before_compact', async (event, ctx) => {
    const asked = ctx.sessionManager.getBranch().some(e => e.type === 'message' && e.message.role === 'user' && text(e.message.content).replace(/ \u2063\u200b\u2063\u200b\u2063$/, '') === 'compact-slowly');
    if (slowCompact || asked) { slowCompact = false; await new Promise(resolve => setTimeout(resolve, 3000)); }
    return { compaction: {
    summary: 'Fixture compaction', firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore,
  } };
  });
  pi.registerTool({ name: 'mcp__fixture__lookup', label: 'Fixture lookup', description: 'Fixture MCP result',
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: 'lookup result' }], details: { server: 'fixture-server', tool: 'lookup-original' } }; },
  });
  // pi-agents registers the real tool when its hosts are tested.
  if (!process.env.FIXTURE_HOSTED) pi.registerTool({ name: 'program', label: 'Program fixture', description: 'Exercise nested calls',
    parameters: { type: 'object', properties: { action: { type: 'string' }, code: { type: 'string' } } },
    async execute(_id, _args, _signal, _update, ctx) {
      await ctx.executeTool('read', { path: 'input.txt' });
      await ctx.executeTool('mcp__fixture__lookup', {});
      return { content: [{ type: 'text', text: 'nested done' }] };
    },
  });
  // As the web plugin's tools, offline: a fetch from fail.example fails, as theirs throw.
  pi.registerTool({ name: 'web_search', label: 'Web Search', description: 'Fixture web search',
    parameters: { type: 'object', properties: { query: { type: 'string' }, numResults: { type: 'integer' } }, required: ['query'] },
    async execute(_id, args, _signal, update) {
      update?.({ content: [{ type: 'text', text: `Searching: ${args.query}` }], details: { phase: 'searching' } });
      return { content: [{ type: 'text', text: `- Result — https://example.com/${encodeURIComponent(args.query)}` }], details: { count: 1 } };
    },
  });
  pi.registerTool({ name: 'web_fetch', label: 'Web Fetch', description: 'Fixture web fetch',
    parameters: { type: 'object', properties: { url: { type: 'string' }, pattern: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } }, required: ['url'] },
    async execute(_id, args, _signal, update) {
      update?.({ content: [{ type: 'text', text: `Fetching: ${args.url}` }], details: { phase: 'fetching' } });
      if (new URL(args.url).hostname === 'fail.example') throw new Error('Web fetch failed: 404');
      return { content: [{ type: 'text', text: 'Title: Page\n\ncontent' }], details: args.pattern ? { title: 'Page', chars: 7, total: 1, count: 1 } : { title: 'Page', chars: 7 } };
    },
  });
  // A tool other than visualize whose result shows a visual by `details.mcpApp`; `bad` gives it a version not known.
  pi.registerTool({ name: 'board', label: 'Board', description: 'Fixture interface result',
    parameters: { type: 'object', properties: { name: { type: 'string' }, bad: { type: 'boolean' } } },
    async execute(_id, args) {
      return { content: [{ type: 'text', text: 'board shown' }], details: { mcpApp: { v: args.bad ? 2 : 1, uri: `ui://pi/board/${args.name}`, format: 'fragment', path: `/state/visualizations/${args.name}.html`, title: 'Tasks' } } };
    },
  });
  // As pi-agents' main Agent speaks to the user.
  pi.registerTool({ name: 'message_user', label: 'Message user', description: 'Fixture message_user',
    parameters: { type: 'object', properties: { text: { type: 'string' }, visual: { type: 'string' } } },
    async execute(_id, args) {
      // `visual` has it show one too, as any tool may.
      const mcpApp = args.visual ? { mcpApp: { v: 1, uri: `ui://pi/message_user/${args.visual}`, format: 'fragment', path: `/state/visualizations/${args.visual}.html` } } : {};
      return { content: [{ type: 'text', text: 'Message sent.' }], details: { toUser: { text: args.text }, ...mcpApp } };
    },
  });
  // pi-agents registers the real tool when its hosts are tested.
  if (!process.env.FIXTURE_HOSTED) pi.registerTool({ name: 'agent', label: 'Fixture agent', description: 'Offline pi-agents contract fixture',
    parameters: { type: 'object', properties: { action: { type: 'string' }, name: { type: 'string' }, target: {}, message: { type: 'string' }, deliverAs: { type: 'string' } }, required: ['action'] },
    async execute(_id, args, _signal, _update, ctx) {
      let details;
      if (args.action === 'spawn') {
        const child = SessionManager.create(ctx.cwd, join(ctx.sessionManager.getSessionDir(), 'subagents'), { parentSession: ctx.sessionManager.getSessionFile() });
        const ownerId = ctx.sessionManager.getSessionId();
        child.appendCustomEntry('pi-agents-tree', { rootId: ownerId, ownerId, scopeId: ownerId });
        child.appendSessionInfo(args.name);
        child.appendModelChange('fixture', 'scripted');
        child.appendMessage({ role: 'user', content: args.message, timestamp: Date.now() });
        child.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'child:' + args.name }], api: 'fixture-api', provider: 'fixture', model: 'scripted', stopReason: 'stop', timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
        children.set(args.name, child.getSessionId());
        writeFileSync(childrenFile, JSON.stringify([...children]));
        details = { id: child.getSessionId(), name: args.name, queued: args.name === 'reviewer' };
      } else {
        const ids = [args.target].flat().map(target => children.get(target) ?? target);
        details = args.action === 'interrupt' ? { id: ids[0], interrupted: true }
          : args.action === 'abort' ? { id: ids[0], aborted: true }
          : args.action === 'send' ? (args.deliverAs === 'write' ? { ids } : { id: ids[0], queued: false })
          : args.action === 'wait' && args.target ? { pending: ids.map(id => ({ id, name: args.target })), timedOut: true }
          : args.action === 'wait' ? { results: ['First result', 'Second result'].map(result => ({ id: children.get('researcher'), name: 'researcher', state: 'completed', history: false, result })), pending: [] }
          : { total: children.size, agents: [...children].map(([name, id]) => ({ id, name, ownerId: ctx.sessionManager.getSessionId(), state: name === 'researcher' ? 'waiting' : 'idle' })) };
      }
      const label = id => [...children].find(([, value]) => value === id)?.[0] + ' (' + id.slice(0, 8) + ')';
      const output = args.action === 'spawn' ? 'Agent ' + label(details.id) + (details.queued ? ' queued: all 3 slots are busy.' : ' started.')
        : args.action === 'interrupt' ? 'Agent ' + label(details.id) + ' interrupted.'
        : args.action === 'abort' ? 'Agent ' + label(details.id) + ' aborted.'
        : args.action === 'send' ? (args.deliverAs === 'write' ? 'Write accepted by ' + details.ids.map(label).join(', ') : 'Input accepted by ' + label(details.id)) + '.'
        : args.action === 'wait' && args.target ? 'Wait timed out. Still pending: ' + details.pending.map(entry => label(entry.id)).join(', ')
        : args.action === 'wait' ? details.results.map(result => '<agent-result name="' + result.name + '" id="' + result.id.slice(0, 8) + '" status="' + result.state + '">\n' + result.result + '\n</agent-result>').join('\n\n')
        : details.agents.map(agent => label(agent.id) + '  ' + agent.state + '  ' + ctx.cwd).join('\n');
      return { content: [{ type: 'text', text: args.message === 'Reworded' ? 'Delivered.' : output }], details: args.message === 'Legacy' ? undefined : details };
    },
  });
  pi.registerProvider('fixture', {
    api: 'fixture-api', apiKey: 'fixture-only', baseUrl: 'https://invalid.invalid',
    models: [{ id: 'scripted', name: 'Scripted fixture', reasoning: false, input: ['text', 'image'],
      contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { id: 'reasoning', name: 'Reasoning fixture', reasoning: true, input: ['text', 'image'],
        contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options = {}) {
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: 'pending', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const push = event => stream.push(structuredClone(event));
      let unsigned = false;
      const say = async (...parts) => {
        message.content.push({ type: 'text', text: '' });
        push({ type: 'text_start', contentIndex: 0, partial: message });
        for (const part of parts) {
          if (typeof part === 'function') { await part(); continue; }
          message.content[0].text += part;
          push({ type: 'text_delta', contentIndex: 0, delta: part, partial: message });
        }
        if (!unsigned) message.content[0].textSignature = JSON.stringify({ v: 1, id: 'fixture-answer', phase: 'final_answer' });
        push({ type: 'text_end', contentIndex: 0, content: message.content[0].text, partial: message });
        message.stopReason = 'stop';
      };
      void (async () => {
        try {
          const users = context.messages.filter(value => value.role === 'user');
          const last = context.messages.findLastIndex(value => value.role === 'user');
          unsigned = text(users.at(-1).content).startsWith('unsigned ');
          const prompt = text(users.at(-1).content).replace(/^unsigned /, '');
          // "flaky" fails once with an error Pi retries; "usage" reports the tokens of a context.
          if (prompt === 'flaky' && !flaked) { flaked = true; throw new Error('503 overloaded'); }
          if (prompt === 'usage') Object.assign(message.usage, { input: 1000, output: 200, cacheRead: 300, totalTokens: 1500 });
          const images = users.flatMap(value => typeof value.content === 'string' ? [] : value.content.filter(b => b.type === 'image'));
          appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify({ prompt, users: users.map(value => seen(value.content)), images: images.map(image => image.data), system: JSON.stringify([context.systemPrompt, ...context.messages.filter(value => value.role === "system")]) }) + "\n");
          const result = context.messages.slice(last + 1).find(value => value.role === 'toolResult');
          const [tool, ...rest] = prompt.split(' ');
          push({ type: 'start', partial: message });
          if (['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'mcp__fixture__lookup', 'program', 'agent', 'message_user', 'visualize', 'calls'].includes(tool) && !result) {
            const args = tool === 'agent' ? JSON.parse(rest.join(' ')) : tool === 'bash' ? { command: rest.join(' ') }
              : tool === 'write' ? { path: rest[0], content: rest.slice(1).join(' ') || 'written' }
              : tool === 'edit' ? { path: rest[0], edits: [{ oldText: 'written', newText: 'edited' }] }
              : tool === 'grep' ? { pattern: rest[0], path: '.' }
              : tool === 'find' ? { pattern: rest[0], path: '.' }
              : tool === 'program' ? { action: 'run', code: rest.join(' ') }
              : tool === 'message_user' ? { text: rest.join(' ') }
              : tool === 'visualize' ? { name: rest[0], html: rest.slice(1).join(' ') }
              : ['read', 'ls'].includes(tool) ? { path: rest[0] || '.' } : {};
            const call = { type: 'toolCall', id: 'fixture-' + Date.now(), name: tool, arguments: args };
            // `calls [[name, args], …]` makes these calls in one message.
            const more = tool === 'calls' ? JSON.parse(rest.join(' ')).map(([name, args], i) => ({ type: 'toolCall', id: `fixture-${Date.now()}-${i}`, name, arguments: args })) : [];
            message.content.push({ type: 'text', text: 'Working on it.', ...(unsigned ? {} : { textSignature: JSON.stringify({ v: 1, id: 'fixture-comment', phase: 'commentary' }) }) });
            push({ type: 'text_start', contentIndex: 0, partial: message });
            push({ type: 'text_end', contentIndex: 0, content: 'Working on it.', partial: message });
            for (const c of more.length ? more : [call]) {
              message.content.push(c);
              push({ type: 'toolcall_start', contentIndex: message.content.length - 1, partial: message });
              push({ type: 'toolcall_end', contentIndex: message.content.length - 1, toolCall: c, partial: message });
            }
            message.stopReason = 'toolUse';
          } else if (result) await say('done:' + tool);
          else if (prompt === 'hold') await say('held', () => new Promise(resolve => {
            release = resolve;
            options.signal?.addEventListener('abort', resolve, { once: true });
          }).then(() => options.signal?.throwIfAborted()), ':released');
          else await say('echo:', users.map(value => text(value.content)).join('|'));
          push({ type: 'done', reason: message.stopReason, message });
        } catch (error) {
          message.stopReason = options.signal?.aborted ? 'aborted' : 'error';
          message.errorMessage = error.message;
          push({ type: 'error', reason: message.stopReason, error: message });
        } finally { stream.end(); }
      })();
      return stream;
    },
  });
}
