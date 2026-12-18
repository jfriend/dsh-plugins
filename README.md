# dsh-plugins

Plugin bundles for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) running the `acp` profile.

**Status:** `dsh-openrouter-cost` is still a placeholder. `dsh-ask-operator` extends the MCP timeout for `ask_operator`.

## Bundles

### `dsh-openrouter-cost`

Records OpenRouter's exact `usage.cost` in dsh session logs (`session.v4.jsonl.zstd`), so an orchestrator that reads those logs can report the real provider cost instead of a rate-based estimate.

- Wraps `fetch` to observe OpenRouter responses and capture the chunk `id` and the final `usage` object.
- Records `usage.cost` whenever `is_byok !== true` (including when `is_byok` is omitted). When `is_byok === true`, no cost is recorded.
- Attaches the cost to the usage chunk in the `llm/stream` waterfall, before the agent loop writes the session row.
- Never fails or delays a request; capture errors are ignored.

### `dsh-ask-operator`

Lets dsh ACP sessions use an orchestrator's `ask_operator` MCP question tool and wait for the answer.

- Wraps `Client.prototype.callTool` from `@modelcontextprotocol/client` (a peer dependency resolved to the copy installed with dsh). The default wait is 1,860,000 ms, just above a 30 minute operator question. `timeout` and `maxTotalTimeout` are both raised, and a caller-supplied longer timeout is kept.
- The longer wait applies only to the configured tool name (default `ask_operator`). Every other MCP tool keeps the options dsh passed. `servers` (default `["sortie-tools"]`) matches the connected server's reported `serverInfo.name`; an empty list allows every server. When the client reports no server name, the tool name is the only filter.
- The wrapper is installed once and reference-counted. Cordis `dispose` removes that activation and restores the original method when the last one is gone.
- At startup the plugin checks that `callTool` is present, writable, and configurable, then checks that the wrapper is actually installed. A failure is logged and the prototype is left unchanged.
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

- `pnpm test` runs the fast scenario: the model is offered
  `mcp__sortie-tools__ask_operator`, `ask_user_question` is absent, and a quick answer
  is returned.
- `D2_SPIKE_LONG=1 pnpm test` also runs the scenarios that go past the 60 s default:
  without a plugin the call fails at about 60 s with `REQUEST_TIMEOUT`; with the spike
  fixture `test/e2e/fixtures/d2-spike-ask-wrapper` (installed through
  `dsh plugin --profile acp add`) an answer after 68 s succeeds. The fixture wraps
  `Client.prototype.callTool` from `@modelcontextprotocol/client`, declared as a peer
  dependency, and changes the timeout for `ask_operator` only.

Set `DSH_BIN` if `dsh` is not on `PATH`.
