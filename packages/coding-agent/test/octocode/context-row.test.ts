/** Injected context shows as one dim row, collapsed to its first line after the source header; the client draws it from `label` and `collapse`. */
import { describe, expect, it } from "vitest";
import { harnessSource, sourcedText } from "../../src/octocode/events/source.ts";
import { CONTEXT_ROW_LABELS, contextKindOf, withoutCompactionMarker } from "../../src/octocode/ui/context-row.ts";

describe("context rows", () => {
	const content = sourcedText("Routing changed: small now runs p/flash.\nSecond line.", harnessSource("routing"));

	it("names every injected type and draws each as a context row", () => {
		for (const [type, label] of Object.entries(CONTEXT_ROW_LABELS))
			expect(contextKindOf(type, content)).toEqual({ label, collapse: "context" });
	});

	it("draws host-written notices and restored context as one-row notices", () => {
		expect(contextKindOf("octocode-monitor-notice", "[src system:monitor] t1\nci")).toMatchObject({
			collapse: "notice",
		});
		expect(contextKindOf("x", "[After compaction] files")).toEqual({ label: "after compaction", collapse: "notice" });
		expect(withoutCompactionMarker("[After compaction] files")).toBe("files");
		expect(contextKindOf("octocode-card", "hello")).toBeUndefined();
	});
});
