# dsh-plugins

Plugin bundles for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) running the `acp` profile.

**Status:** `dsh-openrouter-cost` records OpenRouter `usage.cost` in session logs. `dsh-ask-operator` is still a placeholder.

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
