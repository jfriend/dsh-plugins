# dsh-plugins

Plugin bundles for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) running the `acp` profile. Both bundles are pure Cordis plugins: they register through `cordis.patch.yml` and do not modify the installed `dsh` package.

| Bundle                | Package                        | What it does                                                                                                                                              |
| --------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dsh-openrouter-cost` | `packages/dsh-openrouter-cost` | Copies OpenRouter `usage.cost` onto the session-log usage row when the cost rule matches.                                                                 |
| `dsh-ask-operator`    | `packages/dsh-ask-operator`    | Raises the MCP client timeout for `ask_operator` only, and injects prompt guidance for `mcp__sortie__ask_operator` and `mcp__sortie-tools__ask_operator`. |

Install steps, profile config, and environment variables: [docs/install.md](docs/install.md). Tested versions and the upgrade checklist: [docs/compatibility.md](docs/compatibility.md).

## Compatibility

| Component                      | Tested version                                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `@deepseek-ai/dsh`             | `0.3.0-rc.4` (pin this exact release)                                                                                      |
| Node.js                        | 22 (root `engines.node` is `>=22`; CI uses Node 22). The dsh pin's own `engines.node` is `^24.22.3 \|\| >=26.13.1`.        |
| `@modelcontextprotocol/client` | `2.2.0` (optional peer of `dsh-ask-operator`: `>=2.2.0 <3.0.0`; the wrapped copy is the one resolved from the dsh install) |
| pnpm                           | `10.34.6`                                                                                                                  |

`dsh-ask-operator` runs a startup self-check on `Client.prototype.callTool`. If a future dsh build moves that method, makes it non-writable, or loads a different `@modelcontextprotocol/client` instance, the plugin logs `dsh-ask-operator: ERROR: ... keeps the default MCP timeout` and leaves the prototype unchanged. `dsh-openrouter-cost` has no equivalent probe: if `globalThis.fetch` is no longer the function pi-ai uses, costs are simply not recorded. After any dsh upgrade, re-check the log format (`session.v4`), the `llm/stream` usage/finish layout, fetch plumbing, and MCP client resolution. The full list is in [docs/compatibility.md](docs/compatibility.md).

## Build and install

From this repository, with Node.js 22:

```sh
pnpm install
pnpm build
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
```

As the daemon user, with that user's `DSH_HOME` set to the home the daemon actually uses:

```sh
dsh plugin --profile acp add "$PWD/packages/dsh-openrouter-cost"
dsh plugin --profile acp add "$PWD/packages/dsh-ask-operator"

dsh plugin --profile acp list
dsh --profile acp --dump-config
```

`list` should show both directories. `dump-config` should list the `openrouter-cost` and `ask-operator` rows. A packed tarball or a checkout of a git tag (built the same way) can replace the local path. Install the built package directory or tarball; do not add a separate `@modelcontextprotocol/client` next to `dsh-ask-operator`. The plugin resolves the copy that ships with dsh.

Keep the existing launcher and telemetry setting:

```sh
DSH_TELEMETRY_DISABLED=1 dsh --profile acp
```

### Configuration

Options are keys under each plugin id in `$DSH_HOME/profiles/acp/cordis.patch.yml`. Omitted keys use the defaults.

`dsh-openrouter-cost`:

| Option           | Default                                                                  |
| ---------------- | ------------------------------------------------------------------------ |
| `allowedHosts`   | `[]` (extra hosts only; `openrouter.ai` and its subdomains stay allowed) |
| `extraHosts`     | `[]` (merged with `allowedHosts`)                                        |
| `captureTtlMs`   | `300000`                                                                 |
| `maxCaptures`    | `256`                                                                    |
| `awaitTimeoutMs` | `2000`                                                                   |

`DSH_OPENROUTER_COST_ALLOWED_HOSTS` is a comma- or whitespace-separated list of extra hosts, merged with `allowedHosts` and `extraHosts`. It does not turn off `openrouter.ai`.

`dsh-ask-operator` (no environment variable overrides the timeout):

| Option                   | Default                                                  |
| ------------------------ | -------------------------------------------------------- |
| `timeoutMs`              | `1860000`                                                |
| `toolName`               | `ask_operator`                                           |
| `servers`                | `["sortie", "sortie-tools"]` (empty array: every server) |
| `maxTotalTimeoutMs`      | unset (floor becomes the effective per-call timeout)     |
| `resetTimeoutOnProgress` | unset (caller's value is kept)                           |

```yaml
- id: openrouter-cost
  config:
    allowedHosts:
      - 127.0.0.1
- id: ask-operator
  config:
    timeoutMs: 1860000
    servers:
      - sortie
      - sortie-tools
```

Worked examples and host-pattern rules are in [docs/install.md](docs/install.md).

## Operator note: `dsh-openrouter-cost`

The bundle records OpenRouter's `usage.cost` into the session log (`session.v4.jsonl` or `session.v4.jsonl.zstd`) as `data.usage.cost` only when both of these are true:

- `is_byok !== true`, which includes responses that omit `is_byok`
- `cost` is a finite number and `cost >= 0`

`is_byok: true` is left untouched. A missing usage object, or a missing, negative, `NaN`, infinite, or non-numeric `cost`, records nothing. The value is attached to the `llm/stream` usage chunk before the agent loop writes the `assistant/message` row. Capture runs on a clone of the response body and never fails the model request.

### Sortie `token_rates`

When Sortie runs `dsh --profile acp`, it can take the per-turn cost from the ACP session log (`data.usage.cost`). A kind-level `token_rates` entry for `agent-client-protocol` replaces that reported cost with a static rate estimate, so the exact OpenRouter figure is not what Sortie reports. Do not configure that `token_rates` entry for this agent kind if the logged OpenRouter cost is the number you want.

## Operator note: `dsh-ask-operator`

This bundle is a plugin only. It wraps `Client.prototype.callTool` on the `@modelcontextprotocol/client` instance already loaded with dsh, reference-counts that wrap, and restores the original method when the last activation disposes. It never patches files in the installed dsh package. If the startup self-check cannot wrap `callTool`, it logs a warning and dsh's 60 second timeout stays in place for every tool, including `ask_operator`.

The default wait is `1,860,000` ms (31 minutes): Sortie's default operator wait is 30 minutes, plus a one-minute margin so the MCP client does not abort first. Override it with plugin config `timeoutMs` (see the table above). There is no `DSH_ASK_OPERATOR_TIMEOUT_MS` variable. `timeout` and `maxTotalTimeout` are both raised to at least that floor, and a caller-supplied longer timeout is kept.

Only calls whose tool name is `ask_operator` (or your `toolName`) and whose `serverInfo.name` is in `servers` use the longer wait. Every other MCP tool keeps the options dsh passed, including the 60 second timeout. If the client reports no server name, the tool name is the only filter. A call whose server name is outside the allowlist is logged once and keeps its existing timeout.

On startup the plugin registers a system-prompt section (name `ask-operator`, alongside the MCP server sections). With the defaults, that text tells the model to call `mcp__sortie__ask_operator` or `mcp__sortie-tools__ask_operator` with `{ question, choices?, context? }` when a human decision is needed, to treat the tool text as a JSON envelope (`success: true` with `data.answer`, or `success: false` with `error.kind` of `"timeout"`, `"cancelled"`, or `"invalid_input"`), and to stop cleanly on `"timeout"` instead of retrying. The public tool name follows `mcp__<server>__<toolName>`. The plugin does not mount `tool-ask-user`.

`dsh-ask-operator` loads `@modelcontextprotocol/client` from the running dsh install, not from a copy that happens to sit in the plugin directory. The startup log includes the resolved module URL.

## Development and testing

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm build
pnpm test
```

`pnpm typecheck` is `tsc --noEmit` in each package plus `tsconfig.test.json`. `pnpm lint` is `prettier --check .`. `pnpm test` is `vitest run` and includes package tests plus `test/d1-spike` and `test/e2e`. End-to-end tests need `dsh` `0.3.0-rc.4` on `PATH` (or `DSH_BIN` pointing at that binary). They use `127.0.0.1` and a fake key only.

`pnpm test` skips the long waits. To also wait 65 seconds for an `ask_operator` answer through the production bundle and check that the model receives `{"success":true,"data":{"answer","answered_by"}}`:

```sh
D2_E2E_LONG=1 pnpm test
```

`D2_SPIKE_LONG=1 pnpm test` is separate. It runs the spike scenarios past the 60 second default (a bare dsh call fails at about 60 seconds with `REQUEST_TIMEOUT`; the fixture under `test/e2e/fixtures/d2-spike-ask-wrapper` accepts an answer after 68 seconds). It does not replace `D2_E2E_LONG`.

Build `packages/dsh-ask-operator` before the production-bundle scenarios. `pnpm build` does that. Those scenarios also build the package themselves when `dist/` is missing.

## License

[MIT](./LICENSE)
