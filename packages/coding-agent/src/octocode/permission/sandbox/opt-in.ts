import { AsyncLocalStorage } from "node:async_hooks";
import type { McpSandboxPort, StdioWrappedLaunch } from "../../../../../mcp/src/api.ts";
import type { SandboxedLaunch } from "../../../utils/command-sandbox.ts";
import type { PermissionMode } from "../mode.ts";
import { executorPolicy, sandboxPolicy, sandboxTempDir } from "./policy.ts";
import { type SandboxPrompts, SrtCommandSandbox } from "./srt.ts";

/** What an opted-in process's policy follows: the session's permission mode and who answers its network questions. */
export interface OptInSession {
	mode: () => PermissionMode;
	prompts: SandboxPrompts | undefined;
}

/** The opt-in sandbox state of one session: its policy source, its sandbox and the codemode executor's. */
interface OptInSlots {
	session?: OptInSession;
	sandbox?: SrtCommandSandbox;
	/** The codemode executor's sandbox, for the workspace and readable folders it was made for (`executorSandboxLaunch`). */
	executor?: { key: string; sandbox: SrtCommandSandbox };
}

const processSlots: OptInSlots = {};
const scoped = new AsyncLocalStorage<OptInSlots>();
const slots = (): OptInSlots => scoped.getStore() ?? processSlots;

/**
 * A scope for one more session in this process (a subagent's run host): inside it the opt-in sandbox state is the
 * scope's own, so the session's start does not replace the process's policy and prompts. Every `run` is the same session.
 */
export function createOptInSandboxScope(): { run<T>(fn: () => T): T } {
	const own: OptInSlots = {};
	return { run: (fn) => scoped.run(own, fn) };
}

/** The session whose mode and questions opted-in hooks and MCP servers follow from now on. */
export function setOptInSandboxSession(mode: () => PermissionMode, prompts: SandboxPrompts | undefined): void {
	const own = slots();
	own.session = { mode, prompts };
	own.sandbox = undefined;
	own.executor = undefined;
}

/** The policy source the caller's opt-in sandbox follows, if a session set one. */
export const currentOptInSandboxSession = (): OptInSession | undefined => slots().session;

/** A word the POSIX shell reads back unchanged. */
export const shellWord = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * Wraps `command`, a `/bin/sh -c` script, for a process that opted into the sandbox (a hook's or an MCP server entry's
 * `sandbox: true`). It applies whatever `sandbox.mode` says, with the policy of an agent shell command started in `cwd`:
 * writes in that folder's workspace and the temporary folders, no reads of credentials, network through the proxy by
 * permission mode. Before a session starts the policy is `workspace`'s and nothing answers a new host, so every host
 * beyond loopback is refused. A sandbox that cannot start throws: an opted-in process never runs unsandboxed.
 */
export async function optInSandboxLaunch(command: string, cwd: string, what: string): Promise<SandboxedLaunch> {
	const own = slots();
	const current = own.session;
	own.sandbox ??= new SrtCommandSandbox(
		(folder) => sandboxPolicy(folder, { setting: "on", mode: current?.mode() ?? "workspace", env: process.env }),
		{ ...(current?.prompts ? { prompts: current.prompts } : {}), allowsUnsandboxed: false },
	);
	const launch = await own.sandbox.wrap({ shell: "/bin/sh", shellArgs: ["-c"], viaStdin: false, command, cwd });
	if (!launch) throw new Error(`The command sandbox did not cover ${what}; it was not started.`);
	return launch;
}

async function wrapStdio(launch: {
	command: string;
	args: readonly string[];
	cwd: string;
}): Promise<StdioWrappedLaunch> {
	const script = ["exec", ...[launch.command, ...launch.args].map(shellWord)].join(" ");
	const wrapped = await optInSandboxLaunch(script, launch.cwd, `the MCP server ${launch.command}`);
	return { file: wrapped.file, args: wrapped.args, env: wrapped.env, release: wrapped.release };
}

/**
 * Wraps `command`, a `/bin/sh -c` script, for the `codemode` executor with `executorPolicy`: no writes, reads only of
 * `readable`, and the session's network questions, which nothing in the executor's scripts can raise (they have no
 * network API). It starts in the system temporary folder, since the workspace is closed to it; `workspace` is the
 * session's folder the policy is worked out for. Like every opted-in process it never runs unsandboxed: a sandbox that
 * cannot start throws.
 */
export async function executorSandboxLaunch(
	command: string,
	workspace: string,
	readable: readonly string[],
): Promise<SandboxedLaunch> {
	const key = JSON.stringify([workspace, readable]);
	const own = slots();
	// Publish a cold sandbox synchronously. Concurrent first launches must
	// share it. After replacing one, check again in case a sibling won the race.
	while (own.executor && own.executor.key !== key) {
		const previous = own.executor;
		await previous.sandbox.close();
		if (own.executor === previous) own.executor = undefined;
	}
	if (!own.executor) {
		const current = own.session;
		own.executor = {
			key,
			sandbox: new SrtCommandSandbox(() => executorPolicy(workspace, readable), {
				...(current?.prompts ? { prompts: current.prompts } : {}),
				allowsUnsandboxed: false,
			}),
		};
	}
	const launch = await own.executor.sandbox.wrap({
		shell: "/bin/sh",
		shellArgs: ["-c"],
		viaStdin: false,
		command,
		cwd: sandboxTempDir(),
	});
	if (!launch) throw new Error("The command sandbox did not cover the codemode executor; it was not started.");
	return launch;
}

/**
 * The session ended: stops the sandbox library that opted-in processes and `codemode` executors started, once the last
 * of them ends (`SrtCommandSandbox.close`). With `sandbox.mode` off the session has no command sandbox to close it, and
 * the library's proxy and log monitor would keep a finished print run alive.
 */
export async function closeOptInSandboxes(): Promise<void> {
	const own = slots();
	const started = [own.sandbox, own.executor?.sandbox].filter((each): each is SrtCommandSandbox => each !== undefined);
	own.sandbox = undefined;
	own.executor = undefined;
	await Promise.all(started.map((each) => each.close()));
}

/** The sandbox of a stdio MCP server whose entry sets `sandbox: true` (`optInSandboxLaunch`). */
export const mcpSandboxPort: McpSandboxPort = { wrapStdio };
