import path from "node:path";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { baseEnv, prepareChild, type PreparedChild } from "./agent-context/capture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { childRunOf, fauxModel, hostParentOf } from "./run-host/harness.ts";
import { hostRuns, writeInput } from "./run-host/pool-harness.ts";
import { setCurrentSession } from "../../src/storage/runtime-paths.ts";

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** What a request carried, as one string. */
const carried = (context: TranscriptContext): string => JSON.stringify(context.messages);
const count = (text: string, part: string): number => text.split(part).length - 1;
const until = async (condition: () => boolean, ms = 15_000): Promise<void> => {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > ms) throw new Error("timed out waiting for the condition");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
};

/**
 * A background child (`parentWaits` false) of a joined parent, run by the runtime through its run host: the same team
 * database, the child under the id its parent chose. The parent is a `Team` of this process, as in the product.
 */
async function teamChild() {
	const prepared: PreparedChild = await prepareChild("implementer", "implementer");
	closers.push(() => prepared.cleanup());
	// The team database is the fixture's agent database, which also holds the trust decision for the child's folder.
	const parentHost = fakeHost();
	const parent = new Team(parentHost.api, baseEnv(prepared.fx));
	await parent.start(fakeCtx({ cwd: prepared.fx.cwd }));
	const parentId = parent.join().id;
	closers.push(() => parent.stop());
	const { faux, feature } = fauxModel();
	const pool = new RustPoolExecutor({
		runHostParent: () => ({
			...hostParentOf(prepared, feature),
			env: baseEnv(prepared.fx),
		}),
	});
	closers.push(() => pool.close());
	const run = childRunOf(prepared, { identity: { parentId, parentWaits: false } });
	setCurrentSession("parent-session-example", prepared.fx.cwd);
	return { prepared, parent, pool, run, faux, childId: run.identity.id };
}

describe.runIf(hostRuns)("team mail for a background child the runtime runs", () => {
	it("a teammate's messages reach the child's next model request, in order and once each", async () => {
		const child = await teamChild();
		const requests: TranscriptContext[] = [];
		const target = (name: string) => path.join(child.prepared.runIn.cwd, name);
		// The team hands over the next message only once the model has read the one before it, so the second waits for request 2.
		// A message that comes while a request is under way joins the next one: it is handed over when the step ends.
		let firstSent = false;
		let secondSent = false;
		child.faux.setResponses([
			async (context) => {
				requests.push(context);
				await until(() => firstSent);
				return fauxAssistantMessage([fauxToolCall("file", writeInput(target("a.txt"), "x\n"))], {
					stopReason: "toolUse",
				});
			},
			async (context) => {
				requests.push(context);
				await until(() => secondSent);
				return fauxAssistantMessage([fauxToolCall("file", writeInput(target("b.txt"), "x\n"))], {
					stopReason: "toolUse",
				});
			},
			(context) => (requests.push(context), fauxAssistantMessage("Done: finished")),
		]);
		const running = child.pool.execute(child.run);
		await until(() => child.parent.members().some((member) => member.id === child.childId));
		const first = await child.parent.send(child.childId, "MAIL: first, use the other API", { replyRequired: false });
		expect(first).toMatchObject({ sent: [child.childId] });
		firstSent = true;
		// The second message comes once the model is reading the first.
		await until(() => requests.length >= 2);
		await child.parent.send(child.childId, "MAIL: second, and mind the tests", { replyRequired: false });
		secondSent = true;
		const outcome = await running;
		expect(outcome.error).toBeUndefined();
		expect(outcome.text).toContain("finished");
		expect(requests).toHaveLength(3);
		expect(carried(requests[0])).not.toContain("MAIL:");
		expect(count(carried(requests[1]), "MAIL: first")).toBe(1);
		expect(carried(requests[1])).not.toContain("MAIL: second");
		const last = carried(requests[2]);
		expect(count(last, "MAIL: first")).toBe(1);
		expect(count(last, "MAIL: second")).toBe(1);
		expect(last.indexOf("MAIL: first")).toBeLessThan(last.indexOf("MAIL: second"));
	}, 120_000);

	it("mail that reaches the runtime during the child's last turn continues the run instead of being lost", async () => {
		const child = await teamChild();
		const requests: TranscriptContext[] = [];
		let sent = false;
		child.faux.setResponses([
			async (context) => {
				requests.push(context);
				await until(() => sent);
				return fauxAssistantMessage("Done: first answer");
			},
			(context) => (requests.push(context), fauxAssistantMessage("Done: answer after the mail")),
		]);
		const running = child.pool.execute(child.run);
		await until(() => child.parent.members().some((member) => member.id === child.childId));
		await child.parent.send(child.childId, "MAIL: one more thing", { replyRequired: false });
		sent = true;
		const outcome = await running;
		expect(outcome.text).toContain("answer after the mail");
		expect(requests).toHaveLength(2);
		expect(count(carried(requests[1]), "MAIL: one more thing")).toBe(1);
	}, 120_000);

	it("a parent's interrupt is delivered with the next request, once, and the run goes on to finish", async () => {
		const child = await teamChild();
		const requests: TranscriptContext[] = [];
		let interrupted = false;
		child.faux.setResponses([
			async (context) => {
				requests.push(context);
				await until(() => interrupted);
				return fauxAssistantMessage(
					[fauxToolCall("file", writeInput(path.join(child.prepared.runIn.cwd, "i.txt"), "x\n"))],
					{
						stopReason: "toolUse",
					},
				);
			},
			(context) => (requests.push(context), fauxAssistantMessage("Done: finished")),
		]);
		const running = child.pool.execute(child.run);
		await until(() => child.parent.members().some((member) => member.id === child.childId));
		const sent = await child.parent.send(child.childId, "MAIL: drop that, do this instead", {
			replyRequired: false,
			interrupt: true,
		});
		expect(sent).toMatchObject({ sent: [child.childId] });
		interrupted = true;
		const outcome = await running;
		expect(outcome.error).toBeUndefined();
		// Not held for a settle that never comes: the message is in the next request, once, and the run went on to finish.
		expect(requests).toHaveLength(2);
		expect(count(carried(requests[1]), "MAIL: drop that, do this instead")).toBe(1);
		expect(outcome.text).toContain("finished");
	}, 120_000);

	it("mail sent after the run settled is not delivered: the sender hears the child has left", async () => {
		const child = await teamChild();
		child.faux.setResponses([fauxAssistantMessage("Done: all set")]);
		await child.pool.execute(child.run);
		const late = await child.parent.send(child.childId, "MAIL: too late", { replyRequired: false });
		// As for a process child that exited: the child has left the team, so nothing is sent and the sender is told.
		expect(late).toEqual({ error: expect.stringContaining("left the team") });
	}, 120_000);
});
