import { expect, it } from "vitest";
import { loopNote } from "../../src/octocode/loop-guard.ts";
import { registerRunBudget, runBudget } from "../../src/octocode/run-budget.ts";

/** The soft limits when `limits.run.maxRequests` names none (`request_budget.rs`). */
const ATTENDED_MAX_REQUESTS = 150;
const UNATTENDED_MAX_REQUESTS = 300;
const runRequestLimit = (configured: number | undefined, hasUI: boolean) => runBudget(configured, hasUI).soft;
import { inRecentUse } from "../../src/octocode/compaction/clearing-recent.ts";
import { withDialog } from "../../src/octocode/shared/locks.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

type Verdict = { block?: boolean; terminate?: boolean; reason?: string } | undefined;

/** A run of `replies` assistant replies, each followed by one tool call; returns each call's verdict and result text. */
async function run(
	settings: object,
	options: { hasUI: boolean; isSubagent?: boolean; confirms?: boolean[] },
	replies: number,
) {
	const fake = fakeHost(settings as Record<string, unknown>);
	const gate = registerRunBudget(fake.api, options.isSubagent ?? false);
	const ctx = fakeCtx({ cwd: "/repo", hasUI: options.hasUI, model: { provider: "p", id: "m" } });
	ctx.ui.confirms.push(...(options.confirms ?? []));
	const failed: string[] = [];
	ctx.failRun = (reason: string) => void failed.push(reason);
	await fake.fire("before_agent_start", {}, ctx);
	const verdicts: Verdict[] = [];
	const notes: string[] = [];
	for (let reply = 1; reply <= replies; reply++) {
		await fake.fire("message_end", { message: { role: "assistant", content: [] } }, ctx);
		const verdict: Verdict = await gate({ toolName: "bash", toolCallId: `c${reply}`, input: {} } as never, ctx);
		verdicts.push(verdict);
		if (verdict?.block) break;
		const result = (await fake.fire(
			"message_end",
			{ message: { role: "toolResult", toolCallId: `c${reply}`, toolName: "bash", content: [] } },
			ctx,
		)) as { message?: { content: Array<{ text: string }> } } | undefined;
		notes.push(result?.message?.content.map((part) => part.text).join("") ?? "");
	}
	return { verdicts, notes, failed };
}

it("has no request limit with a user present and one without", () => {
	expect(runRequestLimit(undefined, true)).toBe(ATTENDED_MAX_REQUESTS);
	expect(runRequestLimit(undefined, false)).toBe(UNATTENDED_MAX_REQUESTS);
	expect(runRequestLimit(40, true)).toBe(40);
	expect(runRequestLimit(0, false)).toBe(0);
});

it("notes at the limit once and ends an unattended run at 1.5 times it", async () => {
	const { verdicts, notes, failed } = await run({ limits: { run: { maxRequests: 10 } } }, { hasUI: false }, 30);
	expect(verdicts).toHaveLength(15);
	expect(verdicts.at(-1)).toMatchObject({ block: true, terminate: true });
	expect(verdicts.at(-1)?.reason).toContain("15");
	expect(notes.filter(Boolean)).toHaveLength(1);
	expect(notes[9]).toContain("10");
	expect(failed).toEqual(["Stopped by the request budget."]);
});

it("uses the limit of the model in use", async () => {
	const settings = { limits: { run: { maxRequests: 100 }, models: { "p/*": { run: { maxRequests: 4 } } } } };
	const { verdicts } = await run(settings, { hasUI: false }, 30);
	expect(verdicts).toHaveLength(6);
});

it("asks a present user, and a yes grants the limit again", async () => {
	const settings = { limits: { run: { maxRequests: 4 } } };
	const granted = await run(settings, { hasUI: true, confirms: [true] }, 30);
	// Stopped at 6, granted 4 more: the next stop is at 10, where nobody says yes.
	expect(granted.verdicts).toHaveLength(10);
	expect(granted.notes.filter(Boolean)).toHaveLength(2);
	const refused = await run(settings, { hasUI: true, confirms: [false] }, 30);
	expect(refused.verdicts).toHaveLength(6);
});

it("counts nothing for a subagent, a present user without a limit, or a limit of 0", async () => {
	for (const [settings, options] of [
		[{ limits: { run: { maxRequests: 2 } } }, { hasUI: false, isSubagent: true }],
		[{}, { hasUI: true }],
		[{ limits: { run: { maxRequests: 0 } } }, { hasUI: false }],
	] as const) {
		const { verdicts, notes } = await run(settings, options, 20);
		expect(verdicts.every((verdict) => verdict === undefined)).toBe(true);
		expect(notes.filter(Boolean)).toEqual([]);
	}
});

it("takes the loop counts and the clearing window as parameters", () => {
	expect(loopNote("bash", 3, false)).toBeDefined();
	expect(loopNote("bash", 3, false, { noteAt: 4, stopAt: 6, haltAt: 9 })).toBeUndefined();
	expect(loopNote("bash", 4, false, { noteAt: 4, stopAt: 6, haltAt: 9 })).toBeDefined();
	const messages = Array.from({ length: 6 }, () => ({ message: { role: "assistant", content: [] } }));
	const candidates = [{ id: "old", index: 1, text: "x" }];
	expect(inRecentUse(candidates as never, messages as never, new Map()).has("old")).toBe(true);
	expect(inRecentUse(candidates as never, messages as never, new Map(), { keepTurns: 2 }).has("old")).toBe(false);
});

/** Lets every queued promise callback and I/O turn run. */
const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A main session's budget past its hard limit of `maxRequests: 2` (3 requests), with a user present. */
async function pastHardLimit() {
	const fake = fakeHost({ limits: { run: { maxRequests: 2 } } });
	const gate = registerRunBudget(fake.api, false);
	const ctx = fakeCtx({ cwd: "/repo", hasUI: true, model: { provider: "p", id: "m" } });
	await fake.fire("before_agent_start", { messageType: "user", prompt: "go" }, ctx);
	for (let reply = 0; reply < 3; reply++)
		await fake.fire("message_end", { message: { role: "assistant", content: [] } }, ctx);
	return { gate, ctx, check: () => gate({ toolName: "bash", toolCallId: "c", input: {} } as never, ctx) };
}

it("keeps counting through runs that wakes start, and starts again at a user's prompt", async () => {
	const fake = fakeHost({ limits: { run: { maxRequests: 4 } } });
	const gate = registerRunBudget(fake.api, false);
	const ctx = fakeCtx({ cwd: "/repo", hasUI: false, model: { provider: "p", id: "m" } });
	const reply = async (id: string): Promise<Verdict> => {
		await fake.fire("message_end", { message: { role: "assistant", content: [] } }, ctx);
		return gate({ toolName: "bash", toolCallId: id, input: {} } as never, ctx);
	};
	await fake.fire("before_agent_start", { messageType: "user", prompt: "go" }, ctx);
	for (let i = 0; i < 3; i++) expect(await reply(`a${i}`)).toBeUndefined();
	// A timer wakes the session: the run its prompt started goes on, so its requests still count (hard limit 6).
	await fake.fire("before_agent_start", { messageType: "custom", message: { customType: "octocode-timer" } }, ctx);
	for (let i = 0; i < 2; i++) expect(await reply(`b${i}`)).toBeUndefined();
	expect(await reply("b2")).toMatchObject({ block: true, terminate: true });
	await fake.fire("before_agent_start", { messageType: "user", prompt: "go on" }, ctx);
	expect(await reply("c0")).toBeUndefined();
});

it("settles the budget question when the run is aborted while it is open", async () => {
	const { ctx, check } = await pastHardLimit();
	const controller = new AbortController();
	Object.assign(ctx, { signal: controller.signal });
	let opened = 0;
	// A dialog the user never answers: only its signal closes it, as the terminal's does.
	Object.assign(ctx.ui, {
		confirm: (_title: string, _message: string, options?: { signal?: AbortSignal }) =>
			new Promise<boolean>((resolve) => {
				opened++;
				if (options?.signal?.aborted) return resolve(false);
				options?.signal?.addEventListener("abort", () => resolve(false), { once: true });
			}),
	});
	let settled = false;
	const verdict = check().then((result) => {
		settled = true;
		return result;
	});
	await settle();
	expect(opened).toBe(1);
	controller.abort();
	await settle();
	expect(settled).toBe(true);
	expect(await verdict).toMatchObject({ block: true });
});

it("asks only once the dialog already open has closed", async () => {
	const { ctx, check } = await pastHardLimit();
	let asked = 0;
	Object.assign(ctx.ui, {
		confirm: async () => {
			asked++;
			return true;
		},
	});
	let close!: () => void;
	const open = withDialog(() => new Promise<void>((resolve) => (close = resolve)));
	const verdict = check();
	await settle();
	expect(asked).toBe(0);
	close();
	await open;
	expect(await verdict).toBeUndefined();
	expect(asked).toBe(1);
});

it("accumulates requests across custom and non-user wake turns and halts at 1.5x maxRequests", async () => {
	const fake = fakeHost({ limits: { run: { maxRequests: 4 } } });
	const gate = registerRunBudget(fake.api, false);
	const ctx = fakeCtx({ cwd: "/repo", hasUI: false, model: { provider: "p", id: "m" } });
	const failed: string[] = [];
	ctx.failRun = (reason: string) => void failed.push(reason);
	const reply = async (id: string): Promise<Verdict> => {
		await fake.fire("message_end", { message: { role: "assistant", content: [] } }, ctx);
		return gate({ toolName: "bash", toolCallId: id, input: {} } as never, ctx);
	};
	await fake.fire("before_agent_start", { messageType: "user", prompt: "start unattended" }, ctx);
	expect(await reply("r1")).toBeUndefined();
	expect(await reply("r2")).toBeUndefined();
	// Custom wake (timer/report/mail) must not reset request count.
	await fake.fire("before_agent_start", { messageType: "custom", message: { customType: "octocode-mail" } }, ctx);
	expect(await reply("r3")).toBeUndefined();
	expect(await reply("r4")).toBeUndefined();
	// Non-user wake without messageType: "user" must also not reset request count.
	await fake.fire("before_agent_start", { type: "before_agent_start" }, ctx);
	expect(await reply("r5")).toBeUndefined();
	// 6th request hits 1.5x maxRequests (4 * 1.5 = 6) and halts.
	expect(await reply("r6")).toMatchObject({ block: true, terminate: true });
	expect(failed).toEqual(["Stopped by the request budget."]);
	// Only a genuine user prompt resets the run counter.
	await fake.fire("before_agent_start", { messageType: "user", prompt: "new run" }, ctx);
	expect(await reply("r7")).toBeUndefined();
});
