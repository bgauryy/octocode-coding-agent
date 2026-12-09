import { describe, expect, it } from "vitest";
import type { WakeLine } from "../../src/core/wake-entry.ts";
import { collapsedWakeRow, sanitizeWakeText, summarizeWakeLabels } from "../../src/octocode/ui/wake-row.ts";

const wake = (label: string, from?: string): WakeLine => ({
	kind: "peer.notice",
	label,
	...(from ? { from } : {}),
});

describe("wake row grouping and UUID sanitization", () => {
	it("preserves single and distinct non-repeating wakes unchanged", () => {
		const single = [wake("message #562 from humble-guppy · check status")];
		expect(summarizeWakeLabels(single)).toEqual(["message #562 from humble-guppy · check status"]);
		expect(collapsedWakeRow(single, 200)).toBe("\u26A1 woke · message #562 from humble-guppy · check status");

		const distinct = [wake("report jolly-reef done (B526)"), wake("job bash-5 exit 0")];
		expect(summarizeWakeLabels(distinct)).toEqual(["report jolly-reef done (B526)", "job bash-5 exit 0"]);
		expect(collapsedWakeRow(distinct, 200)).toBe("\u26A1 woke · report jolly-reef done (B526) · job bash-5 exit 0");
	});

	it("collapses consecutive same-sender message bursts into a range", () => {
		const lines = [
			wake("message #564 from humble-guppy · first"),
			wake("message #565 from humble-guppy · second"),
			wake("message #566 from humble-guppy · third"),
			wake("message #567 from humble-guppy · fourth"),
			wake("message #568 from humble-guppy · fifth"),
			wake("message #569 from rapid-tuna · solo"),
			wake("message #570 from humble-guppy · later"),
		];
		expect(summarizeWakeLabels(lines)).toEqual([
			"5 messages from humble-guppy (#564\u2013#568)",
			"message #569 from rapid-tuna · solo",
			"message #570 from humble-guppy · later",
		]);
		expect(collapsedWakeRow(lines, 200)).toBe(
			"\u26A1 woke · 5 messages from humble-guppy (#564\u2013#568) · message #569 from rapid-tuna · solo · message #570 from humble-guppy · later",
		);
	});

	it("deduplicates repeated report and idle nudges with ×count in first-seen order", () => {
		const lines = [
			wake("report dizzy-halibut blocked (B400)"),
			wake("B400 idle: you hold it, nothing works on it"),
			wake("report dizzy-halibut blocked (B400)"),
			wake("B400 idle: you hold it, nothing works on it"),
			wake("B400 idle: you hold it, nothing works on it"),
		];
		expect(summarizeWakeLabels(lines)).toEqual([
			"report dizzy-halibut blocked (B400) \u00D72",
			"B400 idle: you hold it, nothing works on it \u00D73",
		]);
		expect(collapsedWakeRow(lines, 200)).toBe(
			"\u26A1 woke · report dizzy-halibut blocked (B400) \u00D72 · B400 idle: you hold it, nothing works on it \u00D73",
		);
	});

	it("shortens embedded full and truncated UUIDs in wake labels and senders", () => {
		expect(sanitizeWakeText("B538 claimed by 01a24b10-29c3-70e8-8f7e-dc4685f4a720 (overlap)")).toBe(
			"B538 claimed by #01a24b10 (overlap)",
		);
		expect(sanitizeWakeText("B538 claimed by 01a24b10-29c3-70e8-8f7e... (overlap)")).toBe(
			"B538 claimed by #01a24b10 (overlap)",
		);
		expect(sanitizeWakeText("01A24B10-29C3-70E8-8F7E\u2026")).toBe("#01a24b10");

		const lines = [
			wake("B538 claimed by 01a24b10-29c3-70e8-8f7e... (overlap)", "01a24b10-29c3-70e8-8f7e-dc4685f4a720"),
			wake("B538 claimed by 01a24b10-29c3-70e8-8f7e-dc4685f4a720 (overlap)", "01a24b10-29c3-70e8-8f7e-dc4685f4a720"),
		];
		expect(summarizeWakeLabels(lines)).toEqual(["B538 claimed by #01a24b10 (overlap) \u00D72"]);
		expect(collapsedWakeRow(lines, 200)).toBe("\u26A1 woke · B538 claimed by #01a24b10 (overlap) \u00D72");
	});
});
