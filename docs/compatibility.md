# Compatibility

Both bundles are tested together against one dsh release. A newer dsh can load them and still miss the behavior they depend on. Re-run the checks below after any dsh upgrade before relying on recorded costs or long `ask_operator` waits.

## Matrix

| Component                       | Tested version         | Role                                                                                                                                                                   |
| ------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@deepseek-ai/dsh`              | `0.3.0-rc.4`           | Host. Install this exact version.                                                                                                                                      |
| Node.js                         | 22 (`engines`: `>=22`) | CI runs Node 22. Session logs may be multi-frame zstd; `zlib.zstdDecompressSync` returns only the first frame before Node 22.15.                                       |
| `@modelcontextprotocol/client`  | `2.2.0`                | Optional peer of `dsh-ask-operator`: `>=2.2.0 <3.0.0`. The copy resolved from the dsh install is the one that is wrapped. This repository's dev dependency is `2.2.0`. |
| `@deepseek-ai/schemastery`      | `~3.20.1`              | Validates plugin config for both bundles.                                                                                                                              |
| pnpm                            | `10.34.6`              | Workspace package manager (`packageManager` in the root `package.json`).                                                                                               |
| pi-ai (`@earendil-works/pi-ai`) | `1.10.0`               | The model client inside the tested dsh build. Not a direct dependency of these bundles.                                                                                |

`dsh-openrouter-cost` and `dsh-ask-operator` are both at `0.0.0` in this repository.

`@deepseek-ai/dsh@0.3.0-rc.4` declares `engines.node` as `^24.22.3 || >=26.13.1`. This repository's CI still installs that pin on Node 22 and runs the test suite there. For a long-running daemon, use a Node release that satisfies dsh's `engines` field.

## What each bundle assumes

### `dsh-openrouter-cost`

- The `acp` profile's provider route is `openrouter` (or another route whose completion URL is on `openrouter.ai`, a subdomain, or an extra allowed host). pi-ai calls `globalThis.fetch`. Replacing that function is what the bundle observes. It does not patch files inside the installed dsh package.
- Completion URLs match `/chat/completions` or `/responses` and use `http:` or `https:`. Streaming is detected from the response `content-type`, not the request `Accept` header.
- The `llm/stream` waterfall emits a `usage` chunk and a later `finish` chunk whose `replayState.response.responseId` is the provider generation id. That id is the primary match key. `x-session-id` / `options.sessionId` is only a fallback, and pi-ai sends `x-session-id` only when it detects an OpenRouter route and cache retention is not `none`.
- The agent loop writes `data.usage` on the `assistant/message` row from the annotated usage chunk, producing `data.usage.cost` in `session.v4.jsonl` or `session.v4.jsonl.zstd` under `$DSH_HOME/sessions`.

### `dsh-ask-operator`

- `@modelcontextprotocol/client` is resolved from the running dsh module tree (`dsh-mcp-client`, then the dsh package) and imported by that ESM URL, so it is the same module instance dsh uses. `Client.prototype.callTool` is an own property that is writable and configurable. A second copy under the plugin directory is ignored while dsh is the host.
- dsh passes a 60 second `timeout` on every `callTool`. The wrapper raises `timeout` and `maxTotalTimeout` only for the configured tool (default `ask_operator`).
- `ctx.effect` is present so the wrapper is reference-counted and removed on dispose. `systemPrompt.section` is present so the prompt section is registered (order follows `MCP_SERVERS` when `getSectionOrder` exists, otherwise `3100`).
- The bundle does not mount `tool-ask-user` and does not edit the installed dsh package.

## Upgrade checks

After changing the dsh pin, the Node version, or the MCP client major line:

1. **Log format.** Confirm new sessions are still `session.v4.jsonl` or `session.v4.jsonl.zstd`, and that an `assistant/message` row still carries `data.usage` plus `data.message.source.replayState.response.responseId`.
2. **Stream layout.** Confirm `llm/stream` still yields a `usage` chunk and a `finish` chunk with `replayState.response.responseId`, and that those chunks are not frozen (the bundle copies the usage chunk before attaching `cost`).
3. **Fetch plumbing.** Confirm pi-ai still uses `globalThis.fetch` for `POST <baseURL>/chat/completions` and that a wrapper installed in the plugin `apply` function observes that call. A private undici dispatcher that bypasses `globalThis.fetch` would silently record nothing.
4. **MCP client resolution.** Start `dsh --profile acp` and read the `dsh-ask-operator` startup line: it includes the resolved `@modelcontextprotocol/client` module URL, which must be the copy dsh imported. On startup, `dsh-ask-operator` logs either `wrapped Client.prototype.callTool for ask_operator from <moduleUrl>` or `ERROR: ... keeps the default MCP timeout`. A warning means `callTool` moved, is no longer writable, the module instance differs, or the resolved URL is outside the dsh module tree. Other MCP tools then stay on dsh's 60 second timeout, and `ask_operator` does too.
5. **Re-run tests** in [install.md](./install.md) (`pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`) with `dsh` `0.3.0-rc.4` on `PATH`. The opt-in long run is `D2_E2E_LONG=1 pnpm test`.
