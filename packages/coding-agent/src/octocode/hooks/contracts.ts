import type { JsonObject } from "@octocodeai/octocode-ai";
import type { PluginContext } from "../../core/plugin-context.ts";
import type { SourcePermissionUpdate } from "../shared/permission-updates.ts";
import type { HookEvent, HookProtocol } from "./catalog.ts";

/** Most bytes Octocode reads back from any hook: a command's stdout, an HTTP response, an MCP or prompt result. */
export const HOOK_OUTPUT_MAX_BYTES = 64 * 1024;
/** Most bytes read from a command hook's stdout or stderr: a valid JSON decision must not be cut into invalid JSON. */
export const HOOK_COMMAND_OUTPUT_MAX_BYTES = 1024 * 1024;
/** The longest timeout, in seconds, a hook may configure. */
export const HOOK_MAX_TIMEOUT_S = 600;

export interface HookSource {
	path: string;
	dialect: HookProtocol;
	scope: "user" | "project" | "plugin";
}

export interface HookBase {
	/** Omitted for the existing Octocode contract. Source profiles are explicitly enabled. */
	protocol?: HookProtocol;
	plugin?: PluginContext;
	onFailure?: "continue" | "block";
	timeoutMs: number;
	additionalContextLimit?: number;
	/** The file it came from. */
	source: string;
	/** Configuration provenance, not a claim that this source dialect is implemented. */
	origins?: HookSource[];
	/** Opt-in (`"failClosed": true`): a pre-tool or pre-message failure denies the operation. */
	failClosed?: true;
	/** Claude `if`: a permission rule (e.g. "Bash(rm *)"); the hook runs only for calls it matches. */
	if?: string;
	/** A required gate with unsupported configuration denies calls without starting a process. */
	configurationError?: string;
}

export interface HookCommand extends HookBase {
	type?: "command";
	command: string;
	/** Opt-in (`"sandbox": true`): runs inside the command sandbox, or is not started where it cannot. */
	sandbox?: true;
	args?: string[];
	/** Claude `shell`: the shell that runs `command`; ignored when `args` is set. Bash is the default. */
	shell?: "bash" | "powershell";
	commandWindows?: string;
	async?: boolean;
	asyncRewake?: boolean;
}
export interface HookHttp extends HookBase {
	type: "http";
	url: string;
	headers: Record<string, string>;
	allowedEnvVars: string[];
}
export interface HookMcp extends HookBase {
	type: "mcp_tool";
	server: string;
	tool: string;
	input: Record<string, unknown>;
}
export interface HookPrompt extends HookBase {
	type: "prompt";
	prompt: string;
	model?: string;
	continueOnBlock?: boolean;
}
export type HookHandler = HookCommand | HookHttp | HookMcp | HookPrompt;
interface HookGroup {
	/** Regex over the tool name (or the SessionStart/PreCompact trigger); empty or `*` matches all. */
	matcher: string;
	hooks: HookHandler[];
}

export type HookConfig = Record<HookEvent, HookGroup[]>;

export interface HookRun {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** Bytes of stdout and stderr past `OUTPUT_MAX_BYTES` that were not kept (memory stays bounded for a runaway hook). */
	dropped?: { stdout: number; stderr: number };
}

export interface HookVerdict {
	updatedPermissions?: SourcePermissionUpdate[];
	permissionDecision?: "allow" | "deny";
	permissionInterrupt?: true;
	systemMessage?: string;
	haltTurn?: true;
	updatedInput?: JsonObject;
	updatedInputProtocol?: HookProtocol;
	/** Codex post-tool feedback replaces the original result. */
	replaceResult?: true;
	rejectNested?: true;
	/** Claude `PostToolUse` `hookSpecificOutput.updatedToolOutput`: the text that replaces the tool result (details are cleared). */
	updatedToolOutput?: string;
	/** A source-profile PreCompact veto must reach the core compaction owner. */
	cancelCompaction?: true;
	/** Output rejected by its source protocol; the dispatcher reports/audits this failure. */
	error?: string;
	/** An explicit Stop termination takes precedence over all continuation requests. */
	stop?: true;
	/** Set when the hook blocks: the reason shown to the model. */
	block?: string;
	/** Text the hook adds to the conversation. */
	context?: string;
	continueReason?: string;
	/** Set when a PreToolUse hook answers `permissionDecision: "ask"`: the reason the user is asked with, in every mode. */
	ask?: string;
}

const serializedInputs = new WeakMap<object, string>();

/** Serializes a hook payload once across all handlers sharing the same projected payload reference. */
export function serializeHookInput(input: Record<string, unknown>): string {
	let json = serializedInputs.get(input);
	if (json === undefined) {
		json = JSON.stringify(input);
		serializedInputs.set(input, json);
	}
	return json;
}
