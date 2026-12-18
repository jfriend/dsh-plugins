# dsh-plugins

Plugin bundles for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) running the `acp` profile.

**Status:** `dsh-openrouter-cost` records OpenRouter `usage.cost` in session logs. `dsh-ask-operator` extends the MCP timeout for `ask_operator`.

## Bundles

### `dsh-openrouter-cost`

Records OpenRouter's exact `usage.cost` in dsh session logs (`session.v4.jsonl.zstd`), so an orchestrator that reads those logs can report the real provider cost instead of a rate-based estimate.

- Wraps `fetch` to observe OpenRouter responses and capture the chunk `id` and the final `usage` object. The clone is read in the background, so streaming tokens are not held back.
- Records `usage.cost` whenever `is_byok !== true` (including when `is_byok` is omitted) and `cost` is a finite number greater than or equal to zero. When `is_byok === true`, or the cost is missing or invalid, no cost is recorded.
- Attaches the cost to the usage chunk in the `llm/stream` waterfall, before the agent loop writes the session row. If the capture is still parsing when the stream finishes, that capture is awaited up to a short timeout.
- Hosts: `openrouter.ai` and its subdomains. Extra hosts can be added with plugin config `allowedHosts` or `extraHosts`, or with the `DSH_OPENROUTER_COST_ALLOWED_HOSTS` environment variable (comma-separated).
- Never fails a request. Capture errors are logged once at debug level and then ignored.

### `dsh-ask-operator`

Lets dsh ACP sessions use an orchestrator's `ask_operator` MCP question tool and wait for the answer.

- Wraps `Client.prototype.callTool` from `@modelcontextprotocol/client` (a peer dependency resolved to the copy installed with dsh). The default wait is 1,860,000 ms, just above a 30 minute operator question. `timeout` and `maxTotalTimeout` are both raised, and a caller-supplied longer timeout is kept.
- The longer wait applies only to the configured tool name (default `ask_operator`). Every other MCP tool keeps the options dsh passed. `servers` (default `["sortie-tools"]`) matches the connected server's reported `serverInfo.name`; an empty list allows every server. When the client reports no server name, the tool name is the only filter.
- The wrapper is installed once and reference-counted. Cordis `dispose` removes that activation and restores the original method when the last one is gone.
- At startup the plugin checks that `callTool` is present, writable, and configurable, then checks that the wrapper is actually installed. A failure is logged as a startup warning and the prototype is left unchanged, so `ask_operator` keeps dsh's 60 s MCP timeout. The installed dsh package is never edited.
- Adds a prompt section for `mcp__sortie-tools__ask_operator`: call it with `{ question, choices?, context? }` when a human decision is needed, and stop cleanly on `error.kind: "timeout"` instead of retrying.
- Does not mount `tool-ask-user`.

## Compatibility

| Bundle                | dsh version                   |
| --------------------- | ----------------------------- |
| `dsh-openrouter-cost` | `@deepseek-ai/dsh@0.3.0-rc.4` |
| `dsh-ask-operator`    | `@deepseek-ai/dsh@0.3.0-rc.4` |

## Install

Pin dsh, then add each bundle to the `acp` profile as the user that runs dsh, with that user's `DSH_HOME`:

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4

dsh plugin --profile acp add ./packages/dsh-openrouter-cost
dsh plugin --profile acp add ./packages/dsh-ask-operator

# Check that the bundle rows are present
dsh --profile acp --dump-config
```

A packed tarball or a git reference can be used instead of a local path.

## Development

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm build
pnpm test
```

## License

[MIT](./LICENSE)

## End-to-end harness

`test/e2e/` drives a real `dsh --profile acp` process over ACP stdio against a fake
OpenRouter-compatible SSE server and a fake streamable HTTP MCP server named
`sortie-tools` that exposes `ask_operator` with a configurable answer delay. It uses
only `127.0.0.1` and a fake key.

- `pnpm test` runs the fast scenarios. The spike check confirms the model is offered
  `mcp__sortie-tools__ask_operator`, that `ask_user_question` is absent, and that a quick
  answer is returned. The production-bundle checks install `packages/dsh-ask-operator`
  with `dsh plugin --profile acp add` into an isolated `DSH_HOME` and confirm three
  things: a Sortie timeout envelope (`success: false`, `error.kind: "timeout"`,
  `isError: false`) reaches the model once and the turn ends; `session/cancel` while
  `ask_operator` is pending aborts that MCP call; and the model request includes the
  ask-operator prompt section that names `mcp__sortie-tools__ask_operator`.
- `D2_SPIKE_LONG=1 pnpm test` also runs the spike scenarios that go past the 60 s
  default: without a plugin the call fails at about 60 s with `REQUEST_TIMEOUT`; with
  the spike fixture `test/e2e/fixtures/d2-spike-ask-wrapper` an answer after 68 s
  succeeds.
- `D2_E2E_LONG=1 pnpm test` also waits 65 s for an `ask_operator` answer through the
  production bundle and checks that the model receives
  `{"success":true,"data":{"answer","answered_by"}}`.

Build `packages/dsh-ask-operator` before the production-bundle scenarios (`pnpm build`
does this). The scenarios build that package themselves when `dist/` is missing.

Set `DSH_BIN` if `dsh` is not on `PATH`.
