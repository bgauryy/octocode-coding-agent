import { describe, expect, it } from "vitest";
import {
	assignmentText,
	IDENTITY_ENTRY,
	IDENTITY_REMINDER_TYPE,
	registerIdentityReminder,
	SUBAGENT_ASSIGNMENT_ENV,
} from "../../src/octocode/subagents/identity-reminder.ts";
import { inactiveAssignmentSkills } from "../../src/octocode/shared/identity-record.ts";
import { childTaskInput } from "../../src/octocode/subagents/task-text.ts";
import { identityBlock, withIdentity } from "../../src/octocode/native/prompts/task.ts";
import { AGENT_ID_ENV } from "../../src/octocode/team/store/env.ts";
import { asSetup } from "./fake-host.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

/** A child session as the reminder sees it: its branch of entries, the handlers it registered and what it sent. */
function child(env: NodeJS.ProcessEnv, sendError?: Error, rejects = false) {
	const branch: Array<{ type: string; customType?: string; data?: unknown }> = [];
	const kept: unknown[] = [];
	const handlers = new Map<string, Handler>();
	const sent: Array<{ message: Record<string, unknown>; options: unknown }> = [];
	const api = asSetup({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: (message: Record<string, unknown>, options: unknown) => {
			// A session write that fails after the call returned rejects; a replaced session throws at the call.
			if (sendError && rejects) return Promise.reject(sendError);
			if (sendError) throw sendError;
			sent.push({ message, options });
			return undefined;
		},
	});
	registerIdentityReminder(api, env);
	const ctx = {
		getSystemPrompt: () => "",
		sessionManager: {
			getBranch: () => branch,
			buildSessionProjection: () => ({
				entries: kept.map((message, index) => ({ sourceEntry: { id: String(index) }, messages: [message] })),
			}),
		},
	};
	return {
		branch,
		kept,
		sent,
		emit: (name: string) => handlers.get(name)?.({}, ctx),
		add: (entry: { type: string; customType?: string; data?: unknown }) => branch.push(entry),
	};
}

const contractA = { hash: "a".repeat(64), schema: { type: "object", properties: { a: { type: "string" } } } };
const identityA = {
	id: "kid",
	role: "implementer",
	goal: "Goal A",
	parentId: "boss",
	scratch: "/tmp/scratch/kid",
	item: "B1",
	isolation: { path: "/wt/kid", repo: "/repo", cwd: "/wt/kid/pkg" },
	background: true,
};
const identityB = { ...identityA, goal: "Goal B", item: "B2", background: false };
const parts = (resultContract?: typeof contractA) => ({
	browserMode: undefined,
	skillText: '## Skills\n<skill name="x" location="/s/x/SKILL.md"/>',
	resultContract: resultContract as never,
});

describe("child identity reminder after compaction", () => {
	it("names the saved brief file in the reminder, and the lock rule for reserved paths", () => {
		const withFile = assignmentText(
			{ ...identityA, briefFile: "/scratch/kid/brief.md", reservedPaths: ["src/"] },
			undefined,
			parts(),
		);
		expect(withFile).toContain("`/scratch/kid/brief.md`");
		expect(withFile).toContain("sendMessage");
		expect(assignmentText(identityA, undefined, parts())).not.toContain("brief.md");
	});
	it("renders the identity, skill pointers and result contract with their owning renderers", () => {
		const text = assignmentText(identityA, undefined, parts(contractA));
		const block = identityBlock(identityA);
		expect(text.startsWith(block)).toBe(true);
		// The task the child got ends with the same contract text the reminder carries.
		const task = childTaskInput("do it", { referenced: "", ...parts(contractA) });
		expect(text).toContain(task.slice(task.indexOf("## Skills")));
		expect(withIdentity(task, identityA)).toContain(block);
		for (const line of ["/wt/kid/pkg", "B1", "done", "blocked", "Result contract (SHA-256 aaaa"])
			expect(text).toContain(line);
		// Required task skills remain part of the assignment across compaction.
		expect(assignmentText(identityA, undefined, parts(contractA))).toContain("## Skills");
	});

	it("preserves required inline instructions for repeated compaction and releases superseded requirements", async () => {
		const body = '<skill name="required" location="/snapshot/SKILL.md">\nCheck the contract.\n</skill>';
		const current = child({ [AGENT_ID_ENV]: "kid", [SUBAGENT_ASSIGNMENT_ENV]: body });
		await current.emit("session_start");
		for (let cycle = 0; cycle < 4; cycle++) {
			await current.emit("session_compact");
			expect(current.sent.at(-1)?.message.content).toContain("Check the contract.");
		}
		current.add({ type: "custom", customType: IDENTITY_ENTRY, data: { version: 1, id: "kid", text: "Next task" } });
		expect(inactiveAssignmentSkills(current.branch as never)).toEqual(new Set(["required"]));
		await current.emit("session_compact");
		expect(current.sent.at(-1)?.message.content).toBe("Next task");
	});

	it("deduplicates the exact required snapshot even when a different revision of the same skill is retained", async () => {
		const old = '<skill name="review" location="/snapshot/SKILL.md">\nOld rules.\n</skill>';
		const current = old.replace("Old rules.", "New rules.");
		const session = child({ [AGENT_ID_ENV]: "kid", [SUBAGENT_ASSIGNMENT_ENV]: current });
		await session.emit("session_start");
		session.kept.push({ role: "user", content: old });
		await session.emit("session_compact");
		expect(session.sent.at(-1)?.message.content).toContain("New rules.");
		session.kept.push({ role: "user", content: current });
		await session.emit("session_compact");
		expect(session.sent.at(-1)?.message.content).not.toContain("New rules.");
	});

	it("records each new assignment once and re-sends the latest after a compaction, hidden at the tail", async () => {
		const textA = assignmentText(identityA, undefined, parts(contractA));
		const textB = assignmentText(identityB, undefined, parts());
		const env: NodeJS.ProcessEnv = { [AGENT_ID_ENV]: "kid", [SUBAGENT_ASSIGNMENT_ENV]: textA };
		const first = child(env);
		await first.emit("session_start");
		await first.emit("session_start");
		expect(first.branch).toHaveLength(1);
		// A task resume with assignment B (a new process on the same session), then a compaction.
		env[SUBAGENT_ASSIGNMENT_ENV] = textB;
		const resumed = child(env);
		for (const entry of first.branch) resumed.add(entry);
		resumed.add({ type: "custom", customType: IDENTITY_ENTRY, data: { version: 1, id: "other", text: "not mine" } });
		await resumed.emit("session_start");
		await resumed.emit("session_compact");
		expect(resumed.sent).toHaveLength(1);
		const { message, options } = resumed.sent[0];
		expect(message).toMatchObject({ customType: IDENTITY_REMINDER_TYPE, display: false, content: textB });
		expect(options).toEqual({ triggerTurn: false });
		for (const gone of ["Goal A", "B1", "Result contract"]) expect(String(message.content)).not.toContain(gone);
		for (const kept of ["kid", "boss", "/wt/kid/pkg", "Goal B", "B2"]) expect(String(message.content)).toContain(kept);
	});

	it("sends nothing without a recorded assignment, and swallows only a replaced session's error", async () => {
		const none = child({ [AGENT_ID_ENV]: "kid" });
		await none.emit("session_start");
		await none.emit("session_compact");
		expect(none.sent).toHaveLength(0);
		const env = { [AGENT_ID_ENV]: "kid", [SUBAGENT_ASSIGNMENT_ENV]: "identity" };
		const stale = child(env, new Error("ctx is stale after session replacement"));
		await stale.emit("session_start");
		await expect(stale.emit("session_compact")).resolves.toBeUndefined();
		const broken = child(env, new Error("disk full"));
		await broken.emit("session_start");
		await expect(broken.emit("session_compact")).rejects.toThrow("disk full");
		// The send is awaited: a rejection reaches the bus's error report instead of no one.
		const failing = child(env, new Error("write failed"), true);
		await failing.emit("session_start");
		await expect(failing.emit("session_compact")).rejects.toThrow("write failed");
	});
});
