import fs from "node:fs";
import path from "node:path";
import type { ThinkingContent, TranscriptContext } from "@octocodeai/octocode-ai";
import { fauxAssistantMessage, fauxToolCall } from "@octocodeai/octocode-ai";
import { loadRustCoreNapi } from "../../../src/core/rust-core/napi-bridge.ts";
import { RustPoolExecutor } from "../../../src/octocode/subagents/pool/rust-pool.ts";
import type { SubagentOutcome } from "../../../src/octocode/subagents/process/outcome.ts";
import type { ChildRun } from "../../../src/octocode/subagents/process/run-phase.ts";
import { childSession, childSessionFile } from "../../../src/octocode/subagents/process/session.ts";
import { setCurrentSession } from "../../../src/storage/runtime-paths.ts";
import { prepareChild, type PreparedChild } from "../agent-context/capture.ts";
import type { FeatureRegister } from "../../../src/core/features/types.ts";
import { childRunOf, fauxModel, hostParentOf } from "./harness.ts";

const addon = loadRustCoreNapi();
/** Whether the built addon carries the host channel and the run host's wire (an older build cannot run these tests). */
export const hostRuns = Boolean(addon && "onEvent" in addon.NapiPoolHandle.prototype);

export const writeInput = (file: string, content: string) => ({
	reason: "write",
	queries: [{ reason: "write", type: "write", path: file, content }],
});

/** A scripted reply: the tool calls, then (once their results are in) the closing report, which names its outcome as a child's report does. Reads its own context, so it serves any run. */
export function callThenSay(
	calls: Array<{ name: string; input: Record<string, unknown> }>,
	text: string,
	before: Array<ThinkingContent> = [],
	seen?: (context: TranscriptContext) => void,
) {
	return (context: TranscriptContext) => {
		seen?.(context);
		// A tool change in the middle of the conversation adds a system message after the result: it is not the model's turn.
		const last = context.messages.findLast((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage(`Done: ${text}`);
		return fauxAssistantMessage([...before, ...calls.map((call) => fauxToolCall(call.name, call.input as never))], {
			stopReason: "toolUse",
		});
	};
}

/** A scripted reply for the two requests a one-round run makes (the calls, then the closing text). */
export const turns = <T>(step: T): [T, T] => [step, step];

export interface PooledChild {
	prepared: PreparedChild;
	run: ChildRun;
	faux: ReturnType<typeof fauxModel>["faux"];
	pool: RustPoolExecutor;
	/** The saved conversation of the child (the one file the runtime wrote), when there is one. */
	sessionFile: () => string | undefined;
	execute: () => Promise<SubagentOutcome>;
}

/** A pool executor on the real addon that serves `prepared`'s runs through run hosts on the faux model. */
export function poolFor(
	prepared: PreparedChild,
	run: ChildRun,
	shared?: ReturnType<typeof fauxModel>,
	extraFeatures: FeatureRegister[] = [],
): PooledChild {
	const { faux, feature } = shared ?? fauxModel();
	const pool = new RustPoolExecutor({
		runHostParent: () => hostParentOf(prepared, feature, extraFeatures),
	});
	return {
		prepared,
		run,
		faux,
		pool,
		sessionFile: () => childSessionFile(childSession(run.identity)),
		execute: () => {
			setCurrentSession("parent-session-example", prepared.fx.cwd);
			return pool.execute(run);
		},
	};
}

export async function pooledChild(
	role: string | undefined,
	options: {
		/** The child's id; children run together in one pool need distinct ones. */
		id?: string;
		identity?: Partial<PreparedChild["identity"]>;
		relayHost?: NonNullable<Parameters<typeof childRunOf>[1]>["relayHost"];
		/** Features the run host's session loads next to the faux provider. */
		features?: FeatureRegister[];
	} = {},
): Promise<PooledChild> {
	const prepared = await prepareChild(
		role ?? "general",
		role,
		undefined,
		options.id === undefined ? {} : { id: options.id },
	);
	return poolFor(prepared, childRunOf(prepared, options), undefined, options.features);
}

/** The entries of a session file as parsed JSON lines. */
export const sessionLines = (file: string): Array<Record<string, any>> =>
	fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));

export const inside = (prepared: PreparedChild, name: string): string => path.join(prepared.runIn.cwd, name);
