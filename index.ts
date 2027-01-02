import * as piPackage from "@earendil-works/pi-coding-agent";
import { keyHint, resizeImage, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Loader, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import QRCode from "qrcode";
import { codeVersion, control, paths, setEnabled, start } from "./src/daemon.mjs";
import { createLiveSessionRegistry } from "./src/live-sessions.mjs";
import { registerForkCommand } from "./src/fork-command.mjs";
import { registerInjectCommand } from "./src/inject-command.mjs";
import { registerRevertCommand } from "./src/revert-command.mjs";
import * as files from "./src/handlers/files.mjs";
// By namespace too: readFragment is newer than the rest (see below).
import * as visualize from "./src/visualize.mjs";
const { saveVisualization, VISUALIZE_DESCRIPTION, VISUALIZE_TOOL } = visualize;
import { takeMark, unmarked, VIA, wrapForModel } from "./src/via.mjs";

const version = codeVersion().then(value => ({ value }), error => ({ error }));
const actions = [
  { value: "start", label: "start", description: "Start the background daemon" },
  { value: "pair", label: "pair", description: "Pair a device" },
  { value: "stop", label: "stop", description: "Stop the background daemon" },
];

export default function codexRemote(pi: ExtensionAPI) {
  registerRevertCommand(pi);
  registerInjectCommand(pi);
  // buildSessionProjection came after the lowest Pi this supports.
  registerForkCommand(pi, { SessionManager: piPackage.SessionManager, buildSessionContext: piPackage.buildSessionContext, buildSessionProjection: (piPackage as { buildSessionProjection?: unknown }).buildSessionProjection });
  const liveSessions = createLiveSessionRegistry();
  // Any session may be viewed in the ChatGPT app once Codex Remote is on; the tool table is fixed for the session. A Pi
  // that loaded files.mjs before it could check visualization folders keeps that module, and gets the tool when it restarts.
  if (existsSync(paths().enabled) && typeof (files as { visualization?: unknown }).visualization === "function") pi.registerTool({
    name: VISUALIZE_TOOL, label: "Visualize", description: VISUALIZE_DESCRIPTION,
    // A Pi that loaded visualize.mjs before the parameters moved there keeps that module until it restarts.
    parameters: ((visualize as { VISUALIZE_PARAMETERS?: unknown }).VISUALIZE_PARAMETERS ?? { type: "object", properties: { name: { type: "string" }, html: { type: "string" }, path: { type: "string", description: "Absolute path of a file that holds the fragment, instead of `html`." } }, required: ["name"], additionalProperties: false }) as never,
    async execute(_id, params: { name: string; html?: string; path?: string }, _signal, _update, ctx) {
      if ((params.html === undefined) === (params.path === undefined)) throw new Error("Give exactly one of `html` and `path`.");
      // A Pi that loaded visualize.mjs before it read files keeps that module until it restarts.
      const read = (visualize as { readFragment?: (stateDir: string, path: string) => Promise<string> }).readFragment;
      if (params.path !== undefined && typeof read !== "function") throw new Error("Reading a fragment from a file needs Pi restarted.");
      const html = params.path === undefined ? params.html : await read!(paths().state, params.path);
      const path = await saveVisualization(paths().state, ctx.sessionManager.getSessionId(), params.name, html);
      // As any tool's result shows an interface (README, "Interfaces in tool results").
      return { content: [{ type: "text", text: path }], details: { name: params.name, path, mcpApp: { v: 1, uri: `ui://pi/${VISUALIZE_TOOL}/${params.name}`, format: "fragment", path } } };
    },
    // The terminal shows the name and the path, never the fragment.
    renderCall: (args: { name?: unknown }, theme) => new Text(`${theme.fg("toolTitle", theme.bold(VISUALIZE_TOOL))} ${theme.fg("accent", `${typeof args?.name === "string" ? args.name : ""}.html`)}`, 0, 0),
    renderResult: (result, _options, theme) => new Text(theme.fg("muted", result.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n")), 0, 0),
  });
  pi.on("model_select", (_e, ctx) => {
    const p = paths();
    if (existsSync(p.enabled) && existsSync(p.socket)) void control("settingsChanged", p, { sessionId: ctx.sessionManager.getSessionId() }).catch(() => {});
  });
  pi.on("session_start", (_e, ctx) => {
    // The record also says that this extension takes the App's mark out of user messages.
    liveSessions.register({ sessionFile: ctx.sessionManager.getSessionFile(), sessionId: ctx.sessionManager.getSessionId(), via: 1 });
    if (ctx.mode === "rpc" && process.env.PI_CODEX_REMOTE_RPC === "1") {
      ctx.ui.setStatus("codex-remote-model-scope", JSON.stringify(ctx.scopedModels.map(({ model }) => ({ provider: model.provider, id: model.id }))));
      const { defaultThinkingLevel, modelThinkingLevels } = pi.getSettings() as { defaultThinkingLevel?: string; modelThinkingLevels?: Record<string, string> };
      ctx.ui.setStatus("codex-remote-thinking", JSON.stringify({ defaultThinkingLevel, modelThinkingLevels }));
    } else if (existsSync(paths().enabled)) {
      void (async () => {
        const loaded = await version;
        if ("error" in loaded) throw loaded.error;
        const status = await start({ auto: true });
        if (status?.version && status.version !== loaded.value) await control("retire", undefined, { version: loaded.value });
      })().catch((e: Error) => { if (ctx.mode === "tui") ctx.ui.notify((e as NodeJS.ErrnoException).code === "START_TIMEOUT" ? e.message : `Codex Remote did not start: ${e.message}`, "warning"); });
    }
  });
  pi.on("session_shutdown", (e, ctx) => {
    // A reload may come back without this extension: until it registers again, the record says nothing of the mark.
    if (e.reason === "reload") liveSessions.register({ sessionFile: ctx.sessionManager.getSessionFile(), sessionId: ctx.sessionManager.getSessionId() });
    liveSessions.shutdown(e.reason);
  });
  // A user message from the App arrives marked; the mark comes out before Pi stores or shows it, and stays on the
  // message, which the model sees in a <user-message> tag. The live-session record says this Pi takes it out.
  pi.on("message_start", e => takeMark(e.message));
  // On the request as Pi sends it, the other messages as they are and where they are: a `context` change would fold Pi's
  // system messages into the first; and the hooks of extensions loaded before this one, as pi-tape's, find each message
  // as the session stores it. One loaded after gets the App's messages in their tag: pi-tape, loaded so, would put a
  // memory update that follows such a message before it.
  pi.on("context_with_system", e => e.messages.some(m => (m as { via?: unknown }).via === VIA) ? { messages: e.messages.map(wrapForModel) } : undefined);
  pi.on("input", async (e, ctx) => {
    const own = e.source === "rpc" ? undefined : unmarked(e.text);
    if (own !== undefined) return { action: "transform", text: own, images: e.images };
    if (e.source !== "rpc" || !e.images?.length || pi.getSettings().images?.autoResize === false) return;
    for (const img of e.images) {
      if (!await resizeImage(Buffer.from(img.data, "base64"), img.mimeType, ctx.model?.inputLimits?.images?.resize).catch(() => null)) {
        ctx.ui.notify("Codex Remote rejected image: it could not be decoded within the selected model's image limits.", "error");
        return { action: "handled" };
      }
    }
  });
  pi.registerCommand("codex-remote", {
    description: "Connect ChatGPT to Pi: start, pair, stop; without an action, show the status",
    getArgumentCompletions: prefix => { const items = actions.filter(a => a.value.startsWith(prefix.trim())); return items.length ? items : null; },
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg && !actions.some(a => a.value === arg)) return ctx.ui.notify("Usage: /codex-remote start|pair|stop", "error");
      // Without an action, the status.
      const action = arg || "status";
      if (ctx.mode !== "tui" && (action === "start" || (action === "pair" && !ctx.hasUI))) return ctx.ui.notify("Enable and pair Codex Remote from a Pi terminal.", "error");
      let loader: Loader | undefined;
      if (ctx.mode === "tui") {
        const msg = action === "status" ? "Checking Codex Remote status…" : action === "stop" ? "Stopping Codex Remote…" : "Starting Codex Remote…";
        ctx.ui.setWidget("codex-remote-progress", (tui, theme) => Object.assign(loader = new Loader(tui, t => theme.fg("accent", t), t => theme.fg("muted", t), msg), { dispose: () => loader?.stop() }));
      }
      try {
        if (action !== "status") await setEnabled(action !== "stop");
        if (action === "pair") {
          await start();
          loader?.setMessage("Preparing pairing code…");
          const p = await control("pair");
          const details = [`Manual code: ${p.manualCode || "unavailable"}`, `Expires: ${new Date(p.expiresAt).toLocaleString(undefined, { timeZoneName: "short" })}`, "Codex Remote tasks use Pi's local permissions, without Codex sandboxing."];
          if (ctx.mode !== "tui") return ctx.ui.notify(["Codex Remote · open on the phone to pair:", p.url, ...details].join("\n"), "info");
          const qr = await QRCode.toString(p.url, { type: "terminal", small: true });
          ctx.ui.setWidget("codex-remote-progress", undefined);
          const outcome = await ctx.ui.custom<"paired" | "expired" | undefined>((_t, _th, kb, done) => {
            const poll = setInterval(() => void control("pairStatus", undefined, { pairingCode: p.pairingCode }).then(({ claimed }) => { if (claimed) done("paired"); }, () => {}), 2000);
            const expiry = setTimeout(() => done("expired"), Math.max(0, Date.parse(p.expiresAt) - Date.now()));
            const lines = ["Codex Remote · scan to pair", ...qr.trimEnd().split("\n"), ...details, `(${keyHint("tui.select.cancel", "to close")})`];
            return {
              render: (w: number) => lines.map(l => truncateToWidth(` ${l}`, w)), invalidate() {},
              handleInput(d: string) { if (kb.matches(d, "tui.select.cancel") || kb.matches(d, "tui.select.confirm")) done(undefined); },
              dispose() { clearInterval(poll); clearTimeout(expiry); },
            };
          });
          if (outcome === "paired") ctx.ui.notify("Codex Remote paired", "info");
          else if (outcome === "expired") ctx.ui.notify("Pairing code expired. Run /codex-remote pair for a new one.", "warning");
          return;
        }
        if (action === "stop") { await control("stop"); return ctx.ui.notify("Codex Remote stopping", "info"); }
        const s = action === "start" ? await start() : await control("status");
        ctx.ui.notify(`Codex Remote: ${s.status}${s.error ? ` · ${s.error}` : ""}\nLog: ${s.log}`, s.error ? "warning" : "info");
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // A daemon that is not running: news for stop and the status, a failure for pair.
        if (!["ENOENT", "ECONNREFUSED"].includes((e as NodeJS.ErrnoException).code || "")) ctx.ui.notify(msg, "error");
        else if (action === "stop") ctx.ui.notify("Codex Remote is already stopped.", "info");
        else ctx.ui.notify("Codex Remote is stopped. Run /codex-remote start.", action === "status" ? "info" : "error");
      } finally { if (ctx.mode === "tui") ctx.ui.setWidget("codex-remote-progress", undefined); }
    },
  });
}
