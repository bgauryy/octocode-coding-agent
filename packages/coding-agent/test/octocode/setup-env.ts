import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { testCompileCacheDir } from "../helpers/compile-cache.ts";
import { keepWorkerTitle } from "../helpers/worker-title.ts";
import { registerRustModelPlanner } from "../../src/core/rust-core/model-planner.ts";
import { registerTestRunHostParent } from "../helpers/run-host-parent.ts";

keepWorkerTitle();
registerTestRunHostParent();

// Tests that call `packages/ai` without building a model runtime still need model policy decided: the app registers the
// Rust planner when it creates a runtime (`core/model-runtime/create.ts`), so the suite registers the same one.
registerRustModelPlanner();

// A suite started from inside Octocode (or one of its subagents) inherits that session's OCTOCODE_* identity and settings: start from none, so results never depend on who ran the tests.
// The run's own test markers (`OCTOCODE_TEST_*`, `vitest.tmp.global.ts`) and explicit E2E selections stay: the former
// guard the real agent database, and the latter select the documented browser and full-soak cases.
for (const name of Object.keys(process.env))
	if (
		name.startsWith("OCTOCODE_") &&
		!name.startsWith("OCTOCODE_TEST_") &&
		name !== "OCTOCODE_E2E_CHROME" &&
		name !== "OCTOCODE_E2E_SOAK" &&
		name !== "OCTOCODE_RUST_CORE_ADDON"
	)
		delete process.env[name];

// `DEBUG=true` (set by `yarn dev`) turns on the debug feature and its prompt section, which no test expects.
delete process.env.DEBUG;

// Tests must never touch the user's real home: ~/.octocode (its agent database is shared with every running Octocode), the
// skills and host configuration discovered under it. A test that blanks OCTOCODE_HOME falls back to <HOME>/.octocode/octocodecode,
// which is also temporary. Set before any module that reads either is imported.
// The folder trust gate ignores a trusted subtree that contains the home folder, so HOME sits beside the temporary
// directory the projects are created in (test/home-guard.global.ts makes one per run), never inside it.
const userHome =
	process.env.VITEST_TEST_USER_HOME ?? fs.mkdtempSync(path.join(path.dirname(os.tmpdir()), "octocode-test-userhome-"));
process.env.HOME = userHome;
process.env.USERPROFILE = userHome;
// The offline check after a network failure would send DNS lookups: tests answer it as online unless they set it.
process.env.OCTOCODE_NETWORK_PROBE ??= "online";
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
// Tests that "restore" OCTOCODE_HOME/OCTOCODE_AGENT_DB restore these per-worker temporary paths, so late async work stays sandboxed.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-test-home-"));
process.env.OCTOCODE_HOME = home;
delete process.env.OCTOCODE_AGENT_DB;
// Nor the user's real ~/.octocode/agent: settings, credentials and sessions live there.
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-test-agent-"));
process.env.OCTOCODE_CODING_AGENT_DIR = agentDir;
// The folder trust gate reads the agent database (under OCTOCODE_HOME here). Like a developer who trusted their code folder,
// the suite saves one subtree grant on the temp folder every test project is created in, recorded the way a user's "trust the
// parent" answer is, through a throwaway child folder; untrusted cases use their own dir.
const anchor = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-test-anchor-"));
const { grantFolder } = await import("../../src/octocode/trust/grants.ts");
grantFolder(anchor, "parent", { source: "command", surface: "cli" });
// The grant loaded the agent database modules; a test file's `vi.mock` of a node module (`node:child_process`) must apply to
// the copies it imports, not to ones this file already bound to the real module.
vi.resetModules();
// A fake Octocode never runs the Octocode server: no server process or first-prompt wait unless a test opts in (e2e runs the
// real server; mcp.test.ts passes its own env).
process.env.OCTOCODE_MCP = "0";
// Nor the graph server: a test opts in when it wants `@octocodeai/octocode-graph`.
process.env.OCTOCODE_MCP_GRAPH = "0";
// Nor the FreeLlama server, which is on by default wherever `ollama` is on PATH (a developer machine, say).
process.env.OCTOCODE_MCP_FREELLAMA = "0";
// Nor Cua Driver (the `desktop` server), enabled wherever `cua-driver` is on PATH: a test never drives a developer's desktop.
process.env.OCTOCODE_MCP_DESKTOP = "0";
// Nor the browser server, a default that the main session selects on demand: a test's `<mcps>` section and server count hold
// only the servers it configures. Real-process cases (`e2e-real-process-harness.ts`) build their own environment, so the
// browser tests there keep the server.
process.env.OCTOCODE_MCP_BROWSER = "0";
// Nor a browser window: `/web`, `/backlog` and an item link give the page's address (`browser/app-window.ts`), in this
// process and in every process it starts with this environment. A test of the real launch passes its own launchers.
process.env.OCTOCODE_OPEN_BROWSER = "0";
// Every process a test starts boots the CLI from TypeScript source, about 2 s of CPU each with nothing cached. Node's compile
// cache (keyed by file content and Node version, so a changed file is never served stale) halves that, and the folder sits
// beside the per-run temporary directory so later runs start warm too. Processes read it from the environment they are given.
process.env.NODE_COMPILE_CACHE = testCompileCacheDir();
// No models.dev requests from tests; the catalog is tested with an injected fetch.
process.env.OCTOCODE_MODELS_DEV = "0";
// File paths become OSC 8 links when the terminal supports them; a suite started from Ghostty or iTerm2 would otherwise
// render different bytes than one started from CI. Tests of links pass `enabled` or set the capability themselves.
process.env.OCTOCODE_HYPERLINKS = "0";

// `vi.waitFor` gives up after 1 s unless told otherwise. The suite polls for work done by child processes, sockets and
// git (journal lines, a started peer, a released lease), which takes longer than that when the machine is far more
// loaded than it has cores. The limit only decides when a condition that never comes is reported: a condition that
// holds returns at the next 50 ms check, so a call that passes its own `timeout` keeps it.
const WAIT_FOR_TIMEOUT_MS = 20_000;
const waitFor = vi.waitFor.bind(vi);
vi.waitFor = (callback, options) =>
	waitFor(callback, typeof options === "number" ? options : { timeout: WAIT_FOR_TIMEOUT_MS, ...options });
