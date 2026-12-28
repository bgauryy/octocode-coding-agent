import { describe, expect, it, vi } from "vitest";
import type { CompactOptions } from "../../src/core/features/types/context.ts";
import {
	COMPACT_RESUME_TEXT,
	COMPACT_RESUME_TYPE,
	CompactRequests,
} from "../../src/octocode/native/tools/compact/tool.ts";
import { CompactionPacing } from "../../src/octocode/compaction/pacing-state.ts";

/** One requested compaction that settles, with `compact` ending as `outcome`; returns what the session was sent. */
function settle(hasUI: boolean, outcome: "complete" | "fail") {
	const requests = new CompactRequests(new CompactionPacing());
	requests.request("keep the marker");
	const sendMessage = vi.fn();
	const compact = vi.fn((options: { onComplete: () => void; onError: (error: Error) => void }) =>
		outcome === "complete" ? options.onComplete() : options.onError(new Error("Nothing to compact")),
	);
	requests.settle({ session: { sendMessage } }, { compact, hasUI }, false);
	return { requests, sendMessage, compact };
}

describe("a requested compaction that settles", () => {
	it("leaves the next manual compaction manual after an item compaction fails silently", () => {
		const requests = new CompactRequests(new CompactionPacing());
		const sendMessage = vi.fn();
		const compact = vi.fn((options?: CompactOptions) => options?.onError?.(new Error("Nothing to compact")));
		const api = { session: { sendMessage } };
		requests.request("finished item", false, true);
		requests.settle(api, { compact, hasUI: true }, false);
		expect(requests.inFlight).toBe(false);
		requests.settle(api, { compact, hasUI: true }, false);
		expect(requests.inFlight).toBe(false);
		expect(compact).toHaveBeenCalledOnce();
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it("ignores a late failure from a previous item after a session reset", () => {
		const requests = new CompactRequests(new CompactionPacing());
		const errors: ((error: Error) => void)[] = [];
		const compact = (options?: CompactOptions) => {
			if (options?.onError) errors.push(options.onError);
		};
		const api = { session: { sendMessage: vi.fn() } };
		for (const item of ["old", "new"]) {
			requests.reset();
			requests.request(item, false, true);
			requests.settle(api, { compact, hasUI: true }, false);
		}
		errors[0](new Error("old"));
		expect(requests.inFlight).toBe(true);
		errors[1](new Error("new"));
		expect(requests.inFlight).toBe(false);
	});

	it("passes the focus and resumes the task from the summary with a turn", () => {
		const { compact, sendMessage, requests } = settle(false, "complete");
		expect(compact).toHaveBeenCalledWith(expect.objectContaining({ customInstructions: "keep the marker" }));
		expect(sendMessage).toHaveBeenCalledWith(
			{ customType: COMPACT_RESUME_TYPE, content: COMPACT_RESUME_TEXT, display: false },
			{ triggerTurn: true },
		);
		expect(requests.inFlight).toBe(false);
	});

	it("tells a headless run that the compaction did not run, and starts the turn it would not otherwise get", () => {
		const { sendMessage } = settle(false, "fail");
		expect(sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ content: expect.stringContaining("did not run: Nothing to compact") }),
			{ triggerTurn: true },
		);
	});

	it("tells an interactive session without starting a turn: the user already saw the failure", () => {
		const { sendMessage } = settle(true, "fail");
		expect(sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ content: expect.stringContaining("did not run") }),
			{ triggerTurn: false },
		);
	});
});
