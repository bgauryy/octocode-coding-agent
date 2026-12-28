import type { ApplicationFrame, ApplicationMessage, ToolDisplay } from "@octocodeai/octocode-contracts";
import { beforeAll, describe, expect, it } from "vitest";
import type { MessageRenderer } from "../src/core/features/index.ts";
import { renderFrameMessages, renderHistoryMessages } from "../src/modes/rust-tui/message-render.ts";
import { registerExternalMessageRenderer } from "../src/octocode/api/bridge/renderer.ts";
import { fenceUntrusted } from "../src/octocode/shared/fence.ts";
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

const upper: MessageRenderer = (message) => ({ title: String(message.content).toUpperCase(), blocks: [] });
const card = (title: string): ToolDisplay[] => [{ title, blocks: [] }];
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

	it("attaches the registered renderer's cards to a custom message in every frame that carries messages", () => {
		expect(messageOf(renderFrameMessages(frame(custom("known", "hi")), find)).cards).toEqual(card("HI"));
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
		expect(snapshot.snapshot.messages.map((m) => m.cards)).toEqual([card("A"), undefined]);
		const page = renderHistoryMessages({ messages: [custom("known", "c")], tools: [], hasMore: false }, find);
		expect(page.messages[0]?.cards).toEqual(card("C"));
	});

	it("leaves a message alone when no renderer exists, it is hidden, or the renderer fails or draws nothing", () => {
		const plain = custom("other", "x");
		// Nothing is drawn for it; the client is told only what to call it.
		expect(renderFrameMessages(frame(plain), find)).toEqual(frame({ ...plain, label: "other" }));
		const hidden = custom("known", "x", { display: false });
		expect(messageOf(renderFrameMessages(frame(hidden), find)).cards).toBeUndefined();
		const boom = () => {
			throw new Error("boom");
		};
		const errors: Array<{ type: string; message: string }> = [];
		expect(
			messageOf(
				renderFrameMessages(
					frame(custom("known", "x")),
					() => boom as never,
					(type, err) => errors.push({ type, message: (err as Error).message }),
				),
			).cards,
		).toBeUndefined();
		expect(errors).toEqual([{ type: "known", message: "boom" }]);
		const empty = () => [];
		expect(messageOf(renderFrameMessages(frame(custom("known", "x")), () => empty as never)).cards).toBeUndefined();
	});

	it("tells the client how a host notice ended from the producer's own data, never from its words", () => {
		const header = "[src job:j1 \u2713proven via in-process] t1\n";
		const job = (details: object, text = "Background job finished") =>
			messageOf(renderFrameMessages(frame(custom("octocode-bash-job", `${header}${text}`, { details })), find));
		expect(job({ ok: false, how: "failed with exit code 2" }).tone).toBe("error");
		expect(job({ ok: false, interrupted: true }).tone).toBe("warning");
		expect(job({ ok: true })).not.toHaveProperty("tone");
		// Words alone say nothing: no structured data, no tone.
		expect(job({}, "Background job failed badly")).not.toHaveProperty("tone");
		const child = (details: object) =>
			messageOf(
				renderFrameMessages(frame(custom("octocode-agent-result", "[src child:a] t1\nreport", { details })), find),
			);
		expect(child({ status: "failed" }).tone).toBe("error");
		expect(child({ status: "stopped" }).tone).toBe("warning");
		expect(child({ status: "done", outcome: "blocked" }).tone).toBe("warning");
		expect(child({ status: "done" })).not.toHaveProperty("tone");
	});

	it("collapses host notices to one row and context rows to a preview", () => {
		const notice = messageOf(
			renderFrameMessages(frame(custom("octocode-monitor-notice", "[src system:monitor] t2\nci is ongoing")), find),
		);
		expect(notice.collapse).toBe("notice");
		const routing = messageOf(renderFrameMessages(frame(custom("octocode-routing", "now on tier 2")), find));
		expect(routing.collapse).toBe("context");
		const restored = messageOf(
			renderFrameMessages(frame(custom("octocode-restored-files", "[After compaction] f")), find),
		);
		expect(restored.collapse).toBe("notice");
	});

	it("takes one card or a list, and bounds the list", () => {
		const many = () => Array.from({ length: 80 }, (_, index) => ({ title: `c${index}`, blocks: [] }));
		expect(messageOf(renderFrameMessages(frame(custom("known", "a")), () => many)).cards).toHaveLength(50);
		const one = () => ({ title: "one", blocks: [] });
		expect(messageOf(renderFrameMessages(frame(custom("known", "a")), () => one)).cards).toEqual(card("one"));
	});

	it("hands the client the origin and the body of a message the event loop wrapped, not the header", () => {
		const header = "[src system:monitor \u2713proven via in-process] t2\n";
		const out = messageOf(
			renderFrameMessages(
				frame({
					...custom("octocode-monitor-notice", `${header}ci-watch is ongoing`),
					content: [{ type: "text", id: "b", text: `${header}ci-watch is ongoing` }],
				}),
				find,
			),
		);
		expect(out.origin).toEqual({ kind: "system", id: "monitor" });
		expect(out.text).toBe("ci-watch is ongoing");
		expect(out.content).toEqual([{ type: "text", id: "b", text: "ci-watch is ongoing" }]);

		const user = messageOf(
			renderFrameMessages(
				frame({
					id: "u",
					role: "user",
					text: "[src terminal:terminal \u2713proven via terminal] t4\nhi",
					complete: true,
				}),
				find,
			),
		);
		expect(user.origin).toEqual({ kind: "terminal", id: "terminal" });
		expect(user.text).toBe("hi");

		expect(out.label).toBe("monitor notice");
		expect(out.collapse).toBe("notice");
		const routing = messageOf(renderFrameMessages(frame(custom("octocode-routing", "now on tier 2")), find));
		expect(routing).toMatchObject({ label: "routing", collapse: "context" });
		const restored = messageOf(
			renderFrameMessages(frame(custom("octocode-restored-files", "[After compaction] files")), find),
		);
		expect(restored).toMatchObject({ label: "after compaction", collapse: "notice", text: "files" });
		const other = messageOf(renderFrameMessages(frame(custom("octocode-card", "hello")), find));
		expect(other.label).toBe("card");
		expect(other.collapse).toBeUndefined();

		const plain = messageOf(renderFrameMessages(frame(custom("x", "no header")), find));
		expect(plain).not.toHaveProperty("origin");
		expect(plain.text).toBe("no header");
	});

	it("describes an external message as external, with the sender's claim and its text", () => {
		let renderer: MessageRenderer | undefined;
		registerExternalMessageRenderer({
			renderers: { message: (_type: string, r: MessageRenderer) => (renderer = r) },
		} as never);
		const message = custom(EXTERNAL_MESSAGE_TYPE, fenceUntrusted("from the API", "hello \u001b]0;pwn\u0007there"), {
			details: { from: "cli", at: 0 },
		});
		const [external] = messageOf(renderFrameMessages(frame(message), () => renderer)).cards ?? [];
		expect(external).toMatchObject({ title: "✉ external", summary: "says it is cli" });
		expect(external?.meta?.[0]).toBe("another process, not you");
		const body = JSON.stringify(external?.blocks);
		expect(body).toContain("hello");
		expect(body).toContain("there");
		expect(body).not.toContain("\\u001b");
	});

	it("preserves exact frame reference identity when no message changes so zero-copy JSON caching survives", () => {
		const assistant: ApplicationMessage = {
			id: "m1",
			role: "assistant",
			text: "hello",
			complete: true,
		};
		const completed = frame(assistant);
		expect(renderFrameMessages(completed, find)).toBe(completed);
		const snap: ApplicationFrame = {
			protocolVersion: 1,
			cursor: { sessionId: "s", epoch: "e", sequence: 2 },
			at: 0,
			type: "snapshot",
			snapshot: { messages: [assistant] } as never,
		};
		expect(renderFrameMessages(snap, find)).toBe(snap);
	});
});
