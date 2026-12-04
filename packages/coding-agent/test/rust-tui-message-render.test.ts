import type { ApplicationFrame, ApplicationMessage } from "@octocodeai/octocode-contracts";
import { Text } from "@octocodeai/octocode-tui";
import { beforeAll, describe, expect, it } from "vitest";
import type { MessageRenderer } from "../src/core/features/index.ts";
import { renderFrameMessages, renderHistoryMessages } from "../src/modes/rust-tui/message-render.ts";
import { registerExternalMessageRenderer } from "../src/octocode/api/bridge/renderer.ts";
import { EXTERNAL_MESSAGE_TYPE } from "../src/octocode/shared/messages.ts";
import { initTheme } from "../src/theme/theme.ts";

const custom = (customType: string, text: string, extra: Partial<ApplicationMessage> = {}): ApplicationMessage => ({
	id: customType,
	role: "custom",
	customType,
	text,
	complete: true,
	...extra,
});

const upper: MessageRenderer = (message) => new Text(`<<${String(message.content).toUpperCase()}>>`, 0, 0);
const find = (type: string) => (type === "known" ? upper : undefined);
const frame = (message: ApplicationMessage): ApplicationFrame => ({
	protocolVersion: 1,
	cursor: { sessionId: "s", epoch: "e", sequence: 1 },
	at: 0,
	type: "event",
	event: { type: "message.completed", message },
});
const messageOf = (out: ApplicationFrame) => (out as { event: { message: ApplicationMessage } }).event.message;

describe("custom messages for the Rust client", () => {
	beforeAll(() => initTheme("dark"));

	it("attaches the registered renderer's rows to a custom message in every frame that carries messages", () => {
		expect(messageOf(renderFrameMessages(frame(custom("known", "hi")), find)).rendered).toEqual(["<<HI>>"]);
		const snapshot = renderFrameMessages(
			{
				protocolVersion: 1,
				cursor: { sessionId: "s", epoch: "e", sequence: 1 },
				at: 0,
				type: "snapshot",
				snapshot: { messages: [custom("known", "a"), custom("other", "b")] } as never,
			},
			find,
		) as { snapshot: { messages: ApplicationMessage[] } };
		expect(snapshot.snapshot.messages.map((m) => m.rendered)).toEqual([["<<A>>"], undefined]);
		const page = renderHistoryMessages({ messages: [custom("known", "c")], tools: [], hasMore: false }, find);
		expect(page.messages[0]?.rendered).toEqual(["<<C>>"]);
	});

	it("leaves a message alone when no renderer exists, it is hidden, or the renderer fails or draws nothing", () => {
		const plain = custom("other", "x");
		expect(renderFrameMessages(frame(plain), find)).toEqual(frame(plain));
		const hidden = custom("known", "x", { display: false });
		expect(messageOf(renderFrameMessages(frame(hidden), find)).rendered).toBeUndefined();
		const boom = () => {
			throw new Error("boom");
		};
		expect(messageOf(renderFrameMessages(frame(custom("known", "x")), () => boom as never)).rendered).toBeUndefined();
		const empty = () => new Text("", 0, 0);
		expect(messageOf(renderFrameMessages(frame(custom("known", "x")), () => empty as never)).rendered).toBeUndefined();
	});

	it("draws an external message as external, with the sender's claim and its text kept free of control sequences", () => {
		let renderer: MessageRenderer | undefined;
		registerExternalMessageRenderer({
			renderers: { message: (_type: string, r: MessageRenderer) => (renderer = r) },
		} as never);
		const message = custom(EXTERNAL_MESSAGE_TYPE, "[src external]\nhello \u001b]0;pwn\u0007there", {
			details: { from: "cli", at: 0 },
		});
		const rows = (messageOf(renderFrameMessages(frame(message), () => renderer)).rendered ?? []).join("\n");
		expect(rows).toContain("external");
		expect(rows).toContain("says it is cli");
		expect(rows).toContain("another process, not you");
		expect(rows).not.toContain("\u001b]0;pwn");
	});
});
