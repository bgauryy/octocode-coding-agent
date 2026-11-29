import os from "node:os";
import { Value } from "typebox/value";
import {
	ResearchConfigListSchema,
	type ResearchConfigCommand,
	type ResearchConfigList,
} from "@octocodeai/octocode-contracts/config";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { type OctocodeCli, resolveOctocodeCli } from "../cli/resolve.ts";
import { ConfigWriteError } from "./config-write.ts";
import { runResearchCli } from "./research-cli.ts";

export interface ResearchConfigOptions {
	/** The research CLI to run; tests point it at a fixture. */
	resolveCli?: () => OctocodeCli | undefined;
	timeoutMs?: number;
}

type Repo = { root?: string } | undefined;

const MISSING = "The octocode research CLI is not available, so its settings cannot be read or changed.";

function cliOrThrow(options: ResearchConfigOptions): OctocodeCli {
	const cli = (options.resolveCli ?? resolveOctocodeCli)();
	if (!cli) throw new ConfigWriteError(501, MISSING);
	return cli;
}

/** The project folder counts: its own settings files are among the CLI's sources. */
const workingFolder = (repo: Repo): string => repo?.root ?? os.homedir();

/** The first non-empty line the CLI wrote to stderr, short enough to show; it names a missing binary and how to rebuild it. */
const firstLine = (stderr: string): string =>
	redactSecrets((stderr.split("\n").find((entry) => entry.trim()) ?? "").trim().slice(0, 300));

/**
 * The CLI's `config list --json` for the workspace, with every credential's value removed here: whatever the CLI
 * printed, a row with `credential: true` leaves with `value: null`. A failed, late or malformed answer throws.
 */
export async function listResearchConfig(repo: Repo, options: ResearchConfigOptions = {}): Promise<ResearchConfigList> {
	const cli = cliOrThrow(options);
	const run = await runResearchCli(cli.bin, ["config", "list", "--json"], {
		cwd: workingFolder(repo),
		timeoutMs: options.timeoutMs,
	});
	if (run.timedOut) throw new Error("The research CLI did not answer in time.");
	if (run.code !== 0 || run.truncated)
		throw new Error(firstLine(run.stderr) || "The research CLI could not list its settings.");
	let parsed: unknown;
	try {
		parsed = JSON.parse(run.stdout);
	} catch {
		throw new Error("The research CLI answered with text that is not JSON.");
	}
	if (!Value.Check(ResearchConfigListSchema, parsed)) throw new Error("The research CLI's settings list is invalid.");
	return {
		settings: parsed.settings.map((row) => ({
			...row,
			value: row.credential ? null : row.value,
		})),
		diagnostics: parsed.diagnostics.map((entry) => ({
			severity: entry.severity,
			message: entry.message,
			...(entry.source_path === undefined ? {} : { source_path: entry.source_path }),
		})),
	};
}

/**
 * Sets or unsets one key the CLI itself lists. The value goes to the child's stdin (never argv), and the CLI writes the
 * user's `.env`; nothing here reads or writes a settings file. Answers with the fresh list.
 */
export async function writeResearchConfig(
	command: ResearchConfigCommand,
	repo: Repo,
	options: ResearchConfigOptions = {},
): Promise<ResearchConfigList> {
	const cli = cliOrThrow(options);
	const known = await listResearchConfig(repo, options);
	if (!known.settings.some((row) => row.key === command.key))
		throw new ConfigWriteError(400, "That is not a research setting.");
	const argv = command.action === "set" ? ["config", "set", command.key, "--stdin"] : ["config", "unset", command.key];
	const run = await runResearchCli(cli.bin, argv, {
		cwd: workingFolder(repo),
		input: command.action === "set" ? command.value : undefined,
		timeoutMs: options.timeoutMs,
	});
	if (run.timedOut) throw new ConfigWriteError(504, "The research CLI did not answer in time.");
	if (run.code !== 0) {
		// Its message may quote what was sent: show the first line with the value cut out.
		const line = firstLine(run.stderr);
		const safe = command.action === "set" ? line.split(command.value).join("…") : line;
		throw new ConfigWriteError(502, safe || "The research CLI refused the change.");
	}
	return listResearchConfig(repo, options);
}
