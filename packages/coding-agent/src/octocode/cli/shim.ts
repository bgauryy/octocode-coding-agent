import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync, sha256 } from "@octocodeai/octocode-common/atomic-file";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { getAgentDir, getCliInvocation } from "../../config.ts";
import { resolveRustCoreAddonPath } from "../../core/rust-core/napi-bridge.ts";
import { RESEARCH_CLI } from "./research-cli.ts";
import { type OctocodeCli, cliRuntime, resolveOctocodeCli } from "./resolve.ts";
import {
	RM_GUARD_ALLOWS,
	RM_GUARD_ENV,
	RM_GUARD_MARK,
	RM_GUARD_OFF,
	RM_GUARD_REFUSES,
} from "../shared/rm-guard-protocol.ts";

const shQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
/** cmd.exe expands `%name%` even inside double quotes; `%%` is a literal `%` in a batch file. */
const cmdQuote = (text: string): string => `"${text.replace(/%/g, "%%")}"`;

/** The names the research CLI has in agent shells: `octocode-cli` (this agent's own name for it) and its package bin. */
const CLI_SHIM_NAMES = ["octocode-cli", RESEARCH_CLI.bin] as const;

/** The program an agent shell's `octocode` starts: the runtime and the leading arguments (entry script, loader flags). */
export type AgentInvocation = { command: string; prefix: string[] };

const posixShim = (what: string, command: string[]): string =>
	`#!/bin/sh\n# ${what}, written by Octocode Agent for agent shells.\nexec ${command.map(shQuote).join(" ")} "$@"\n`;
const cmdShim = (command: string[]): string => `@echo off\r\n${command.map(cmdQuote).join(" ")} %*\r\n`;

/** The program that checks a recursive `rm`: the runtime, its entry and the addon it asks (empty when there is none). */
export type RmGuardCommand = { runtime: string; entry: string; addon: string };

/** From source the entry is `rm-guard.ts`; the Node bundle ships it as `rm-guard.js` beside itself. */
export const rmGuardCommand = (runtime = cliRuntime()): RmGuardCommand => ({
	runtime,
	entry: fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./rm-guard.ts" : "./rm-guard.js", import.meta.url)),
	addon: resolveRustCoreAddonPath() ?? "",
});

/**
 * The `rm` of agent shells. A recursive one is checked first (`rm-guard.ts`) and does not run unless the check says so;
 * every other goes straight to the real `rm`, the next on the path that is no stand-in. The names go to the check on
 * stdin, so any byte in them survives, and to the real `rm` as they came. Git Bash passes them on as Windows paths.
 */
function rmShim(guard: RmGuardCommand, platform: NodeJS.Platform): string {
	const names = platform === "win32" ? 'cygpath -m -- "$@"' : `printf '%s\\0' "$@"`;
	const check = [guard.runtime, guard.entry, guard.addon].map(shQuote).join(" ");
	return `#!/bin/sh
# rm, checked before a recursive delete, written by Octocode Agent for agent shells.
recursive=
for word do
	case $word in
	--) break ;;
	--r*) recursive=1 ;;
	--*) ;;
	-*[rR]*) recursive=1 ;;
	esac
done
real=
rest=$PATH:
while [ -n "$rest" ]; do
	dir=\${rest%%:*}
	rest=\${rest#*:}
	[ -n "$dir" ] || dir=.
	if [ -f "$dir/rm" ] && [ -x "$dir/rm" ] && [ ! -e "$dir/${RM_GUARD_MARK}" ] && ! [ "$dir/rm" -ef "$0" ]; then
		real=$dir/rm
		break
	fi
done
if [ -z "$real" ]; then
	echo 'rm: command not found' >&2
	exit 127
fi
if [ -n "$recursive" ] && [ "$${RM_GUARD_ENV}" != ${RM_GUARD_OFF} ]; then
	${names} | NODE_OPTIONS= ${check} "$#" >&2
	case $? in
	${RM_GUARD_ALLOWS}) ;;
	${RM_GUARD_REFUSES}) exit 1 ;;
	*)
		echo 'rm: refused: the check of this recursive delete did not finish. Nothing was deleted.' >&2
		exit 1
		;;
	esac
fi
exec "$real" "$@"
`;
}

/**
 * The shim files, by name, for agent shells: `octocode` runs this coding agent (`agent`: the runtime and CLI entry that
 * started the session, from `getCliInvocation()`) and `octocode-cli` and `octocode-mcp` run the research CLI `cli` with `runtime`. Each is
 * a POSIX script everywhere (agent shells are bash, Git Bash on Windows) and a `.cmd` beside it on Windows. Without
 * `cli`, only `octocode`. `rm` (`rmShim`) and its mark come always, with no `.cmd`.
 */
export function shimFiles(
	cli: OctocodeCli | undefined,
	runtime: string,
	platform: NodeJS.Platform,
	agent: AgentInvocation,
	guard: RmGuardCommand,
): Record<string, string> {
	const agentCommand = [agent.command, ...agent.prefix];
	const files: Record<string, string> = {
		// Before `rm`, which another folder's stand-in would otherwise take for the real one.
		[RM_GUARD_MARK]: "",
		rm: rmShim(guard, platform),
		octocode: posixShim("Octocode Agent", agentCommand),
	};
	if (platform === "win32") files["octocode.cmd"] = cmdShim(agentCommand);
	if (cli) {
		for (const name of CLI_SHIM_NAMES) {
			files[name] = posixShim(`Octocode research CLI ${cli.version}`, [runtime, cli.bin]);
			if (platform === "win32") files[`${name}.cmd`] = cmdShim([runtime, cli.bin]);
		}
	}
	return files;
}

/**
 * Writes the shims and returns their folder: `<agent dir>/octocode-cli/<hash of the programs they start>`. The
 * folder holds nothing else, so no user file is ever replaced; sessions that resolve the same programs share it, and a
 * different runtime, bin, entry or addon (a checkout beside a release) gets its own. Each file is written atomically and only
 * when its content differs, so concurrent sessions never see a partial script.
 */
export function writeOctocodeShim(
	cli: OctocodeCli | undefined,
	root = path.join(getAgentDir(), "octocode-cli"),
	runtime = cliRuntime(),
	platform: NodeJS.Platform = process.platform,
	agent: AgentInvocation = getCliInvocation(),
	guard: RmGuardCommand = rmGuardCommand(runtime),
): string {
	const dir = path.join(
		root,
		sha256(
			[runtime, cli?.bin ?? "", guard.runtime, guard.entry, guard.addon, agent.command, ...agent.prefix].join("\0"),
		).slice(0, 16),
	);
	mkdirSync(dir, { recursive: true });
	for (const [name, content] of Object.entries(shimFiles(cli, runtime, platform, agent, guard))) {
		const file = path.join(dir, name);
		let current: string | undefined;
		try {
			current = readFileSync(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			current = undefined;
		}
		if (current !== content) atomicWriteFileSync(file, content, { mode: 0o755 });
	}
	return dir;
}

let shim: { dir?: string; cli?: boolean; error?: string } | undefined;

/**
 * The shim folder for agent shells, resolved and written once per process, failure included: a research CLI missing at
 * first use stays unavailable until restart (the `octocode` shim is written regardless). Undefined when the shims could
 * not be written (`octocodeShimError` says why). Never throws: `utils/shell.ts` calls it for every shell's path.
 */
export function octocodeShimDir(): string | undefined {
	if (!shim) {
		const failed = (error: unknown) => `Could not set up the octocode shim for agent shells: ${errorMessage(error)}`;
		let cli: OctocodeCli | undefined;
		shim = {};
		try {
			cli = resolveOctocodeCli();
		} catch (error) {
			shim.error = failed(error);
		}
		try {
			shim.dir = writeOctocodeShim(cli);
			shim.cli = cli !== undefined;
		} catch (error) {
			shim.error = failed(error);
		}
	}
	return shim.dir;
}

/** Why agent shells lack the shims (resolving the CLI or writing a shim failed); undefined when they have them. */
export function octocodeShimError(): string | undefined {
	octocodeShimDir();
	return shim?.error;
}

/**
 * Whether agent shells have `octocode-cli`, the research CLI: the dependency resolves and its shim is in place. Cheap
 * after the first call (cached for the process); the bash CLI guide reads it to list `octocode-cli` on PATH
 * (`files/bash/cli-guide.ts`).
 */
export function octocodeCliAvailable(): boolean {
	octocodeShimDir();
	return shim?.cli === true;
}
