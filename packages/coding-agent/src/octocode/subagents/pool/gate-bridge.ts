import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AGENT_SCRATCH_ENV, READ_ONLY_ENV, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import type { LineRange } from "../../files/coverage.ts";
import { BASH_READER, FileGuard, mcpReader, type Reader } from "../../files/tool/guard.ts";
import { type ActionClass, decide, type PermissionMode } from "../../permission/mode.ts";
import { readOnlyRoleRefusal, readOnlyRoleRefusalAsync } from "../../permission/read-only-role.ts";
import { childHookMode, type HookMode } from "../../shared/hook-mode.ts";
import type { Identity } from "../process/env.ts";
import type { AgentProfile } from "../profiles.ts";
import { ChildRelay, type RelayHost } from "../relay.ts";

/** Default repeat ceiling before a pooled child's identical tool call is refused. */
const DEFAULT_MAX_IDENTICAL_TOOL_CALLS = 6;

/**
 * Immutable capability lease computed once at run start for a pooled worker (`rust-pool` or `node-pool`).
 * When `localResearchPreauthorized` is true, read-only local research tools run inside the worker with zero
 * host round-trips; shell, file, web and unleased calls consult `ChildGateBridge.authorizeToolCall`.
 */
export interface RunCapabilityLease {
	readonly runId: string;
	readonly agentId: string;
	readonly cwd: string;
	readonly readOnly: boolean;
	readonly lean: boolean;
	readonly hooks: HookMode;
	readonly permissionMode: PermissionMode;
	readonly permissionGrants: readonly ActionClass[];
	readonly localResearchPreauthorized: boolean;
	readonly allowedScratchRoots: readonly string[];
	readonly allowedWriteRoots: readonly string[];
}

interface RestoredReadEntry {
	readonly file: string;
	readonly at: number;
	readonly partial?: boolean;
	readonly lines?: readonly LineRange[];
}

export interface PooledToolCall {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: Record<string, unknown>;
}

export interface PooledToolDecision {
	readonly allowed: boolean;
	readonly reason?: string;
}

export interface ChildGateBridgeOptions {
	readonly cwd: string;
	readonly identity: Identity;
	readonly profile?: AgentProfile;
	readonly host?: RelayHost;
	/** File reader named by `FileGuard` refusals (`mcpReader(...)` when connected, else `BASH_READER`). */
	readonly reader?: Reader | string;
	/** Team reservation lookup (`FileGuard.reservedBy`). */
	readonly reservedBy?: (file: string) => string | undefined;
	/** Team recent-editor lookup (`FileGuard.modifiedBy`). */
	readonly modifiedBy?: (file: string) => string | undefined;
	/** Prior context reads when resuming an existing child conversation. */
	readonly resumedContextReads?: Iterable<RestoredReadEntry>;
	/** Optional plan-mode check from the coordinator session. */
	readonly planModeRefusal?: (call: PooledToolCall) => string | undefined;
	/** Optional host gate check for calls outside the pre-authorized read lease. */
	readonly hostGate?: (
		call: PooledToolCall,
	) => Promise<PooledToolDecision | undefined> | PooledToolDecision | undefined;
	/** Maximum identical `(toolName, input)` calls before the per-child loop guard refuses. */
	readonly maxIdenticalCalls?: number;
	/** Outbound response sink when the child opens a relayed UI dialog. */
	readonly onRelayResponse?: (response: Record<string, unknown>) => void;
}

function resolveReader(reader: Reader | string | undefined): Reader {
	if (!reader) return BASH_READER;
	return typeof reader === "string" ? mcpReader(reader) : reader;
}

function canonicalCallSignature(toolName: string, input: Record<string, unknown>): string {
	const sortedKeys = Object.keys(input).sort();
	const canonical: Record<string, unknown> = {};
	for (const key of sortedKeys) canonical[key] = input[key];
	return `${toolName}\n${JSON.stringify(canonical)}`;
}

function canonicalizeToolPath(cwd: string, raw: string): string {
	const resolved = path.resolve(cwd, raw);
	try {
		return fs.realpathSync(resolved);
	} catch {
		// Walk up to the nearest existing ancestor to resolve symlinks (e.g. /var -> /private/var).
	}
	const tail: string[] = [];
	let cur = resolved;
	for (;;) {
		const parent = path.dirname(cur);
		if (parent === cur) return resolved;
		tail.push(path.basename(cur));
		try {
			const realParent = fs.realpathSync(parent);
			return path.join(realParent, ...tail.reverse());
		} catch {
			cur = parent;
		}
	}
}

function isInsideRoot(target: string, root: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Build the initial capability lease handed to a pooled child worker at run start. */
export function buildRunCapabilityLease(options: {
	readonly cwd: string;
	readonly identity: Identity;
	readonly profile?: AgentProfile;
	readonly planModeActive?: boolean;
}): RunCapabilityLease {
	const { cwd, identity, profile, planModeActive = false } = options;
	const effectiveCwd = identity.isolation?.cwd ?? cwd;
	const hooks = identity.hooks ?? childHookMode(profile?.hooks);
	const permissionMode = identity.permission?.mode ?? "full";
	const permissionGrants = identity.permission?.grants ?? [];
	const mcpReadAllowed = decide(permissionMode, "mcp.read") === "allow" || permissionGrants.includes("mcp.read");
	const allowedWriteRoots = identity.isolation
		? [identity.isolation.cwd, ...(identity.scratch ? [identity.scratch] : [])]
		: [];
	return {
		runId: identity.runId ?? identity.id,
		agentId: identity.id,
		cwd: effectiveCwd,
		readOnly: Boolean(profile?.readOnly),
		lean: Boolean(profile?.lean),
		hooks,
		permissionMode,
		permissionGrants,
		localResearchPreauthorized: hooks === "off" && !planModeActive && mcpReadAllowed,
		allowedScratchRoots: identity.scratch ? [identity.scratch] : [],
		allowedWriteRoots,
	};
}

/**
 * Host-side policy and state bridge for one pooled subagent run (`< 4 KiB` per active child).
 * Owns an isolated `FileGuard` so Sibling A's reads never authorize Sibling B's writes, enforces
 * `readOnlyRoleRefusal`, tracks `exposed` taint for `Provenance`, and disposes cleanly when the run settles.
 */
export class ChildGateBridge {
	readonly lease: RunCapabilityLease;
	readonly #cwd: string;
	readonly #identity: Identity;
	readonly #host: RelayHost | undefined;
	readonly #guard: FileGuard;
	readonly #childEnv: NodeJS.ProcessEnv;
	readonly #callCounts = new Map<string, number>();
	readonly #maxIdenticalCalls: number;
	readonly #planModeRefusal: ((call: PooledToolCall) => string | undefined) | undefined;
	readonly #hostGate:
		| ((call: PooledToolCall) => Promise<PooledToolDecision | undefined> | PooledToolDecision | undefined)
		| undefined;
	readonly #relay: ChildRelay | undefined;
	readonly #releaseVouch: (() => void) | undefined;
	#exposed = false;
	#closed = false;

	constructor(options: ChildGateBridgeOptions) {
		this.#cwd = options.cwd;
		this.#identity = options.identity;
		this.#host = options.host;
		this.#maxIdenticalCalls = options.maxIdenticalCalls ?? DEFAULT_MAX_IDENTICAL_TOOL_CALLS;
		this.#planModeRefusal = options.planModeRefusal;
		this.#hostGate = options.hostGate;
		this.lease = buildRunCapabilityLease({
			cwd: options.cwd,
			identity: options.identity,
			profile: options.profile,
			planModeActive: Boolean(options.planModeRefusal),
		});
		this.#childEnv = {
			[SUBAGENT_ENV]: "1",
			...(this.lease.readOnly ? { [READ_ONLY_ENV]: "1" } : {}),
			...(options.identity.scratch ? { [AGENT_SCRATCH_ENV]: options.identity.scratch } : {}),
		};
		this.#guard = new FileGuard();
		this.#guard.reader = resolveReader(options.reader);
		this.#guard.reservedBy = options.reservedBy;
		this.#guard.modifiedBy = options.modifiedBy;
		if (options.resumedContextReads) this.#guard.restore(options.resumedContextReads);

		const nonce = randomBytes(16).toString("hex");
		this.#releaseVouch = options.host?.vouch?.(options.identity.id, nonce);
		if (options.host || options.onRelayResponse) {
			this.#relay = new ChildRelay(
				{ id: options.identity.id, role: options.identity.role, goal: options.identity.goal },
				options.host,
				{
					nonce,
					send: (response) => options.onRelayResponse?.(response),
					onWaiting: (waiting) => options.host?.awaitingApproval?.(options.identity.id, waiting),
				},
			);
		}
	}

	/** Whether this child has read any untrusted/external content during its run. */
	get exposed(): boolean {
		return this.#exposed;
	}

	/** Whether `close()` has already disposed this bridge. */
	get closed(): boolean {
		return this.#closed;
	}

	/** Record a file read on this child's private `FileGuard` only. */
	recordFileRead(
		file: string,
		known?: { readonly sha256: string; readonly size: number },
		partial = false,
		lines?: LineRange,
	): void {
		if (this.#closed) return;
		this.#guard.record(file, known, partial, lines);
	}

	/** Record an applied edit on this child's private `FileGuard` only. */
	recordFileEdit(
		file: string,
		known: { readonly sha256: string; readonly size: number } | undefined,
		lineDelta: number | undefined,
	): void {
		if (this.#closed) return;
		this.#guard.edited(file, known, lineDelta);
	}

	/**
	 * Validate a file mutation (`edit`, `write`, `delete`) against both `readOnlyRoleRefusal`
	 * and this child's isolated `FileGuard`. Returns the refusal reason, or `undefined` when allowed.
	 */
	checkFileMutation(file: string, mode: "edit" | "write" | "delete", display = file): string | undefined {
		if (this.#closed) return "Subagent run has already ended.";
		if (this.lease.readOnly) {
			const roleRefusal = readOnlyRoleRefusal(
				{ toolName: "file", input: { queries: [{ type: mode, path: file }] } },
				this.#cwd,
				this.#childEnv,
			);
			if (roleRefusal) return roleRefusal;
		}
		if (this.lease.allowedWriteRoots.length > 0) {
			const realTarget = canonicalizeToolPath(this.#cwd, file);
			const withinAllowedRoot = this.lease.allowedWriteRoots.some((root) =>
				isInsideRoot(realTarget, canonicalizeToolPath(this.#cwd, root)),
			);
			if (!withinAllowedRoot) {
				return `Refused write outside isolated worktree root: ${display} resolves to ${realTarget}`;
			}
		}
		return this.#guard.check(file, mode, display);
	}

	/** Authorize a tool call before the pooled worker executes it. */
	async authorizeToolCall(call: PooledToolCall): Promise<PooledToolDecision> {
		if (this.#closed) return { allowed: false, reason: "Subagent run has already ended." };
		const signature = canonicalCallSignature(call.toolName, call.input);
		const seenCount = (this.#callCounts.get(signature) ?? 0) + 1;
		this.#callCounts.set(signature, seenCount);
		if (seenCount > this.#maxIdenticalCalls) {
			return {
				allowed: false,
				reason: `Loop guard: \`${call.toolName}\` was called ${seenCount} times with identical arguments; try a different approach or report what is blocked.`,
			};
		}
		const planRefusal = this.#planModeRefusal?.(call);
		if (planRefusal) return { allowed: false, reason: planRefusal };
		if (this.lease.readOnly) {
			const roleRefusal = await readOnlyRoleRefusalAsync(call, this.#cwd, this.#childEnv);
			if (roleRefusal) return { allowed: false, reason: roleRefusal };
		}
		if (this.#hostGate) {
			const hostVerdict = await this.#hostGate(call);
			if (hostVerdict && !hostVerdict.allowed) return hostVerdict;
		}
		return { allowed: true };
	}

	/** Mark this child run as exposed to untrusted data and propagate taint to the parent's `Provenance`. */
	markExposed(): void {
		if (this.#closed || this.#exposed) return;
		this.#exposed = true;
		this.#host?.exposure?.(this.#identity.id, true);
	}

	/** Forward an `extension_ui_request` or `extension_ui_dismiss` frame from a pooled worker to `ChildRelay`. */
	handleRelayEvent(event: Record<string, unknown>): void {
		if (this.#closed) return;
		this.#relay?.handle(event);
	}

	/** Release open dialogs, vouched nonces and per-run guard memory. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#callCounts.clear();
		this.#relay?.end();
		try {
			this.#releaseVouch?.();
		} catch {
			process.stderr.write("Unable to release a pooled subagent permission handoff\n");
		}
	}
}
