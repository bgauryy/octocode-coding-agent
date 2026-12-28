import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import {
	editsSincePassingCheck,
	evidenceIndicator,
	freshPassingReceipts,
} from "../../src/octocode/backlog/receipts.ts";
import type { QaRequest, QaReview } from "../../src/octocode/backlog/qa-gate.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { beginVerification, finishVerification, receiptId } from "../../src/octocode/files/bash/verification.ts";
import { recordMutation } from "../../src/octocode/files/feedback/revisions.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-receipts-")));
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

const SESSION = "session-test";
const READY = { goal: "Result can be checked", why: "Users need it" };
const DONE = { summary: "did it", verification: "passed: ran the check", files: ["src/a.ts"] };

/** A saved `bash` result as the session holds it: the receipt sits in `details.verification`. */
function bashEntry(code: number, command = "yarn test") {
	const receipt = finishVerification(beginVerification(command, "/repo", SESSION, Date.now()), {
		code,
		signal: null,
		seconds: 1,
	});
	return {
		receipt,
		entry: { type: "message", message: { role: "toolResult", toolName: "bash", details: { verification: receipt } } },
	};
}

function setup(qa = false) {
	const requests: QaRequest[] = [];
	let reply: QaReview = { skipped: "no small model" };
	const fake = fakeHost(qa ? { backlog: { qa: "all" } } : {});
	registerBacklog(fake.api, {
		commands: new Subcommands(),
		isSubagent: false,
		...(qa
			? {
					review: async (request: QaRequest) => {
						requests.push(request);
						return reply;
					},
				}
			: {}),
	});
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const ctx = fakeCtx({ cwd, idle: false });
	const entries: unknown[] = [];
	ctx.sessionManager.getBranch = (() => entries) as never;
	const call = async (params: Record<string, unknown>) =>
		(
			(await fake.tools
				.get(backlogToolName(params.op))
				.execute("id", { reason: "test", ...params }, undefined, undefined, ctx)) as {
				content: Array<{ text: string }>;
			}
		).content[0].text;
	const store = () => new BacklogStore(() => workspaceDb(cwd).agent, workspaceDb(cwd).workspace.id);
	const open = async () => {
		await call({ op: "add", items: [{ title: "Work", ...READY, state: "todo", priority: "p1", type: "feature" }] });
		await call({ op: "claim", id: "B1" });
	};
	return { call, store, open, entries, requests, answer: (next: QaReview) => (reply = next) };
}

describe("a completion that cites a shell receipt", () => {
	it("stores the receipt's facts and shows a recorded check when it is fresh and exited 0", async () => {
		const t = setup();
		await t.open();
		const { receipt, entry } = bashEntry(0);
		t.entries.push(entry);
		await t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: receiptId(receipt) } });
		const done = t.store().get("B1")!.completions[0];
		expect(done.receipt).toMatchObject({ id: receiptId(receipt), command: "yarn test", exitCode: 0, stale: false });
		expect(evidenceIndicator(done)).toBe("Recorded check");
	});

	it("keeps a secret in the cited command off the board while the id still names the receipt", async () => {
		const t = setup();
		await t.open();
		const token = `ghp_${"a1B2".repeat(9)}`;
		const { receipt, entry } = bashEntry(0, `GH_TOKEN=${token} gh api user`);
		t.entries.push(entry);
		await t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: receiptId(receipt) } });
		const done = t.store().get("B1")!.completions[0];
		expect(done.receipt?.id).toBe(receiptId(receipt));
		expect(done.receipt?.command).not.toContain(token);
		expect(done.receipt?.command).toContain("gh api user");
	});

	it("is Stale when a later edit moved the workspace past the receipt", async () => {
		const t = setup();
		await t.open();
		t.entries.push(bashEntry(0).entry);
		recordMutation(SESSION);
		await t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: "latest" } });
		const done = t.store().get("B1")!.completions[0];
		expect(done.receipt?.stale).toBe(true);
		expect(evidenceIndicator(done)).toBe("Stale");
	});

	it("keeps a nonzero exit from reading as a recorded check", async () => {
		const t = setup();
		await t.open();
		t.entries.push(bashEntry(2).entry);
		await t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: "latest" } });
		expect(evidenceIndicator(t.store().get("B1")!.completions[0])).toBe("Reported");
	});

	it("is refused when the id is not a receipt of this session", async () => {
		const t = setup();
		await t.open();
		t.entries.push(bashEntry(0).entry);
		await expect(
			t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: "other-session:1:abc" } }),
		).rejects.toThrow(/not a receipt of this session/);
		expect(t.store().get("B1")?.state).toBe("ongoing");
	});

	it("takes the finished receipt of a check that ran in the background as the latest", async () => {
		const t = setup();
		await t.open();
		const started = beginVerification("yarn test", "/repo", SESSION, Date.now());
		// The bash result holds the running receipt; the job's exit report holds the finished one.
		t.entries.push({
			type: "message",
			message: { role: "toolResult", toolName: "bash", details: { job: "bash-2", verification: started } },
		});
		const finished = finishVerification(started, { code: 0, signal: null, seconds: 3 });
		t.entries.push({
			type: "custom_message",
			customType: "octocode-bash-job",
			content: "bash-2 exited 0",
			details: { id: "bash-2", command: "yarn test", verification: finished },
			display: true,
		});
		await t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: "latest" } });
		const done = t.store().get("B1")!.completions[0];
		expect(done.receipt).toMatchObject({ id: receiptId(finished), state: "finished", exitCode: 0 });
		expect(evidenceIndicator(done)).toBe("Recorded check");
	});

	it("names a passing background job that ran without verify: true as the check to rerun", async () => {
		const t = setup();
		await t.open();
		t.entries.push({
			type: "custom_message",
			customType: "octocode-bash-job",
			content: "bash-3 finished",
			details: { id: "bash-3", command: "npx vitest run test/a.test.ts", how: "finished", ok: true },
			display: true,
		});
		const refused = t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: "latest" } });
		await expect(refused).rejects.toThrow(/npx vitest run test\/a\.test\.ts/);
		await expect(refused).rejects.toThrow(/verify: true/);
		expect(t.store().get("B1")?.state).toBe("ongoing");
	});

	it("does not count a background job's check after a later edit", async () => {
		const t = setup();
		await t.open();
		const started = beginVerification("yarn test", "/repo", SESSION, Date.now());
		const finished = finishVerification(started, { code: 0, signal: null, seconds: 3 });
		t.entries.push({
			type: "custom_message",
			customType: "octocode-bash-job",
			content: "bash-2 exited 0",
			details: { id: "bash-2", command: "yarn test", verification: finished },
			display: true,
		});
		recordMutation(SESSION);
		await t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: "latest" } });
		expect(t.store().get("B1")!.completions[0].receipt?.stale).toBe(true);
	});

	it("refuses latest with no receipt, naming verify: true and the text-only way", async () => {
		const t = setup();
		await t.open();
		// A check run without verify: true records no receipt.
		t.entries.push({ type: "message", message: { role: "toolResult", toolName: "bash", details: {} } });
		const refused = t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: "latest" } });
		await expect(refused).rejects.toThrow(/verify: true/);
		await expect(refused).rejects.toThrow(/without `receipt`/);
		expect(t.store().get("B1")?.state).toBe("ongoing");
	});

	it("is Reported without a receipt", async () => {
		const t = setup();
		await t.open();
		await t.call({ op: "done", id: "B1", completion: DONE });
		const done = t.store().get("B1")!.completions[0];
		expect(done.receipt).toBeUndefined();
		expect(evidenceIndicator(done)).toBe("Reported");
	});

	it("is Skipped when the QA review did not run, and a retry replays instead of conflicting", async () => {
		const t = setup(true);
		await t.open();
		await t.call({ op: "done", id: "B1", completion: DONE });
		expect(evidenceIndicator(t.store().get("B1")!.completions[0])).toBe("Skipped");
	});

	it("hands the reviewer the receipt's facts", async () => {
		const t = setup(true);
		await t.open();
		const { receipt, entry } = bashEntry(0);
		t.entries.push(entry);
		await t.call({ op: "done", id: "B1", completion: { ...DONE, receipt: receiptId(receipt) } });
		expect(t.requests[0].receipt).toMatchObject({ command: "yarn test", exitCode: 0, stale: false });
		expect(t.requests[0].verification).toContain("Recorded check");
	});

	it("takes a reason in place of a receipt in a reviewed batch, as in a single done", async () => {
		const t = setup(true);
		await t.open();
		const completion = { ...DONE, receipt: "none: checked before this session" };
		const reply = await t.call({ op: "done", items: [{ id: "B1", completion }] });
		expect(reply).toContain("Receipt: none, by choice (checked before this session)");
		expect(t.store().get("B1")!.state).toBe("done");
		expect(t.requests).toHaveLength(1);
	});

	it("replays a retry with the facts it was first written with", async () => {
		const t = setup();
		await t.open();
		t.entries.push(bashEntry(0).entry);
		const completion = { ...DONE, receipt: "latest", operationKey: "k1" };
		await t.call({ op: "done", id: "B1", completion });
		recordMutation(SESSION);
		await t.call({ op: "done", id: "B1", completion });
		expect(t.store().get("B1")!.completions).toHaveLength(1);
	});
});

describe("a done that cites nothing", () => {
	const claimed = { ...DONE, verification: "passed: ran yarn test, 12 passed" };
	const fileEdit = (path: string) => ({
		type: "message",
		message: { role: "toolResult", toolName: "file", details: { outcomes: [{ path, ok: true }] } },
	});

	it("attaches the one fresh passing receipt whose command the verification names, and says so", async () => {
		const t = setup();
		await t.open();
		const { receipt, entry } = bashEntry(0);
		t.entries.push(bashEntry(0, "yarn lint").entry, entry);
		const reply = await t.call({ op: "done", id: "B1", completion: claimed });
		expect(reply).toContain(`Receipt: attached ${receiptId(receipt)} (yarn test; exit 0;`);
		expect(t.store().get("B1")!.completions[0].receipt).toMatchObject({ id: receiptId(receipt), stale: false });
	});

	it("refuses when two fresh passing receipts are named, listing id, command and age, and leaves the item", async () => {
		const t = setup();
		await t.open();
		t.entries.push(bashEntry(0, "yarn test").entry, bashEntry(0, "yarn test --run").entry);
		const call = t.call({
			op: "done",
			id: "B1",
			completion: { ...claimed, verification: "passed: ran yarn test and yarn test --run" },
		});
		await expect(call).rejects.toThrow(
			/names 2 fresh passing checks[\s\S]*yarn test --run[\s\S]*s ago[\s\S]*none: <why/,
		);
		expect(t.store().get("B1")?.state).toBe("ongoing");
	});

	it("completes with an explicit reason, text-only, and with a chosen id", async () => {
		const t = setup();
		await t.open();
		t.entries.push(bashEntry(0).entry, bashEntry(0, "yarn test --run").entry);
		const none = await t.call({
			op: "done",
			id: "B1",
			completion: { ...claimed, receipt: "none: ran it in another checkout", operationKey: "a" },
		});
		expect(none).toContain("Receipt: none, by choice (ran it in another checkout)");
		expect(t.store().get("B1")!.completions[0].receipt).toBeUndefined();
	});

	it("lists unnamed fresh candidates without refusing, since nothing matches", async () => {
		const t = setup();
		await t.open();
		const { receipt, entry } = bashEntry(0, "yarn lint");
		t.entries.push(entry);
		const reply = await t.call({ op: "done", id: "B1", completion: claimed });
		expect(reply).toContain(`${receiptId(receipt)}: yarn lint`);
		expect(reply).toContain("does not name");
		// The item is already written: the advice is for the next done, never a resend.
		expect(reply).not.toContain("Resend");
		expect(reply).toContain("Next time, set completion.receipt");
		expect(t.store().get("B1")!.completions[0].receipt).toBeUndefined();
	});

	it("never attaches a stale receipt and names the files edited since the check", async () => {
		const t = setup();
		await t.open();
		t.entries.push(bashEntry(0).entry, fileEdit("src/a.ts"));
		recordMutation(SESSION);
		const reply = await t.call({ op: "done", id: "B1", completion: claimed });
		expect(reply).toContain("edited since the last passing check (yarn test): src/a.ts");
		expect(t.store().get("B1")!.completions[0].receipt).toBeUndefined();
	});

	it("says no check ran when the session has no receipt, and a failed run is no candidate", async () => {
		const t = setup();
		await t.open();
		t.entries.push(bashEntry(1).entry, fileEdit("src/b.ts"));
		const reply = await t.call({ op: "done", id: "B1", completion: claimed });
		expect(reply).toContain("no fresh passing check ran");
		expect(reply).toContain("src/b.ts");
	});
});

describe("freshPassingReceipts and editsSincePassingCheck", () => {
	it("lists only finished, exit-0, non-stale receipts, oldest first, one per id", () => {
		const stale = bashEntry(0, "yarn old");
		recordMutation(SESSION);
		const failed = bashEntry(1, "yarn failed");
		const first = bashEntry(0, "yarn one");
		const second = bashEntry(0, "yarn two");
		const listed = freshPassingReceipts([stale.entry, failed.entry, first.entry, second.entry, first.entry]);
		expect(listed.map((r) => r.command)).toEqual(["yarn two", "yarn one"]);
		expect(listed.every((r) => !r.stale && r.exitCode === 0 && typeof r.startedAt === "number")).toBe(true);
	});

	it("drops a receipt that a later edit moved past", () => {
		const check = bashEntry(0, "yarn before-edit");
		expect(freshPassingReceipts([check.entry])).toHaveLength(1);
		recordMutation(SESSION);
		expect(freshPassingReceipts([check.entry])).toEqual([]);
	});

	it("resets the edited files only at a fresh passing receipt, not at a stale or failed one", () => {
		const old = bashEntry(0, "yarn old");
		recordMutation(SESSION);
		const failed = bashEntry(1, "yarn failed");
		const fresh = bashEntry(0, "yarn fresh");
		const edit = (path: string) => ({
			type: "message",
			message: { role: "toolResult", toolName: "file", details: { outcomes: [{ path, ok: true }] } },
		});
		expect(editsSincePassingCheck([edit("a.ts"), old.entry, failed.entry])).toEqual({
			files: ["a.ts"],
			command: "yarn old",
		});
		expect(editsSincePassingCheck([edit("a.ts"), fresh.entry, edit("b.ts")])).toEqual({
			files: ["b.ts"],
			command: "yarn fresh",
		});
	});
});

describe("anchors recorded on a completed item", () => {
	it("come from the item's own files and text, not from the files the session happened to read", async () => {
		const t = setup();
		await t.open();
		const repo = path.join(tmp, "repo");
		fs.mkdirSync(path.join(repo, "src"), { recursive: true });
		for (const name of ["a.ts", "unrelated.ts"]) fs.writeFileSync(path.join(repo, "src", name), "export {};\n");
		t.entries.push(
			{
				type: "message",
				id: "m1",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "c1", name: "read", arguments: { path: path.join(repo, "src/unrelated.ts") } },
					],
				},
			},
			{
				type: "message",
				id: "m2",
				message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "x" }] },
			},
		);
		await t.call({ op: "done", id: "B1", completion: { ...DONE, files: ["src/a.ts"] } });
		const anchors = t.store().anchorsOf("B1");
		expect(anchors.some((a) => a.startsWith("src/a.ts"))).toBe(true);
		expect(anchors.some((a) => a.includes("unrelated"))).toBe(false);
	});
});
