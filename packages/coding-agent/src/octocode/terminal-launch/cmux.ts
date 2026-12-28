/**
 * Runs a command in a new cmux split (`new-split`) or workspace (`new-workspace`).
 * Outside tmux, cmux injects `CMUX_WORKSPACE_ID` (and `CMUX_SURFACE_ID` / `CMUX_SOCKET_PATH`) into its Ghostty terminals.
 */

import { execFile } from "node:child_process";
import { hasCmuxSession } from "@octocodeai/octocode-common/multiplexer";
import type { TmuxLaunchRequest, TmuxLaunchResult } from "./tmux.ts";

type CmuxRunner = (
	args: readonly string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<string>;

export type CmuxLaunchDependencies = {
	runner?: CmuxRunner;
	env?: NodeJS.ProcessEnv;
};

const CMUX_TIMEOUT_MS = 5000;

function shellQuote(arg: string): string {
	if (/^[A-Za-z0-9_./:@=-]+$/u.test(arg)) return arg;
	return `'${arg.replaceAll("'", "'\\''")}'`;
}

function buildCmuxShellCommand(request: TmuxLaunchRequest, includeCwd: boolean): string {
	const parts: string[] = [];
	if (includeCwd && request.cwd) {
		parts.push(`cd -- ${shellQuote(request.cwd)} &&`);
	}
	const envEntries = Object.entries(request.env ?? {}).filter(([, value]) => Boolean(value));
	if (envEntries.length > 0) {
		parts.push("env");
		for (const [key, value] of envEntries) {
			parts.push(`${key}=${shellQuote(value)}`);
		}
	}
	for (const arg of request.command) {
		parts.push(shellQuote(arg));
	}
	return parts.join(" ");
}

export function buildCmuxLaunchArgs(request: TmuxLaunchRequest, env: NodeJS.ProcessEnv): string[] {
	const args: string[] = [];
	const socket = env.CMUX_SOCKET_PATH?.trim();
	if (socket) args.push("--socket", socket);

	if (request.placement === "pane") {
		const direction = request.direction ?? "right";
		args.push("new-split", direction);
		const workspace = env.CMUX_WORKSPACE_ID?.trim();
		if (workspace) args.push("--workspace", workspace);
		const surface = env.CMUX_SURFACE_ID?.trim();
		if (surface) args.push("--surface", surface);
		if (request.focus === false) args.push("--focus", "false");
		args.push("--command", buildCmuxShellCommand(request, true));
		return args;
	}

	args.push("new-workspace");
	if (request.cwd) args.push("--cwd", request.cwd);
	for (const [key, value] of Object.entries(request.env ?? {})) {
		if (value) args.push("--env", `${key}=${value}`);
	}
	if (request.focus === false) args.push("--focus", "false");
	args.push("--command", request.command.map(shellQuote).join(" "));
	return args;
}

const runCmux: CmuxRunner = (args, { cwd, env, signal }) =>
	new Promise<string>((resolve, reject) => {
		execFile(
			"cmux",
			args,
			{ cwd, env, timeout: CMUX_TIMEOUT_MS, ...(signal ? { signal } : {}) },
			(error, stdout, stderr) => {
				if (error) {
					const detail = stderr?.trim() || error.message;
					reject(new Error(detail));
					return;
				}
				resolve(stdout);
			},
		);
	});

function parseCmuxHandle(stdout: string, placement: "pane" | "window"): string {
	const trimmed = stdout.trim();
	const okMatch = /^OK\s+(\S+)/u.exec(trimmed);
	if (okMatch?.[1]) return okMatch[1];
	const firstToken = trimmed.split(/\s+/u)[0];
	return firstToken || (placement === "pane" ? "split" : "workspace");
}

/** Starts `request.command` in a new cmux split (`pane`) or workspace (`window`) and returns its handle. */
export async function launchInCmux(
	request: TmuxLaunchRequest,
	dependencies: CmuxLaunchDependencies = {},
): Promise<TmuxLaunchResult> {
	const env = dependencies.env ?? process.env;
	if (!hasCmuxSession(env)) throw new Error("Not running inside cmux (CMUX_WORKSPACE_ID is not set).");
	const args = buildCmuxLaunchArgs(request, env);
	const run = dependencies.runner ?? runCmux;
	const stdout = await run(args, { cwd: request.cwd, env, ...(request.signal ? { signal: request.signal } : {}) });
	const id = parseCmuxHandle(stdout, request.placement);
	return { placement: request.placement, id };
}
