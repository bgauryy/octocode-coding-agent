import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionInputQueue } from "../src/core/agent-session/input-queue.ts";
import { lockSessionFile } from "../src/core/session-manager/shared-file.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { withInputOrigin } from "../src/core/input-origin.ts";
import { Agent } from "./helpers/runtime-agent.ts";

let dir: string;
const queues: SessionInputQueue[] = [];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pending-input-"));
	vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", dir);
});
afterEach(() => {
	for (const queue of queues.splice(0)) queue.dispose();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

function open(file?: string, sessionManager = file ? SessionManager.open(file) : SessionManager.create(dir, dir)) {
	const agent = new Agent({
		followUpMode: "all",
		streamFn: () => {
			throw new Error("unexpected request");
		},
	});
	const inputs = new SessionInputQueue({
		session: { sessionManager, agent, isStreaming: true, model: { input: ["text", "image"] } },
		emit: () => {},
	} as never);
	queues.push(inputs);
	return { inputs, agent, sessionManager, file: sessionManager.getSessionFile()! };
}

it("replays only the unwritten suffix of a selected batch with identical prompts", async () => {
	const first = open();
	for (let i = 0; i < 2; i++) await first.inputs.queue("followUp", "same");
	const batch = first.agent.peekQueuedMessages();
	expect(batch).toHaveLength(2);
	first.inputs.deliverSelected(batch);
	const message = batch[0];
	if (message.role !== "user") throw new Error("expected queued user");
	const receipt = first.inputs.receiptFor(message)!;
	// Crash after append, before the microtask that clears this receipt. Neither entry is editable now.
	expect(first.sessionManager.appendMessage(message, "follow-up", receipt)).toBe(receipt.entryId);
	first.inputs.dispose();
	const resumed = open(first.file);
	expect(resumed.inputs.queuedInputs).toMatchObject([{ id: "q2", text: "same" }]);
	const other = resumed.agent.peekQueuedMessages()[0];
	expect(resumed.inputs.receiptFor(other)?.entryId).not.toBe(receipt.entryId);
	resumed.inputs.discard(other);
	resumed.inputs.dispose();
	expect(open(first.file).inputs.queuedInputs).toEqual([]);
});

it("keeps client, source, expanded input, edits, attachments, order and holds, and withdraws once", async () => {
	const first = open();
	await withInputOrigin("web", () =>
		first.inputs.queue("followUp", "expanded", [{ type: "image", mimeType: "image/png", data: "YQ==" }], {
			text: "original",
			source: "rpc",
			expandedPaths: new Set(["skill.md"]),
		}),
	);
	await first.inputs.queue("steer", "old");
	await first.inputs.queue("followUp", "editing");
	await first.inputs.queue("followUp", "remove");
	first.inputs.replace("q2", "edited");
	first.inputs.setMode("q2", "followUp");
	first.inputs.move("q2", "up");
	first.inputs.move("q2", "up");
	first.inputs.hold("q3");
	first.inputs.remove("q4");
	expect(open(first.file).inputs.queuedInputs).toEqual([]);
	first.inputs.dispose();
	const resumed = open(first.file);
	expect(resumed.inputs.queuedInputs).toMatchObject([
		{ id: "q1", text: "expanded", source: "rpc", imageCount: 1 },
		{ id: "q2", text: "edited" },
		{ id: "q3", held: true },
	]);
	const batch = resumed.agent.peekQueuedMessages();
	expect(batch).toHaveLength(2);
	expect(resumed.inputs.getUserInput(batch[0])).toMatchObject({
		text: "original",
		source: "rpc",
		expandedPaths: new Set(["skill.md"]),
	});
	expect(resumed.inputs.consumeQueuedUserMessage(batch[0])).toBe("web");
	resumed.inputs.discard(batch[0]);
	expect(resumed.inputs.clear()).toEqual({ steering: [], followUp: ["edited", "editing"] });
	expect(open(first.file).inputs.queuedInputs).toEqual([]);
});

it("does not admit a message when its journal cannot be written", async () => {
	const { inputs, agent } = open();
	writeFileSync(join(dir, "pending-input"), "occupied");
	await expect(inputs.queue("steer", "never accepted")).rejects.toThrow();
	expect(inputs.queuedInputs).toEqual([]);
	expect(agent.hasQueuedMessages()).toBe(false);
});

it("does not replay an interrupted selection even before message_start", async () => {
	const first = open();
	await first.inputs.queue("steer", "cancel me");
	first.inputs.deliverSelected(first.agent.peekQueuedMessages());
	first.inputs.interrupt();
	first.inputs.dispose();
	expect(open(first.file).inputs.queuedInputs).toEqual([]);
});

it("keeps the receipt during a rebind until a delayed transcript append reaches disk", async () => {
	const first = open();
	await first.inputs.queue("steer", "delayed");
	const [message] = first.agent.peekQueuedMessages();
	if (message.role !== "user") throw new Error("expected queued user");
	const receipt = first.inputs.receiptFor(message)!;
	const pending = () => readdirSync(join(dir, "pending-input")).filter((name) => name.endsWith(".json"));
	const release = lockSessionFile(first.file);
	try {
		first.sessionManager.appendMessage(message, "steer", receipt);
		first.inputs.dispose();
		expect(open(first.file, first.sessionManager).inputs.queuedInputs).toEqual([]);
		expect(readFileSync(first.file, "utf8")).not.toContain(receipt.entryId);
		expect(pending()).toHaveLength(1);
	} finally {
		release();
	}
	await vi.waitFor(() => expect(pending()).toEqual([]));
	expect(readFileSync(first.file, "utf8").split(receipt.entryId)).toHaveLength(2);
	expect(open(first.file).inputs.queuedInputs).toEqual([]);
});

it("refuses duplicate receipts without replaying or erasing the pending input", async () => {
	const first = open();
	await first.inputs.queue("steer", "only once");
	first.inputs.dispose();
	const folder = join(dir, "pending-input");
	const file = join(
		folder,
		readdirSync(folder).find((name) => name.endsWith(".json"))!,
	);
	const [row] = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify([row, { ...row, id: "q2" }]));
	expect(() => open(first.file)).toThrow("Invalid pending input record");
	writeFileSync(file, JSON.stringify([row]));
	expect(open(first.file).inputs.steeringMessages).toEqual(["only once"]);
});
