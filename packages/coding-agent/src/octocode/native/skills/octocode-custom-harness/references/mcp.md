Read when creating or refining a local MCP server or its agent-facing contract.

# MCP development

Before approval, inspect existing servers and scripts and design the smallest useful tool surface. Prefer local stdio for a workspace-owned process. Propose the server's scope, executable, dependencies, tool names, input/output contracts, access and lifecycle; a new general-purpose shell wrapper usually adds no capability.

## Scaffold after approval

Prefer a minimal scaffold from the [official server guide](https://modelcontextprotocol.io/docs/develop/build-server) and [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk); include that choice in the proposal. Verify the destination is new and remains inside the approved `.octocode/mcp/` parent; reject traversal and symlink escapes. Do not overwrite an existing project or run a fetched generator before approval.

If the user requests `npx @modelcontextprotocol/create-server <project-name>`, explain that the publisher has [archived the generator](https://github.com/modelcontextprotocol/create-typescript-server) and [deprecated the package](https://www.npmjs.com/package/@modelcontextprotocol/create-server). If approved, run a reviewed, pinned version from the approved parent and inspect/update its output for the installed SDK before enabling it. Do not silently replace the user's chosen generator.

Before approval, inspect the repository's package manager, workspace membership, install hooks and lockfile effects. In this repository Yarn owns the lockfile: plan any root workspace entry and shared lockfile changes needed for the nested server; do not assume a new package can install independently or create another lockfile. Pin dependencies, separate domain logic from transport, and register the built executable with absolute paths or an explicit supported working directory. Avoid downloading or building on every server start.

## Bundled starter for a small server

After approval, copy the [commented server](../assets/mcp-stdio-v2/server.mjs), [pinned manifest](../assets/mcp-stdio-v2/package.json) and [protocol smoke test](../assets/mcp-stdio-v2/server.test.mjs) into the approved new project. The source keeps instructions, a task-triggered description, bounded schemas and a harmless `measure_text` handler together. Comments explain the decisions beside the code; replace the package name, server identity, tool name and operation with the approved contract instead of retaining an unused demo tool. Keep a companion SKILL.md separate.

The starter uses the split SDK server package 2.3.1, Zod 4.6.7 and test client 2.4.0 with Node 24.15 or newer. These are its tested dependency choices, not a claim about the latest releases. Inspect compatibility before changing them; do not mix legacy `@modelcontextprotocol/sdk/...` imports into this starter. After the approved dependency setup, run `node server.mjs --help` and `node --test server.test.mjs` from the copied project; the tests start disposable stdio processes and perform no registration. Runtime help and startup do not download dependencies.

Keep a small pure server in one source file when that makes its contract easy to compare. Split filesystem access, subprocess management or shared domain logic when they need their own boundaries and tests; preserve the repository's file-size rules. The template's tiny synchronous operation demonstrates refusal before cancelled work, not cancellation during long-running I/O: when adding such work, pass the request signal to it and add timeout, active-cancellation and cleanup tests.

## Contract and implementation

| Surface             | Required decision/check                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Server instructions | Explain purpose, workflow, scope, prerequisites and constraints; keep task-specific data out of stable instructions.                  |
| Tool descriptions   | State the task trigger, meaningful effects and returned evidence; distinguish overlapping tools and make failures actionable.         |
| Input schemas       | Describe fields, units, defaults, enums and bounds; validate at runtime; handle empty/oversized inputs and unknown keys deliberately. |
| Output schemas      | Define structured results and pagination; match declared schemas, distinguish partial/error results, and bound bytes.                 |
| Permissions         | Enforce path/network/credential boundaries in code and the host; annotations describe behavior and never authorize it.                |
| Execution           | Support cancellation, deadlines and cleanup; bound concurrency and caches; define retries and idempotency for mutations.              |
| Transport           | Reserve stdout for stdio protocol traffic; use stderr for logs, avoid secrets, and close children/listeners on exit.                  |
| Compatibility       | Check current SDK and host support, stable names, namespaced collisions, versioning and migrations for changed contracts.             |

Reuse Octocode's MCP configuration, client, registry and lifecycle. Application integration goes through the MCP package's public API; a generated server is its own project, not a second host connection manager. Own local server text can be refined with approval; do not rewrite another server's declarations inside the host.

Test the built server through initialization, tools/list and tools/call, including schema rejection, cancellation and shutdown. Use an approved local client or the [MCP Inspector](https://github.com/modelcontextprotocol/inspector); launching either executes the server and must be within the approved test scope. Then follow the discovery and verification branches from the entry.
