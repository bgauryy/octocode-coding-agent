import path from "node:path";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { isChangeTool } from "../../../core/tools/tool-names.ts";
import { appliedFileOutcomes, diffStats } from "../../shared/file-outcomes.ts";

/** What the footer says about the session's work, from the tool results it saw. */
export interface WorkTally {
	outputs?: { count: number; last?: string };
	sources?: { web: number; files: number; mcp: number };
	changes?: {
		added: number;
		modified: number;
		deleted: number;
		plus: number;
		minus: number;
		/** The one file changed, when exactly one was and `state` was given a `cwd`: its path (relative to it) and its lines. */
		only?: { path: string; plus: number; minus: number };
	};
}

/** The part of a `tool_result` event the tally reads. */
export interface ToolOutcome {
	toolName: string;
	input: unknown;
	details: unknown;
	isError: boolean;
}

type Change = "added" | "modified" | "deleted";

/** Tools whose calls read a file by `path`. */
const READ_TOOLS = new Set(["read"]);
/** Tools whose results carry the report a child saved (`details.reportArtifact.path`). */
const REPORT_TOOL = "agent";
const MCP_PREFIX = "mcp__";

const string = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/** A path relative to `cwd` when under it, else as stored. */
function shown(file: string, cwd: string | undefined): string {
	if (!cwd || !path.isAbsolute(file)) return file;
	const relative = path.relative(cwd, file);
	return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file;
}

/**
 * Counts, per session, the files its tools changed (net: a file created and deleted again counts nowhere), the reports
 * saved, and the pages, files (by resolved path) and MCP tools it consulted, each distinct. Tracks facts only: the client decides how to say them.
 */
export class SessionTally {
	private readonly files = new Map<string, Change>();
	/** Where a relative `read` path starts: the session's folder. */
	private cwd = process.cwd();
	/** Lines added and removed per file. */
	private readonly lines = new Map<string, { plus: number; minus: number }>();
	private readonly outputs = new Set<string>();
	private lastOutput: string | undefined;
	private readonly web = new Set<string>();
	private readonly read = new Set<string>();
	private readonly mcp = new Set<string>();

	/** Starts over for a session working in `cwd` (the base of the relative paths its tools read). */
	reset(cwd?: string): void {
		if (cwd !== undefined) this.cwd = cwd;
		this.files.clear();
		this.lines.clear();
		this.outputs.clear();
		this.lastOutput = undefined;
		this.web.clear();
		this.read.clear();
		this.mcp.clear();
	}

	/** Reads one finished tool call; returns whether the tally changed. */
	tool(call: ToolOutcome): boolean {
		if (call.isError) return false;
		const { toolName: name } = call;
		const input = isRecord(call.input) ? call.input : {};
		if (isChangeTool(name)) return this.changed(call.details);
		if (name === REPORT_TOOL) return this.report(call.details);
		if (name === "web") {
			const target = string(input.url) ?? string(input.query);
			return target !== undefined && this.add(this.web, target);
		}
		if (READ_TOOLS.has(name)) {
			const file = string(input.path);
			return file !== undefined && this.add(this.read, path.resolve(this.cwd, file));
		}
		if (name.startsWith(MCP_PREFIX)) {
			return this.add(this.mcp, name);
		}
		return false;
	}

	/** A report a child saved, named by a message the session received (a background child's report). */
	message(details: unknown): boolean {
		return this.report(details);
	}

	/** `cwd`: names the one changed file (`changes.only`) relative to it; the footer state has no such field, so it passes none. */
	state(cwd?: string): WorkTally {
		const counts = { added: 0, modified: 0, deleted: 0 };
		for (const change of this.files.values()) counts[change] += 1;
		const touched = counts.added + counts.modified + counts.deleted;
		let plus = 0;
		let minus = 0;
		for (const own of this.lines.values()) {
			plus += own.plus;
			minus += own.minus;
		}
		const [only] = touched === 1 && cwd !== undefined ? this.files.keys() : [];
		const onlyLines = only === undefined ? undefined : (this.lines.get(only) ?? { plus: 0, minus: 0 });
		return {
			...(this.outputs.size > 0
				? { outputs: { count: this.outputs.size, ...(this.lastOutput ? { last: this.lastOutput } : {}) } }
				: {}),
			...(this.web.size + this.read.size + this.mcp.size > 0
				? { sources: { web: this.web.size, files: this.read.size, mcp: this.mcp.size } }
				: {}),
			...(touched > 0 || plus + minus > 0
				? {
						changes: {
							...counts,
							plus,
							minus,
							...(only !== undefined && onlyLines ? { only: { path: shown(only, cwd), ...onlyLines } } : {}),
						},
					}
				: {}),
		};
	}

	private add(into: Set<string>, value: string): boolean {
		if (into.has(value)) return false;
		into.add(value);
		return true;
	}

	private report(details: unknown): boolean {
		const artifact = isRecord(details) && isRecord(details.reportArtifact) ? details.reportArtifact : undefined;
		const file = string(artifact?.path);
		if (file === undefined) return false;
		this.lastOutput = path.basename(file);
		this.outputs.add(file);
		return true;
	}

	/** The applied outcomes of a `file` or `edit` result: created (a write over nothing), deleted, or modified. */
	private changed(details: unknown): boolean {
		const outcomes = appliedFileOutcomes(details);
		for (const outcome of outcomes) {
			const stats = typeof outcome.diff === "string" ? diffStats(outcome.diff) : { added: 0, removed: 0 };
			const own = this.lines.get(outcome.path) ?? { plus: 0, minus: 0 };
			this.lines.set(outcome.path, { plus: own.plus + stats.added, minus: own.minus + stats.removed });
			const before = this.files.get(outcome.path);
			const receipt = isRecord(outcome.receipt) ? outcome.receipt : undefined;
			if (outcome.type === "delete") {
				// Created here and removed again: nothing changed on disk.
				if (before === "added") {
					this.files.delete(outcome.path);
					this.lines.delete(outcome.path);
				} else {
					this.files.set(outcome.path, "deleted");
					// Net: what the file had when the session first touched it (the lines it removes now, less what the session
					// added and plus what it removed before) is gone; the session's own earlier edits leave no trace.
					this.lines.set(outcome.path, { plus: 0, minus: Math.max(0, stats.removed - own.plus + own.minus) });
				}
			} else if (before === "added") this.files.set(outcome.path, "added");
			else if (outcome.type === "write" && receipt?.beforeDigest === null)
				this.files.set(outcome.path, before === "deleted" ? "modified" : "added");
			else this.files.set(outcome.path, "modified");
		}
		return outcomes.length > 0;
	}
}
