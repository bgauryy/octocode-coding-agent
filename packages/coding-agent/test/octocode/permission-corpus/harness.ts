import fs from "node:fs";
import path from "node:path";
import {
	AGENT_SCRATCH_ENV,
	PERMISSION_ENV,
	READ_ONLY_ENV,
	SUBAGENT_ENV,
	TEAM_WORKSPACE_ENV,
} from "@octocodeai/octocode-common/env";
import type { ToolCallEvent, ToolInfo } from "../../../src/core/features/index.ts";
import { registerLoopGuard } from "../../../src/octocode/loop-guard.ts";
import { registerCollab } from "../../../src/octocode/native/tools/coordinate/tool.ts";
import { Permission } from "../../../src/octocode/permission/ask.ts";
import { NEEDS_APPROVAL } from "../../../src/octocode/permission/ask/text.ts";
import { credentialHit } from "../../../src/octocode/permission/credential-store.ts";
import { desktopMcpRequest, desktopRefusal } from "../../../src/octocode/permission/desktop-mcp.ts";
import { classify } from "../../../src/octocode/permission/gate/classify.ts";
import { permissionGate } from "../../../src/octocode/permission/gate.ts";
import { gitStateGate } from "../../../src/octocode/permission/git-state.ts";
import { isolatedTreeRefusal } from "../../../src/octocode/permission/isolated-tree.ts";
import { type Gate, type GateStepBodies, type GateVerdict, judge } from "../../../src/octocode/permission/judge.ts";
import { readOnlyRoleRefusal } from "../../../src/octocode/permission/read-only-role.ts";
import { SHELL_TOOLS } from "../../../src/octocode/permission/shell.ts";
import { parsedShell } from "../../../src/octocode/permission/shell/commands.ts";
import {
	reservationTargets,
	shellMutation,
	shellParserReady,
} from "../../../src/octocode/permission/shell/mutation.ts";
import { readOnlyCommand } from "../../../src/octocode/permission/shell/read-only.ts";
import { roleExecChange } from "../../../src/octocode/permission/shell/role-exec.ts";
import { planningRefusal } from "../../../src/octocode/plan/gate.ts";
import { Team } from "../../../src/octocode/team/session.ts";
import { browserMcpRequest, browserMetadataRefusal } from "../../../src/octocode/web/browser-mcp.ts";
import { fakeCtx, fakeHost } from "../fake-host.ts";
import { tmp } from "../helpers.ts";
import { LAYOUTS } from "./path-layouts.ts";
import { materialize, substitute, unsubstitute } from "./layout.ts";
import type { CorpusCase, Facts, Judged } from "./types.ts";

/** DNS without the network: every name resolves to a public address, and the metadata names to theirs. */
const lookup = async (hostname: string) => {
	if (hostname.startsWith("metadata.")) return [{ address: "169.254.169.254" }];
	if (hostname === "internal.test") return [{ address: "10.0.0.8" }];
	return [{ address: "93.184.215.14" }];
};

interface Held {
	judge: (event: ToolCallEvent) => Promise<GateVerdict | undefined>;
	ctx: ReturnType<typeof fakeCtx>;
	env: NodeJS.ProcessEnv;
	stop: () => Promise<void>;
}

/** What `permissionGate` does to a refused call's mode ask: `Not run, needs approval` is an ask no one could answer. */
function classOf(verdict: GateVerdict | undefined): "allow" | "ask" | "refuse" {
	if (!verdict?.block) return "allow";
	return verdict.reason?.startsWith(NEEDS_APPROVAL) ? "ask" : "refuse";
}

function envOf(facts: Facts): NodeJS.ProcessEnv {
	return {
		[PERMISSION_ENV]: facts.mode,
		...(facts.subagent ? { [SUBAGENT_ENV]: "1" } : {}),
		...(facts.readOnly ? { [READ_ONLY_ENV]: "1" } : {}),
		...(facts.scratch ? { [AGENT_SCRATCH_ENV]: facts.scratch } : {}),
		...(facts.mainTree ? { [TEAM_WORKSPACE_ENV]: facts.mainTree } : {}),
	};
}

/** The reservation gate of a peer, while another member holds `reserved` (the team's database is a temporary file). */
async function reservationGate(facts: Facts): Promise<{ gate: Gate; stop: () => Promise<void> }> {
	if (facts.reserved.length === 0) return { gate: async () => undefined, stop: async () => undefined };
	// The team's workspace must exist; every held path and command is relative, so the folder's name decides nothing.
	const folder = tmp();
	const db = path.join(folder, "team.sqlite");
	const stops: Array<() => Promise<unknown>> = [];
	const member = async () => {
		const fake = fakeHost();
		const team = new Team(fake.api, { OCTOCODE_AGENT_DB: db });
		const { reservationGate: gate } = registerCollab(fake.api, team, {
			shellCommands: parsedShell,
			shellReadOnly: readOnlyCommand,
			shellWrites: (command) => shellParserReady().then(() => reservationTargets(command)),
		});
		// A case with a layout holds its paths in its own folder; every other case's paths are relative to a throwaway one.
		const ctx = fakeCtx({ cwd: fs.existsSync(facts.cwd) ? facts.cwd : folder });
		await fake.emit("session_start", {}, ctx);
		stops.push(() => fake.emit("session_shutdown", {}, ctx));
		return { fake, gate, ctx };
	};
	const owner = await member();
	await owner.fake.tools
		.get("coordinate")
		.execute("c", { action: "lock", paths: facts.reserved, reason: "corpus" }, undefined, undefined, owner.ctx);
	const peer = await member();
	return {
		gate: (event) => peer.gate(event, peer.ctx),
		stop: async () => void (await Promise.all(stops.splice(0).map((stop) => stop()))),
	};
}

/** A harness for one set of facts: the pipeline's steps as `tool-gates.ts` supplies them, over the real judge. */
async function hold(facts: Facts, loop?: Gate): Promise<Held & { decidedBy: () => string }> {
	const env = envOf(facts);
	const fake = fakeHost();
	const ctx = fakeCtx({ cwd: facts.cwd, hasUI: false });
	const permission = new Permission({ api: fake.api, env, isSubagent: facts.subagent });
	permission.start(ctx);
	const reservation = await reservationGate(facts);
	const git = gitStateGate({
		subagent: facts.subagent,
		isolated: facts.mainTree !== null,
		...(facts.peers ? { peers: () => true } : {}),
	});
	const permissionStep = permissionGate({
		permission,
		provenance: { check: () => undefined },
		env,
		network: async (toolName, input, cwd) =>
			(await desktopMcpRequest(toolName, input, cwd)) ?? (await browserMcpRequest(toolName, input, lookup, cwd)),
	});
	const planned: Gate = async (event) => {
		if (!facts.planning) return undefined;
		const reason = planningRefusal(
			event,
			{ name: event.toolName, sourceInfo: { owner: "native", path: "native" } } as unknown as ToolInfo,
			[],
		);
		return reason ? { block: true, reason } : undefined;
	};
	let decided = "none";
	/** The step whose `ask` the permission step turned into the question (a peer session shares the checkout). */
	let askedBy: string | undefined;
	const named =
		(name: string, gate: Gate): Gate =>
		async (event, context, prior) => {
			const verdict = await gate(event, context, prior);
			if (decided === "none" && (verdict?.block || verdict?.defer)) decided = name;
			if (verdict?.ask && !askedBy) askedBy = name;
			return verdict;
		};
	const bodies: GateStepBodies = {
		loop: named("loop", loop ?? (async () => undefined)),
		"plan-mode": named("plan-mode", planned),
		"git-state": git && named("git-state", git),
		reservation: named("reservation", reservation.gate),
		metadata: named("metadata", async (event) => {
			const reason =
				(await browserMetadataRefusal(event.toolName, event.input, lookup)) ??
				(await desktopRefusal(event.toolName, event.input));
			return reason ? { block: true, reason } : undefined;
		}),
		"pre-tool-use": async () => undefined,
		"plan-recheck": named("plan-mode", planned),
		permission: named("permission", permissionStep),
	};
	const options = { audited: (gate: Gate) => gate, invariants: async () => undefined };
	let id = 0;
	return {
		ctx,
		env,
		judge: (event) => {
			decided = "none";
			askedBy = undefined;
			return judge("tool", bodies, { ...event, toolCallId: `c${++id}` }, ctx, options);
		},
		decidedBy: () => (decided === "permission" && askedBy ? askedBy : decided),
		stop: reservation.stop,
	};
}

/** A label for what a read-only role or an isolated child refused, from the parse (never the prose reason). */
function roleCode(toolName: string, input: Record<string, unknown>): string {
	if (toolName === "memory") return "role.memory-save";
	if (toolName === "backlogPlan") return "role.backlog-edit";
	if (!SHELL_TOOLS.has(toolName)) return toolName === "file" ? "role.file-write" : "role.tool";
	const command = typeof input.command === "string" ? input.command : "";
	if (input.type === "powershell") return "role.powershell";
	if (roleExecChange(command) !== undefined) return "role.program-option";
	const effect = shellMutation(command);
	if (effect.writes.length > 0 || effect.databases.length > 0) return "role.shell-write";
	if (effect.opaque.length > 0) return "role.opaque-command";
	if (effect.unread.length > 0) return "role.git-unlisted";
	if (effect.afterDirectoryChange) return "role.write-after-cd";
	if (effect.programSwap) return "role.program-swap";
	if (effect.uncertain) return "role.uncertain-target";
	if (effect.awkUnread) return "role.awk";
	return "role.shell-write";
}

/** The stable code of a refusal or ask in the permission step, from the same functions the gate calls. */
function permissionCode(
	event: ToolCallEvent,
	held: Held,
	facts: Facts,
	decision: Judged["decision"],
): string | undefined {
	const cwd = facts.cwd;
	if (readOnlyRoleRefusal(event, cwd, held.env)) return roleCode(event.toolName, event.input);
	if (isolatedTreeRefusal(event, cwd, held.env)) return "isolated.main-tree";
	// What else the permission step refuses is the state folder's, the source policy's or the call's own validation.
	if (decision === "refuse") return "permission.refused";
	const credential = credentialHit(event.toolName, event.input, cwd);
	if (credential) return credential.store ? "credential.vendor" : "credential.read";
	return classify(event, { cwd })?.action;
}

/** The reservation harnesses (each starts a team database), by the paths they hold; every other call gets a fresh session. */
const holding = new Map<string, Promise<Held & { decidedBy: () => string }>>();

/** The decision of the judge for one case. */
export async function judgeCase(corpus: CorpusCase): Promise<Judged> {
	return (await judgeWithReply(corpus)).judged;
}

/** The decision and the text the model or the user is shown for a refusal or an ask (the verdict's reason, else its ask). */
export async function judgeWithReply(corpus: CorpusCase): Promise<{ judged: Judged; reply?: string }> {
	if (!corpus.layout) return judgeOnDisk(corpus);
	// A case that depends on the disk runs in a folder of its own, made from its layout, and is judged under its real path.
	const root = materialize(LAYOUTS[corpus.layout] ?? { dirs: [] });
	try {
		const { judged, reply } = await judgeOnDisk({ ...substitute(corpus, root), layout: undefined });
		return { judged, ...(reply === undefined ? {} : { reply: unsubstitute(reply, root) }) };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

async function judgeOnDisk(corpus: CorpusCase): Promise<{ judged: Judged; reply?: string }> {
	await shellParserReady();
	const { facts } = corpus;
	const event = { type: "tool_call", toolCallId: "c", toolName: corpus.tool, input: corpus.input } as ToolCallEvent;
	if (facts.repeats > 0) return { judged: await judgeRepeated(corpus, event) };
	// A fresh permission session per call: what one call records (a grant, a count) cannot change the next call's decision.
	const key = facts.reserved.length > 0 ? JSON.stringify(facts) : undefined;
	let held: Held & { decidedBy: () => string };
	if (key === undefined) held = await hold(facts);
	else {
		if (!holding.has(key)) holding.set(key, hold(facts));
		held = await holding.get(key)!;
	}
	const verdict = await held.judge(event);
	return {
		judged: describe(classOf(verdict), held.decidedBy(), event, held, facts),
		...((verdict?.reason ?? verdict?.ask) ? { reply: verdict?.reason ?? verdict?.ask } : {}),
	};
}

function describe(
	decision: Judged["decision"],
	decidedBy: string,
	event: ToolCallEvent,
	held: Held,
	facts: Facts,
): Judged {
	if (decision === "allow") return { decision, decidedBy: "none" };
	const codes: Record<string, string> = {
		loop: "loop.repeated-call",
		"plan-mode": "plan.blocked",
		"git-state": decision === "ask" ? "git.peer-session" : "git.shared-state",
		reservation: "reservation.held",
		metadata: "metadata.address",
	};
	const code = decidedBy === "permission" ? permissionCode(event, held, facts, decision) : codes[decidedBy];
	return { decision, decidedBy, ...(code ? { code } : {}) };
}

/** A call repeated `facts.repeats` times with the same outcome before it: the loop guard's streak. */
async function judgeRepeated(corpus: CorpusCase, event: ToolCallEvent): Promise<Judged> {
	const { facts } = corpus;
	const fake = fakeHost();
	const guard = registerLoopGuard(fake.api);
	const ctx = fakeCtx({ cwd: facts.cwd });
	for (let at = 0; at < facts.repeats; at++) {
		const toolCallId = `r${at}`;
		const content = [{ type: "text", text: "same" }];
		const input = corpus.input;
		await fake.fire(
			"tool_execution_start",
			{ type: "tool_execution_start", toolCallId, toolName: corpus.tool, args: input },
			ctx,
		);
		await fake.fire(
			"tool_result",
			{ type: "tool_result", toolName: corpus.tool, toolCallId, input, content, isError: false },
			ctx,
		);
		const message = { role: "toolResult", toolCallId, toolName: corpus.tool, content, isError: false, timestamp: 0 };
		await fake.fire("message_end", { type: "message_end", message }, ctx);
	}
	const held = await hold(facts, (call, context, prior) => guard(call, context, prior));
	try {
		const verdict = await held.judge(event);
		return describe(classOf(verdict), held.decidedBy(), event, held, facts);
	} finally {
		await held.stop();
	}
}

/** Stops the team members the harnesses started. */
export async function closeHarnesses(): Promise<void> {
	const held = await Promise.all(holding.values());
	holding.clear();
	await Promise.all(held.map((one) => one.stop()));
}
