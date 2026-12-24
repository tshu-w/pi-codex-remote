# Codex Remote

Use Pi remotely through ChatGPT's Codex remote control.

## Usage

Install the plugin:

```sh
pi install git:github.com/tshu-w/pi-codex-remote
```

Run in Pi:

- `/codex-remote`: show the daemon and connection state
- `/codex-remote pair`: start the background daemon and show a pairing code: in a Pi terminal a QR code, which closes once the phone uses it; over RPC a link and a manual code
- `/codex-remote start`: start the daemon with the existing pairing, from a Pi terminal
- `/codex-remote stop`: stop the daemon

Pi sessions started while Codex Remote is on have a `visualize` tool: a visual it saves shows in the ChatGPT app at that point of the conversation. The plugin's `codex-remote` skill teaches the model to show local images, file links, and visuals there, and to read what a visual sends back.

After `pair` or `start`, the daemon starts with Pi and restarts after plugin updates, until `stop`.

Pairing requires a Codex login on the machine running Pi. State and logs default to `~/.local/state/pi/codex-remote/`.

## Interfaces in tool results

A tool result shows an interface in the ChatGPT app when its `details` has `mcpApp`, whichever tool gave it:

```ts
details.mcpApp = {
  v: 1,
  uri: "ui://pi/<tool>/<name>", // the same URI is the same interface: a new result replaces it where it was shown
  format: "fragment",          // HTML without <html>, <head>, or <body>
  path: "/…/<name>.html",       // the file, in the conversation's visualization folder, where the App finds it by name
  title?: string,
}
```

- `<name>` is lowercase letters, digits, and hyphens, and names one file of the conversation, whichever tool wrote it; the file is never inlined in the result.
- `content` stays the text the model and other clients get.
- What the interface sends back reaches the model as `<untrusted-input source="visualization">` or `<untrusted-input source="mcp_app">`.
- `visualize` writes this field; its results from before it still show.
- As an experiment, off by default, the App can render these interfaces as MCP Apps of a server `pi` instead: create the file `mcp-apps` in the state directory and restart the daemon. It then lists that server and answers `mcpServer/resource/read` with the conversation's files; remove the file and restart to turn it off.

## Limits

- Tasks and `!` commands use Pi's local permissions and extensions, without Codex sandboxing. Direct commands from Codex Remote run in the official Codex sandbox without network access.
- Codex Remote turns do not support Pi dialogs; confirmation, selection and input requests are cancelled unless a terminal is attached to the session's [pi-agents](https://github.com/tshu-w/pi-agents) host.
- With pi-agents, Codex Remote joins sessions running in its hosts, including turns started from the terminal. Otherwise, sessions open in another Pi are read-only until closed there.
- Without pi-agents, Pi exits once idle so a desktop Pi can open the session.
- Native subagent cards support [pi-agents](https://github.com/tshu-w/pi-agents). Subagent sessions are read-only; manage them from their parent session.
- Archiving and deleting move session files to the macOS Trash once no pi-agents host uses them. Unarchiving restores them; deleting also removes the thread from Codex Remote.

See [METHODS.md](METHODS.md) for supported interfaces.

## Development

`vendor/` tracks the Codex App's bundled app-server schema. With its `codex` executable on `PATH`, regenerate the protocol definitions and `METHODS.md`, then run the tests.

```sh
node scripts/update-protocol.mjs
node scripts/methods-doc.mjs > METHODS.md
npm test
npm run test:min-pi
```

`npm run test:min-pi` runs the tests again against the lowest Pi that `peerDependencies` allow, in a temporary copy, leaving `node_modules` and the lock file as they are; the type check runs against the latest Pi only, as Pi loads extensions without one. A change passes when both runs pass.

## License

[AGPL-3.0](LICENSE)
