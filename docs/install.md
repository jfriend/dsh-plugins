# Install and deploy

Linux is the tested deploy target (CI is `ubuntu-latest`, Node 22). The same commands apply on macOS when `dsh`, Node.js 22, and pnpm `10.34.6` are installed. Run every `dsh` command as the user that owns the daemon, with that user's `DSH_HOME`. Leave the existing launcher as `dsh --profile acp` and keep `DSH_TELEMETRY_DISABLED=1`.

Compatibility details and the upgrade checklist are in [compatibility.md](./compatibility.md).

## 1. Pin dsh

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
dsh --version
```

`dsh --version` must report `0.3.0-rc.4`. These bundles are not validated against any other dsh release.

## 2. Build the bundles

From a checkout of this repository:

```sh
pnpm install
pnpm build
```

`pnpm build` compiles each package with `tsc`. `dsh plugin add` loads `dist/index.js` (the `main` field) and `cordis.patch.yml`.

To install from a git tag instead of a local checkout, check out that tag, run the same two commands, and pass each package directory in the next step. A packed tarball of a package (its `files` list is `dist` and `cordis.patch.yml`) can be passed to `dsh plugin add` in place of the directory.

`dsh-ask-operator` treats `@modelcontextprotocol/client` as an optional peer. The published files do not include that package, and a production install should not place a second copy under the plugin directory. At startup the plugin resolves the ESM entry from the running `dsh` install (`dsh-mcp-client` first, then the `dsh` package) and imports that URL, so a leftover development copy next to the plugin cannot split `Client.prototype`. The startup log includes the resolved `moduleUrl`. If that URL is outside the dsh module tree, the plugin logs `dsh-ask-operator: ERROR:` and the wrap may miss dsh's client.

## 3. Add each bundle to the `acp` profile

```sh
dsh plugin --profile acp add /absolute/path/to/packages/dsh-openrouter-cost
dsh plugin --profile acp add /absolute/path/to/packages/dsh-ask-operator
```

The Cordis ids written by the bundles are `openrouter-cost` and `ask-operator`.

## 4. Verify

```sh
dsh plugin --profile acp list
dsh --profile acp --dump-config
```

`list` should include both package paths. `dump-config` should include rows `openrouter-cost` (`name: dsh-openrouter-cost`) and `ask-operator` (`name: dsh-ask-operator`).

On the next `dsh --profile acp` start, `dsh-ask-operator` logs an info line when `Client.prototype.callTool` was wrapped, or a warning that starts with `dsh-ask-operator: ERROR:` when the startup self-check could not wrap it. A warning means `ask_operator` still uses dsh's 60 second MCP timeout. The installed dsh package is never modified either way.

## 5. Configure

Plugin options live in the profile patch, `$DSH_HOME/profiles/acp/cordis.patch.yml`. Keys you omit keep the defaults below.

### `dsh-openrouter-cost`

| Option           | Default              | Meaning                                                                                                                                          |
| ---------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `allowedHosts`   | `[]`                 | Extra response hosts. `openrouter.ai` and its subdomains are always allowed. An entry may be a hostname, `host:port`, a URL, or `*.example.com`. |
| `extraHosts`     | `[]`                 | Alias of `allowedHosts`. Merged with `allowedHosts`; it does not replace them.                                                                   |
| `captureTtlMs`   | `300000` (5 minutes) | How long an unmatched capture is kept.                                                                                                           |
| `maxCaptures`    | `256`                | Maximum captures kept in memory.                                                                                                                 |
| `awaitTimeoutMs` | `2000`               | How long `llm/stream` waits for a background capture that is still parsing when `finish` arrives.                                                |

`DSH_OPENROUTER_COST_ALLOWED_HOSTS` is a comma- or whitespace-separated host list merged with both config lists. It does not replace `openrouter.ai`.

```yaml
- id: openrouter-cost
  config:
    allowedHosts:
      - 127.0.0.1
    awaitTimeoutMs: 2000
```

Only `POST`/`GET` URLs whose path contains `/chat/completions` or `/responses` are inspected. Capture failures are logged once at debug level and never fail the model request.

### `dsh-ask-operator`

There is no timeout environment variable. Set `timeoutMs` in plugin config.

| Option                   | Default                      | Meaning                                                                                                                                                                                                            |
| ------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `timeoutMs`              | `1860000` (31 minutes)       | Floor for `timeout` and `maxTotalTimeout` on the target tool. Minimum `1`. A caller-supplied longer timeout is kept.                                                                                               |
| `toolName`               | `ask_operator`               | MCP tool that waits longer. Pattern: 1–64 characters, `[A-Za-z0-9_-]`.                                                                                                                                             |
| `servers`                | `["sortie", "sortie-tools"]` | `serverInfo.name` values that receive the longer wait. An empty list allows every server. When the client reports no server name, the tool name is the only filter. Each name is 1–32 characters, `[A-Za-z0-9_-]`. |
| `maxTotalTimeoutMs`      | unset                        | Optional floor for `maxTotalTimeout`. The effective ceiling is at least the per-call `timeout`.                                                                                                                    |
| `resetTimeoutOnProgress` | unset                        | When set, forwarded as `resetTimeoutOnProgress`. When omitted, the caller's value is left as it was.                                                                                                               |

```yaml
- id: ask-operator
  config:
    timeoutMs: 1860000
    toolName: ask_operator
    servers:
      - sortie
      - sortie-tools
```

Every other MCP tool keeps the `timeout` dsh passed (60 seconds). The prompt section names `mcp__sortie__ask_operator` and `mcp__sortie-tools__ask_operator` when `toolName` and `servers` are at their defaults (`mcp__<server>__<toolName>` for each configured server).

## Launch

```sh
DSH_TELEMETRY_DISABLED=1 dsh --profile acp
```

Do not point this profile at a kind-level `token_rates` override for `agent-client-protocol` if you need the exact OpenRouter cost. See the operator note in the repository [README](../README.md).
