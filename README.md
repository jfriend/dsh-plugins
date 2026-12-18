# dsh-plugins

Plugin bundles for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) running the `acp` profile.

**Status:** early scaffold. Both bundles are placeholders; the implementations are tracked in this repository's issues.

## Bundles

### `dsh-openrouter-cost`

Records OpenRouter's exact `usage.cost` in dsh session logs (`session.v4.jsonl.zstd`), so an orchestrator that reads those logs can report the real provider cost instead of a rate-based estimate.

- Wraps `fetch` to observe OpenRouter responses and capture the chunk `id` and the final `usage` object.
- Records `usage.cost` whenever `is_byok !== true` (including when `is_byok` is omitted). When `is_byok === true`, no cost is recorded.
- Attaches the cost to the usage chunk in the `llm/stream` waterfall, before the agent loop writes the session row.
- Never fails or delays a request; capture errors are ignored.

### `dsh-ask-operator`

Lets dsh ACP sessions use an orchestrator's `ask_operator` MCP question tool and wait for the answer.

- dsh's MCP client times out tool calls after 60 seconds by default. This bundle extends the timeout for `ask_operator` calls only, so answers that take longer (the orchestrator may wait up to 30 minutes) can arrive.
- Runs a startup self-check and logs a warning if the timeout cannot be extended.
- Adds a prompt section telling the model to call `mcp__sortie-tools__ask_operator`.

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
