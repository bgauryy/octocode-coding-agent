import type { AutocompleteItem } from "@octocodeai/octocode-tui";
import { getShellEnv } from "../../utils/shell.ts";
import { spawnProcess, spawnProcessSync } from "@octocodeai/octocode-common/child-process";
import { clipText } from "@octocodeai/octocode-common/clip";
import { cliRuntime, resolveOctocodeCli } from "./resolve.ts";

/** What `octocode <path> --help` lists: its commands and its options, each with a short description. */
export interface CliHelp {
	commands: Array<[string, string]>;
	options: Array<[string, string]>;
}

/** The indented lines of the `<heading>:` section of a help text, up to the next unindented line. */
function section(help: string, heading: string): string[] {
	const body = help.split(new RegExp(`^${heading}:$`, "m"))[1]?.split(/^\S/m)[0] ?? "";
	return body.split("\n");
}

/**
 * Reads the command and option lists from a help text in the common `Commands:` / `Options:` layout: a name, two or more
 * spaces and its description, or the description on the next, deeper-indented line. Anything else is ignored, so a
 * changed layout yields fewer completions, never an error.
 */
export function parseCliHelp(help: string): CliHelp {
	const commands = [
		...section(help, "Commands")
			.join("\n")
			.matchAll(/^ {2}(\S+)\s{2,}(.+)$/gm),
	].map(([, name, text]): [string, string] => [name, clipText(text.trim(), 60)]);
	const lines = section(help, "Options");
	const options: Array<[string, string]> = [];
	lines.forEach((line, index) => {
		const match = /^\s+(?:-\w,\s+)?(--[\w-]+)(?:[ =]<[^>]+>)?(?:\s{2,}(.+))?$/.exec(line);
		if (!match) return;
		const next = lines[index + 1]?.trim();
		const text = match[2] ?? (next && !next.startsWith("-") ? next : "");
		options.push([match[1], clipText(text, 60)]);
	});
	return { commands, options };
}

const helps = new Map<string, CliHelp>();
let warming: Promise<boolean> | undefined;

/**
 * Warms the root `octocode --help` cache asynchronously off the main thread, so TUI startup (`Bridge.greet`)
 * never blocks on a synchronous child process spawn. Resolves `true` when new command completions were cached.
 */
export function warmCliHelp(signal?: AbortSignal): Promise<boolean> {
	if (helps.has("")) return Promise.resolve(false);
	if (warming) return warming;
	const cli = resolveOctocodeCli();
	if (!cli) return Promise.resolve(false);
	const promise = new Promise<boolean>((resolve) => {
		let stdout = "";
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (warming === promise) warming = undefined;
			resolve(ok);
		};
		let child: ReturnType<typeof spawnProcess>;
		try {
			child = spawnProcess(cliRuntime(), [cli.bin, "--help"], {
				stdio: ["ignore", "pipe", "ignore"],
				env: getShellEnv(),
				windowsHide: true,
			});
		} catch {
			finish(false);
			return;
		}
		const onAbort = () => {
			try {
				child.kill();
			} catch {
				// Child already exited.
			}
			finish(false);
		};
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				// Child already exited.
			}
			if (!helps.has("")) helps.set("", { commands: [], options: [] });
			finish(false);
		}, 5000);
		timer.unref();
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.once("error", () => {
			if (!helps.has("")) helps.set("", { commands: [], options: [] });
			finish(false);
		});
		child.once("close", () => {
			if (signal?.aborted) {
				finish(false);
				return;
			}
			const parsed = parseCliHelp(stdout);
			helps.set("", parsed);
			finish(parsed.commands.length > 0);
		});
	});
	warming = promise;
	return promise;
}

/**
 * `octocode <path> --help`, run synchronously with a short timeout (completion is synchronous): its exit status and
 * output, or undefined when the CLI does not resolve.
 */
function runHelp(path: readonly string[]): { status: number | null; stdout: string } | undefined {
	const cli = resolveOctocodeCli();
	if (!cli) return undefined;
	const run = spawnProcessSync(cliRuntime(), [cli.bin, ...path, "--help"], {
		encoding: "utf8",
		timeout: 5000,
		env: getShellEnv(),
		windowsHide: true,
	});
	return { status: run.status, stdout: run.stdout ?? "" };
}

/**
 * The help of `octocode <path>`, read once per path and cached for the process; empty when the CLI does not resolve or
 * its help cannot be read. Only a help the CLI was run for is cached: while it does not resolve (a linked build being
 * rewritten), the next call looks again, which costs a few file checks, not a run. A run that failed or timed out stays
 * cached, so a CLI that hangs never blocks completion once per keystroke.
 */
function cliHelp(path: readonly string[]): CliHelp {
	const key = path.join(" ");
	const cached = helps.get(key);
	if (cached) return cached;
	const run = runHelp(path);
	const parsed = parseCliHelp(run?.stdout ?? "");
	if (run) helps.set(key, parsed);
	return parsed;
}

/**
 * Whether the CLI has a top-level command `word`: its help lists it, or the CLI accepts it unlisted (`help`), asked of
 * the CLI itself (`octocode <word> --help` exits 0). True when the help cannot be read: with no list to judge by, the
 * word goes to the CLI.
 */
export function isCliCommand(word: string): boolean {
	const { commands } = cliHelp([]);
	if (commands.length === 0 || commands.some(([name]) => name === word)) return true;
	return runHelp([word])?.status === 0;
}

/**
 * Completions for the `/octocode` arguments typed so far: the commands of the command path before the last word, or its
 * options when that word starts with `-`. A path is followed only through words the CLI's help lists as commands, so
 * free arguments (a JSON envelope) never run as a help lookup. Each value is the whole argument text, as the editor
 * replaces it.
 */
export function completeCliArgs(prefix: string): AutocompleteItem[] | null {
	const words = prefix.split(/\s+/);
	const partial = words.pop() ?? "";
	const path: string[] = [];
	for (const word of words) {
		if (!cliHelp(path).commands.some(([name]) => name === word)) return null;
		path.push(word);
	}
	const help = cliHelp(path);
	const head = path.length > 0 ? `${path.join(" ")} ` : "";
	const items = (partial.startsWith("-") ? help.options : help.commands)
		.filter(([name]) => name.startsWith(partial))
		.map(([name, description]) => ({ value: `${head}${name}`, label: name, ...(description ? { description } : {}) }));
	return items.length > 0 ? items : null;
}

/**
 * Like `completeCliArgs`, but never blocks the event loop on a cold empty-prefix probe (as `Bridge.greet` runs for
 * every registered slash command at startup): returns `null` immediately and warms the help cache in the background.
 */
export function completeCliArgsNonBlocking(prefix: string): AutocompleteItem[] | null {
	if (prefix === "" && !helps.has("")) {
		void warmCliHelp();
		return null;
	}
	return completeCliArgs(prefix);
}
