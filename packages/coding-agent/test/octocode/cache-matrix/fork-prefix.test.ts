/**
 * A forked child on its parent's model (`agent({ fork: true })`): its saved conversation keeps the parent's system
 * messages, so every adapter's request opens with the parent's tools, instructions and history; the child's own prompt
 * and restrictions follow as an update and are enforced when a call runs, never by dropping a declaration.
 */
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectAppend } from "../../../../ai/test/cache-matrix/compare.ts";
import { WIRE_CASES } from "../../../../ai/test/cache-matrix/wire.ts";
import { defineTool } from "../../../src/core/features/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { forkedContext, writeForkedSession } from "../../../src/octocode/subagents/context-fork.ts";
import { lightSessions, replay } from "./session-wire.ts";

beforeEach(() => {
	for (const name of ["OCTOCODE_CACHE_RETENTION", "OCTOCODE_INSTRUCTION_CACHE_RETENTION", "OCTOCODE_PROMPT_CACHE_KEY"])
		vi.stubEnv(name, undefined);
});
afterEach(() => vi.unstubAllEnvs());

/** A tool off by default: the parent switches it on, the child's selection does not. Counts the calls that ran. */
function probeTool() {
	const ran: unknown[] = [];
	const tool = defineTool({
		name: "probe",
		label: "Probe",
		description: "Records that it ran",
		parameters: Type.Object({ value: Type.String({ description: "Any value" }) }),
		defaultActive: false,
		execute: async (_id, params) => {
			ran.push(params);
			return { content: [{ type: "text", text: "ran" }], details: {} };
		},
	});
	return { tool, ran };
}

/** A parent that answered one prompt with `probe` switched on, and a fork of it saved as a child session (as `spawn.ts`). */
async function forkedPair(inheritPrompt: boolean) {
	const s = await lightSessions();
	const probe = probeTool();
	const parent = s.create();
	await s.prompt(parent, "first", undefined, undefined, { customTools: [probe.tool], tools: ["+probe"] });
	const source = SessionManager.open(parent.getSessionFile()!, s.sessions, s.dir);
	const frozen = forkedContext({ context: "fork" }, source)!;
	const file = writeForkedSession({ dir: s.sessions, id: "child-0" }, s.dir, parent.getSessionId(), frozen, undefined, {
		inheritPrompt,
	});
	const child = () => SessionManager.open(file, s.sessions, s.dir);
	// The child's selection, as a profile's `-name` entry writes it: the default tools without `bash`, and no `probe`.
	const openChild = (manager = child()) => s.open(manager, undefined, { customTools: [probe.tool], tools: ["-bash"] });
	return { s, child, openChild, ran: probe.ran };
}

const names = (context: TranscriptContext) => getCurrentTools(context.messages).map((tool) => tool.name);

describe("a fork on the parent's model", () => {
	it("declares the parent's tools verbatim while only its own selection runs", async () => {
		const { s, openChild } = await forkedPair(true);
		const session = await openChild();
		expect(session.getActiveToolNames()).toEqual([]);
		s.faux.setResponses([s.reply("child answer")]);
		await session.prompt("task");
		const [parentRequest, forkRequest] = s.recorded;
		expect(names(parentRequest.context)).toEqual(["bash", "probe"]);
		expect(getCurrentTools(forkRequest.context.messages)).toEqual(getCurrentTools(parentRequest.context.messages));
		expect(forkRequest.context.messages[0]).toEqual(parentRequest.context.messages[0]);
	});

	it.each(WIRE_CASES)("opens with the parent's request through $label", async (entry) => {
		const { s, openChild } = await forkedPair(true);
		const session = await openChild();
		s.faux.setResponses([s.reply("child answer")]);
		await session.prompt("task");
		const [parentRequest, forkRequest] = s.recorded;
		expectAppend(entry, await replay(parentRequest, entry), await replay(forkRequest, entry));
	});

	it("refuses an inherited tool its selection leaves out, also after a resume", async () => {
		const { s, child, openChild, ran } = await forkedPair(true);
		const seen: TranscriptContext[] = [];
		const record = (context: TranscriptContext, _options?: SimpleStreamOptions) => seen.push(structuredClone(context));
		const callProbe = (context: TranscriptContext, options?: SimpleStreamOptions) => {
			record(context, options);
			return fauxAssistantMessage([fauxToolCall("probe", { value: "x" })], { stopReason: "toolUse" });
		};
		const done = (context: TranscriptContext, options?: SimpleStreamOptions) => {
			record(context, options);
			return fauxAssistantMessage("done");
		};
		const file = child().getSessionFile()!;
		for (const manager of [child, () => SessionManager.open(file, s.sessions, s.dir)]) {
			const session = await openChild(manager());
			expect(session.getActiveToolNames()).not.toContain("probe");
			s.faux.setResponses([callProbe, done]);
			await session.prompt("run it");
			const last = seen.at(-1)!;
			expect(last.messages.findLast((message) => message.role === "toolResult")).toMatchObject({
				toolName: "probe",
				isError: true,
			});
			// The refusal keeps the declaration: the request still carries the parent's tools.
			expect(names(last)).toEqual(["bash", "probe"]);
		}
		expect(ran).toEqual([]);
	});
});

describe("a fork on another model", () => {
	it("starts from the conversation only, with its own prompt and tools", async () => {
		const { s, child, openChild } = await forkedPair(false);
		expect(
			child()
				.buildSessionContext()
				.messages.some((message) => message.role === "system"),
		).toBe(false);
		const session = await openChild();
		s.faux.setResponses([s.reply("child answer")]);
		await session.prompt("task");
		expect(names(s.recorded[1].context)).toEqual([]);
	});
});
