import { entryWritten, joinReceipt, pendingEntryWrite, trackEntry } from "../src/core/session-manager/entry-receipt.ts";
import { it, expect, vi, onTestFinished } from "vitest";
import { createHarness } from "./suite/harness.ts";
import {
	appendCustomBatch,
	attachCustomReceipt,
	carryCustomReceipt,
	markCustomMessageAdmitted,
	onCustomMessageAdmitted,
} from "../src/core/agent-session/custom-receipt.ts";
import type { CustomMessage } from "../src/core/messages.ts";

it("acknowledges one admission across retries without consuming a later registration", () => {
	const source = {};
	const copy = (): CustomMessage => ({
		role: "custom",
		customType: "job",
		display: true,
		timestamp: 1,
		content: "done",
	});
	const first = copy(),
		retry = copy();
	const ack = vi.fn(),
		later = vi.fn();
	onCustomMessageAdmitted(source, ack);
	carryCustomReceipt(source, first);
	carryCustomReceipt(source, retry);
	markCustomMessageAdmitted(retry);
	onCustomMessageAdmitted(source, later);
	markCustomMessageAdmitted(first);
	markCustomMessageAdmitted(source);
	expect(ack).toHaveBeenCalledTimes(1);
	expect(later).toHaveBeenCalledTimes(1);
});

it("acknowledges reserved retries while publishing one transcript entry and preserving independent messages", async () => {
	const harness = await createHarness();
	onTestFinished(() => harness.cleanup());
	const host = { session: harness.session, emit: vi.fn(), refreshContext: vi.fn() };
	const message = (): CustomMessage => ({
		role: "custom",
		customType: "job",
		display: true,
		timestamp: 1,
		content: "done",
	});
	const reserved = (content = "done") => {
		const entry = { ...message(), content };
		const recorded = vi.fn();
		attachCustomReceipt(entry, { entryId: "wake-42", recorded });
		return { entry, recorded };
	};
	const first = reserved(),
		retry = reserved();
	appendCustomBatch(host, [first.entry]);
	appendCustomBatch(host, [retry.entry]);
	await Promise.resolve();
	expect(first.recorded).toHaveBeenCalledTimes(1);
	expect(retry.recorded).toHaveBeenCalledTimes(1);
	expect(host.emit.mock.calls.map(([event]) => event.type)).toEqual(["message_start", "message_end"]);
	expect(host.refreshContext).toHaveBeenCalledTimes(1);
	expect(() => appendCustomBatch(host, [reserved("different").entry])).toThrow(/conflicts/);
	appendCustomBatch(host, [message(), message()]);
	expect(host.emit).toHaveBeenCalledTimes(6);
});

it("notifies each distinct receipt once while retry copies wait for the transcript lock", async () => {
	const entry = {
		type: "custom_message" as const,
		id: "same",
		parentId: null,
		timestamp: new Date().toISOString(),
		customType: "job",
		content: "done",
		display: true,
	};
	const receipt = { entryId: entry.id, recorded: vi.fn() };
	const other = { entryId: entry.id, recorded: vi.fn() };
	trackEntry(entry, receipt);
	joinReceipt({ ...entry }, entry, receipt);
	joinReceipt({ ...entry }, entry, other);
	const settled = pendingEntryWrite(entry);
	entryWritten(entry);
	await settled;
	expect(receipt.recorded).toHaveBeenCalledTimes(1);
	expect(other.recorded).toHaveBeenCalledTimes(1);
});
