import { describe, expect, it } from "vitest";
import type { CapturedRequest, ChatMessage } from "../src/trace.ts";
import { position } from "./guards/script-position.ts";

describe("scripted turn routing", () => {
	it.each(["T12 continue", "[src terminal:terminal ✓proven via terminal] t4\nT12 continue"])(
		"routes a terminal prompt and ignores later system notices: %s",
		(content) => {
			const messages: ChatMessage[] = [
				{ role: "user", content: "T1 old" },
				{ role: "assistant", content: "old answer" },
				{ role: "user", content },
				{ role: "user", content: "[src system:routing ✓proven via in-process] t5\nT99 unrelated" },
				{ role: "assistant", content: "tool call" },
			];
			expect(position({ messages } as CapturedRequest)).toEqual({ turn: "T12", replies: 1 });
		},
	);
});
