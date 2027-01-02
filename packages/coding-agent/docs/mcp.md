# MCP servers

MCP adds server-hosted tools to Octocode. MCP support is always on; you switch individual servers. The host supports tools only, not MCP resources or prompts. Octocode ships one default server, `octocode` (code research), and two opt-in servers, `browser` and `freellama`, which you turn on in `/mcp` (or `/settings enable mcp:browser`) and which then connect like any other server (the browser's tools are on demand in the main session: listed by name in the prompt, declared on first call or an `mcp` load, so the cached prompt does not change); this page covers how to turn servers on or off, never their tools. Details and rarely used options: [MCP reference](mcp-reference.md).

Each server owns its tool schemas and arguments. Octocode adds no required `reason` field to MCP calls: use it only when the tool declares it, with the type and requiredness that server defines. This applies to any configured server. Compact declarations retain field instructions that name a sibling selector and its value, such as `Only with view: matchOnly.` The full field descriptions are available through `mcp` with the `tools` intent.

```mermaid
flowchart LR
    C["mcp.json files<br/>user + trusted workspace"] --> S{"Does the agent's tool<br/>selection reach the server?"}
    S -- no --> N["Not started"]
    S -- yes --> K["Connect, read tools + instructions"]
    K --> P["Tools declared to the model<br/>as mcp__server__tool"]
    P --> R["Call, checked against the server's schema"]
```

## Add a server

In the terminal, open `/mcp` and choose **Add MCP**, or run `/mcp add`. The entry is available even when no servers are configured. In the web page opened from the Octocode terminal, open a **running session**, choose **Settings**, then **Add MCP**. Published read-only links cannot save. The form appears only after the session supplies its complete MCP registry; standalone daemon settings, disconnected sessions and older sessions without registry support explain this requirement before asking for credentials. Reconnect or reload the session if its registry is unavailable.

**In the terminal**, paste a JSON definition. The prompt shows where this page is. Accepted shapes:

| Paste                                                       | Result                                       |
| ----------------------------------------------------------- | -------------------------------------------- |
| `{"mcpServers":{"docs":{...}}}`                             | Every server in the object (several at once) |
| `{"docs":{...}}`                                            | Every named server in the object             |
| One server object, such as `{"command":"npx","args":[...]}` | A name prompt, then that server              |

A Markdown code fence around the paste is removed. An invalid paste is rejected with the JSON path of the problem, never the value. A literal `env` or header value gets a warning: prefer `${VAR}` references. Then choose **Save to**: **Global** or **This workspace** (offered only in a trusted folder; each option shows its file). Each server is shown with its security rating (the static scan `/security` shows later) before it is saved. Servers are saved off and unassigned and stay off until you approve them in `/security` and switch them on in `/harness mcp`.

Submit an empty paste for the field-by-field form: choose the scope, name the server and choose **Stdio** or **HTTP**. It shows the same security rating before saving, and **Edit fields** returns to the form with your input kept.

**In the web page**, the form has these steps:

1. Choose **Global** or **Trusted workspace**. For a workspace, select it in web settings first and grant folder trust from the terminal if needed.
2. Enter a unique server name and choose **Stdio** or **HTTP**.
3. Enter the transport fields below, then choose **Save MCP**. Cancel leaves configuration unchanged. Validation or save errors keep your input available for correction.

| Transport | Fields                                                                                                                                                                                          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stdio     | An executable name or path, plus a JSON array of argument strings, such as `["--port", "3000"]`. This is not a shell command line. Optional environment variables are a JSON object of strings. |
| HTTP      | An `http://` or `https://` Streamable HTTP URL. Optional headers are a JSON object of strings, such as `{"Authorization":"Bearer ${TOKEN}"}`.                                                   |

Environment and header values are saved to the configuration file but are not returned in the web save response. On POSIX systems, configuration files and their backups are written owner-only (`0600`), including existing permissive files. Newly created configuration directories are private; existing directory permissions are unchanged. Prefer environment references over literal credentials. Names already present in configuration or the current session's registry—including disabled registrations and equivalent tool namespaces (`my-server` and `my_server`)—are rejected rather than replaced. This checks the current session, not extensions that a different or future session might register.

If audit recording fails after a save, the page still reports **Saved** and shows an audit warning. The definition is on disk; do not retry it as a failed save.

**Saved does not mean applied.** New definitions are saved disabled and unassigned by default, from Add MCP, `/settings add mcp` and `octocode mcp add` alike. Saving does not launch a process, connect, sign in or approve anything, and a server `octocode mcp add` saves before Octocode's first security check stays not checked too. From a shell, approve it with `octocode security approve mcp:<name>` and switch it on with `octocode configuration enable mcp:<name>`. Run `/reload` in the session that should use the server, review it in `/security` (not checked/off until approved), then switch it on in `/harness mcp` (or the web Harness panel) and choose which agents get it on the `/mcp` → server → **Tools** page.

### Command-line configuration

The existing command-line path is also available:

```bash
octocode mcp add filesystem -- npx -y @modelcontextprotocol/server-filesystem .
octocode mcp list --check
octocode
```

Add `--local` (`-l`) to save to the workspace file `.octocode/mcp.json` instead of your user file; a workspace file loads only in a trusted project (`/trust add`, then `/reload` after editing). `/mcp` opens the manager (Add MCP, servers, tools, errors, sign-in).

## Configure servers

| Scope             | File                             |
| ----------------- | -------------------------------- |
| User              | `~/.octocode/mcp.json`           |
| Trusted workspace | `<workspace>/.octocode/mcp.json` |

With `OCTOCODE_HOME` or `OCTOCODE_CODING_AGENT_DIR` set, the user file is `mcp.json` in that directory, and `~/.octocode/mcp.json` is not read. `/mcp config` prints the paths in use.

```json
{
	"mcpServers": {
		"filesystem": {
			"command": "npx",
			"args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
		},
		"docs": {
			"url": "https://example.com/mcp",
			"headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
		}
	}
}
```

A `command` starts a local stdio server; a `url` uses streamable HTTP (legacy `"type": "sse"` is rejected). Keep credentials in environment variables. `/mcp config` shows the real paths and trust state. Other agents' files, interpolation and precedence: [reference](mcp-reference.md#configuration-and-precedence).

### Server groups

Every server belongs to one group, using the same words as [skills](skills.md#the-four-groups). The group shows on `/harness` and `/settings` rows, in `/status` and in the agent's `mcp` list.

| Group     | Where the server is defined                                                                                                   | Row example                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Core      | Built into Octocode: the default research server and the opt-in browser server                                                     | `Core · connected · 14 tools · direct · built in`           |
| Workspace | A trusted project file: `.octocode/mcp.json`, `.mcp.json`, `.agents/mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`       | `Workspace · connected · 3 tools · direct · …/.mcp.json`    |
| Global    | A user file (`~/.octocode/mcp.json`, Pi's, `~/.claude.json`, Codex `config.toml`, `~/.cursor/mcp.json`), or added by a plugin | `Global · connected · 5 tools · direct · plugin ~/kits/kit` |

Redefining a built-in server in `~/.octocode/mcp.json` moves it to Global. An override that only switches a server on or off keeps the group of the file that defines it. The skills collection has its own group (Octocode); MCP has no matching group.

To change an inherited server in one workspace only, write a control-only override (no `command` or `url`):

```json
{ "mcpServers": { "docs": { "enabled": false } } }
```

### Servers from Claude Code, Codex and Cursor

Octocode also reads `.agents/mcp.json`, the workspace `.mcp.json` and Pi's `mcp.json` files. Claude Code, Codex and Cursor servers stay off until you enable that harness, and then connect in the running session without a reload:

| Harness     | Enable                            | Reads                                              |
| ----------- | --------------------------------- | -------------------------------------------------- |
| Claude Code | `/settings enable harness:claude` | `~/.claude.json` (user and this project's servers) |
| Codex       | `/settings enable harness:codex`  | `~/.codex/config.toml`, `.codex/config.toml`       |
| Cursor      | `/settings enable harness:cursor` | `~/.cursor/mcp.json`, `.cursor/mcp.json`           |

Switching a harness on lists its skills, MCP servers and hooks with their [security review](permissions.md#security-review) ratings first, and writes nothing on cancel ([turning on a source](configuration.md#harnesses)).

Add `--local` to enable for this workspace only. A same-named server in an Octocode file wins. Formats: [files of other agents](mcp-reference.md#files-of-other-agents).

## Manage servers

| Need                      | In a session                                                          | In the shell                                                                             |
| ------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Browse state and tools    | `/mcp`, `/mcp list`, `/mcp tools`                                     | `octocode mcp list [--check]` (`--check` connects), `octocode mcp tools [server] [tool]` |
| Turn a server on or off   | `/settings enable\|disable mcp:docs`                                  | `octocode configuration enable\|disable mcp:docs`                                        |
| Add a definition          | `/settings add mcp`, or edit `mcp.json` and `/reload`                 | `octocode mcp add <server> -- <command> [args]` or `--url <url>`                         |
| Remove a definition       | `/settings remove`, or edit `mcp.json`                                | `octocode mcp remove <server> [-l]`                                                      |
| Sign in or out, reconnect | `/mcp login docs`, `/mcp logout docs`, `/mcp reconnect docs`          | `octocode mcp login docs [--timeout s]`, `octocode mcp logout docs`                      |
| Exposure and assignment   | `/mcp` → server → **Tools** → **Available to**, **Default for tools** | `octocode mcp exposure <server> <mode> [-l]`                                             |
| Show resolved config      | `/mcp config`                                                         | `octocode mcp config [--json]`                                                           |

`mcp add` options: `--env KEY=VALUE`, `--cwd`, `--header KEY=VALUE`, `--bearer-token-env-var`, `--oauth-client-id`, `--oauth-client-secret`, `--oauth-callback-port`, `--exposure direct|hidden`, `--description`. `/mcp enable|disable` and `octocode mcp enable|disable` are retired and print a hint to `/settings`; `/mcp assign` and `/mcp exposure` are retired and print where to go on the `/mcp` tools page. A server that is off shows `Off · turn on in /harness mcp` in `/mcp`.

### Default servers

| Server      | Default                                                                                                                          | Turn off                                                                                                        | Turn on again                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `octocode`  | on                                                                                                                               | `/settings disable mcp:octocode`, `OCTOCODE_MCP=0`, or `{ "mcpServers": { "octocode": { "enabled": false } } }` | `/settings enable mcp:octocode`; a file definition overrides `OCTOCODE_MCP=0`   |
| `graph`     | on, tools on demand in the main session (`@octocodeai/octocode-graph`)                                                           | `/settings disable mcp:graph`, `OCTOCODE_MCP_GRAPH=0`, or `{ "mcpServers": { "graph": { "enabled": false } } }` | `/settings enable mcp:graph`; a file definition overrides `OCTOCODE_MCP_GRAPH=0` |
| `browser`   | off; once on, on demand in the main session; a subagent gets it through the bundled `browser` or `desktop` role or a task's `servers` list | `/settings disable mcp:browser`                                                                                 | `/harness mcp`, `/settings enable mcp:browser`, or `OCTOCODE_MCP_BROWSER=1`     |
| `desktop`   | on while `cua-driver` is found (on `PATH`, or at `OCTOCODE_CUA_DRIVER_PATH`), assigned only to the bundled `desktop` subagent    | `/settings disable mcp:desktop`, or `OCTOCODE_MCP_DESKTOP=0`                                                    | `/settings enable mcp:desktop`                                                  |
| `freellama` | off                                                                                                                              | `/harness mcp`, `/settings disable mcp:freellama`, or `OCTOCODE_MCP_FREELLAMA=0`                                | `/harness mcp`, `/settings enable mcp:freellama`, or `OCTOCODE_MCP_FREELLAMA=1` |

The `octocode` server offers local, GitHub and package research tools to every agent except the `lean` role. It inherits your environment and reads `~/.octocode/.env` and `.octocoderc`. The agent supplies the workspace root and allowed paths.

- GitHub cloning is enabled by default. Set `OCTOCODE_ENABLE_CLONE=false` to hide `ghCloneRepo`.
- Set `OCTOCODE_ENABLE_SECURITY=true` to make `securityCheck` available for advisory lookups. Package name and version resolution through `artifactSearch` works independently.
- `clasify` appears when `OCTOCODE_TYPESAFE_KEY` is set.

`freellama` runs [FreeLlama](https://github.com/bgauryy/FreeLlama) (`@octocodeai/freellama-mcp-server`), which picks, runs and manages local Ollama models. It is off until you turn it on, even where Ollama is installed; Octocode then installs the pinned package from npm on its first launch. A switch you save in `/harness` or `/settings` wins over `OCTOCODE_MCP_FREELLAMA`. Ollama must be running for its tools to work. It serves the main session only: a subagent never starts it (no tools, no instructions in its prompt), unless its profile's `tools` names `mcp__freellama__*` or its task's `mcp` list names `freellama`. Its tools are `onDemand`: the prompt shows its instructions and lists each tool with its whole description, and the agent loads a tool's schema with the `mcp` tool or by calling it.

Octocode assigns each default server to agents in one place, shipped with it:

| Agent                                                                         | Default servers                                                                               |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| main session                                                                  | `octocode`, `graph` (tools on demand), `freellama` (once turned on), `browser` (once turned on; tools on demand); `desktop` is delegated |
| `general` (a task without a profile), `researcher`, `reviewer`, `implementer` | `octocode`                                                                                    |
| `browser`                                                                     | its page tools of `browser`, and `octocode`                                                   |
| `desktop`                                                                     | `desktop` and `octocode`                                                                      |
| `lean`                                                                        | none                                                                                          |

A profile of your own, including one that replaces a bundled role by name, gets only what its own `tools:` and its task name, plus `octocode`'s research tools unless it is lean.

Your own servers serve the main session. A subagent runs only the built-in servers its role is assigned above plus any server its profile's `tools:` names (`mcp__<server>__*`) or its task's `servers` list names; every other server, from your files, another tool's files, a plugin or the `mcp` tool, stays with the main session ([servers per task](mcp-reference.md#assign-servers-to-agents)).

Defining a server with the same name in `mcp.json` replaces the built-in launch. To switch MCP off for one run use `--no-mcp` (no servers connect, no MCP tools; subagents inherit it). The browser server and its permission rules: [reference](mcp-reference.md#built-in-mcp-host).

## Authenticate with OAuth

For a remote server without an `Authorization` header, configure `oauth.clientId` or set `oauth.clientRegistration` to `"cimd"` with `OCTOCODE_MCP_CLIENT_METADATA_URL`. Then run `/mcp login <server>` (or `octocode mcp login <server>`, or **Sign in** in `/mcp`). Tokens are stored outside `mcp.json`. Pre-registered clients, callback ports and provider sign-in: [authentication](mcp-reference.md#authentication).

## Discovery and agent context

Every tool of a selected server is declared to the model up front, and the servers share one cached prompt section, `mcps`, with a block per server (its name, the `mcp__<server>__*` prefix, its instructions). `/mcp` shows state; a server that is not ready appears as one line in the separate `mcp_status` section at the end of the prompt, so state changes do not disturb the cache. Raw `mcp.json`, commands, environment values, headers and tokens never reach agent context, but server-provided descriptions and instructions do. Disabled and unselected servers contribute nothing. How the block is rendered ([presentation modes](mcp-reference.md#presentation-modes)) and when it is refreshed ([connections and caching](mcp-reference.md#connections-and-caching)) are in the reference; [prompt caching](prompt-caching.md) explains the cost.

## Control tool exposure

Set `exposure` on a server, or `toolExposure` for individual tools (exact names or `*` patterns; exact wins):

| Value              | The agent sees                                                                                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `direct` (default) | The tool, declared up front                                                                                                                                                                                                                    |
| `deferred`         | The tool declared up front with its whole description, its field names and types, the few values a field allows, list bounds and required fields; its server's block lists its name, and the agent loads the schema detail with its `mcp` tool |
| `onDemand`         | Not declared at first: the block lists its name and whole description, and the tool's first call or a load with the `mcp` tool (intent `tools`) declares it after the cached prompt; `deferred` where the model cannot add tools that way      |
| `hidden`           | No callable tool; the server may stay connected                                                                                                                                                                                                |

```json
{
	"mcpServers": {
		"docs": { "url": "https://example.com/mcp", "toolExposure": { "delete_*": "hidden" } }
	}
}
```

The `mcpExposure` setting sets the default for servers that set none: `"direct"`, `"deferred"`, `"recent"` (a tool called in this working directory in the last 24 hours is direct, any other is deferred), `"usage"` (every tool is deferred; [usage-based promotion](how-it-works.md#usage-based-promotion) decides which on-demand tools start deferred) or `"auto:<bytes>"` (keeps servers direct in name order while their blocks fit the byte budget, then defers the rest). An agent without the `mcp` tool gets deferred servers in full. A deferred tool the session has called is declared in full from then on where the model can add the definition without resending its tool list ([reference](mcp-reference.md#exposure-and-results)). After a compaction, the input schemas of the deferred tools the session called (MCP and native) follow the summary as one hidden message, whole schemas only, most recent first. In the terminal, open `/mcp`, select the server, then **Tools** (Enter on a server row in `/harness mcp` opens the same page). **Default for tools** sets the server default, and each tool row opens a page of choices: `direct`, `deferred`, `onDemand`, `hidden`, or `server default` to remove its pin. Changes apply from the next session. More: [exposure and results](mcp-reference.md#exposure-and-results).

When a server tool declares an `outputSchema` and its `structuredContent` does not match it, the result still reaches the model with a short note naming the first mismatch (a tool that declares none is never checked).

The Tools panel of the [web Settings page](web-workspace.md#settings-page) lists every tool of each enabled server with its state in the running session and what decided it (a pin, the server's `exposure`, use in the last 24 hours, or the default), and pins one tool by saving its `toolExposure` entry. A pin applies from the next session.

## Assign servers to agents

By default every server is in the main agent's tool selection; a subagent runs only the servers its role or task names (above). Set `"defaultActive": false` to give a server only to agents whose selection names it (for example `mcp__docs__*` in a subagent profile's `tools:` or in `--tools`; `*` and `mcp__*` do not select it). In the terminal, `/mcp` → the server → **Tools** → **Available to** switches between `every agent` and only agents whose profile `tools:` names `mcp__<server>__` from the next session. A session whose selection does not reach a server never starts it and `/mcp` shows `not selected`. The `browser` server ships this way: the main agent delegates browser work to the `browser` subagent. Rules and examples: [assign servers to agents](mcp-reference.md#assign-servers-to-agents).

## Host and protocol support

| Supported                                                                                                                                                                             | Not supported                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| stdio and Streamable HTTP, stateful MCP up to `2025-11-25`, [resources and prompts](mcp-reference.md#resources-and-prompts), [elicitation forms](mcp-reference.md#requests-for-input) | Stateless `2026-07-28`, resource subscriptions, URL-mode elicitation, sampling, tasks, MCP Apps |

## Let the model manage servers

The agent's `mcp` tool can inspect tool schemas, list resources, read a resource URI from its originating server, and restart or stop a server for its session (restart also starts a stopped or failed one). Its list shows each server's group and configured description, like a skill entry: `octocode: connected · 14 tools · Core. Code search and read…`. Asked about one server, it also names where that server is defined (`Defined in: ~/.octocode/mcp.json` or `built in`). It never edits configuration; adding and removing stays with you. Subagents use separate connections. [Details and permissions](mcp-reference.md#model-management-and-permissions).

## Catalog caching

Tool catalogs and instructions are cached in memory. A reconnect refreshes tools; a dropped connection keeps them declared (calls fail until it returns); only stop, disable, removal and shutdown withdraw them. [Connection behavior](mcp-reference.md#connections-and-caching).
