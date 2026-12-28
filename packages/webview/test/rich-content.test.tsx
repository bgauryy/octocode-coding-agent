/** @vitest-environment jsdom */
import { Blob as NodeBlob } from "node:buffer";
import type { ReactNode } from "react";
import type {
	ApplicationAsset,
	ApplicationContentBlock,
	ApplicationMessage,
	ApplicationSnapshot,
	ApplicationTool,
} from "@octocodeai/octocode-contracts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBacklogStore } from "../src/app/extension.ts";
import { ApplicationProjection, type FeedEvent } from "@octocodeai/octocode-projections";
import { ExploreGroup } from "../src/app/live/ActivityView.tsx";
import {
	clearAssetExpansionCacheForTests,
	MAX_CACHED_ASSETS,
	MAX_CACHED_BYTES,
} from "../src/app/live/asset-expansion.tsx";
import { ContentBlocks, ExpandedText, ToolContent } from "../src/app/live/ContentBlocks.tsx";
import { HistoryPanel } from "../src/app/live/HistoryPanel.tsx";
import { groupFeed, terminalEntries } from "../src/app/live/model.ts";
import { ResultCard } from "../src/app/live/ResultCard.tsx";
import { turnFilesLabel } from "../src/app/live/SessionActivityContent.tsx";
import { SessionComposer } from "../src/app/live/SessionComposer.tsx";
import { LiveProvider } from "../src/app/live/session.tsx";
import { FakeSocket } from "./helpers.ts";

const asset: ApplicationAsset = { id: "image-a", mimeType: "image/png", size: 1, name: "diagram.png" };
const snapshot: ApplicationSnapshot = {
	sessionId: "s",
	messages: [],
	tools: [],
	streaming: false,
	steering: [],
	followUp: [],
	receipts: [],
	capabilities: ["prompt"],
};
const message = (content: ApplicationContentBlock[], extra: Partial<ApplicationMessage> = {}): ApplicationMessage => ({
	id: "m",
	role: "assistant",
	text: "",
	complete: true,
	content,
	...extra,
});
const requests: Array<{ url: string; init: RequestInit }> = [];
const revoke = vi.fn();
let replies: Array<unknown> = [];
let urlSequence = 0;
const NativeURL = URL;

beforeEach(() => {
	clearAssetExpansionCacheForTests();
	requests.length = 0;
	replies = [];
	urlSequence = 0;
	revoke.mockClear();
	FakeSocket.instances = [];
	vi.stubGlobal("WebSocket", FakeSocket);
	vi.stubGlobal("Blob", NodeBlob);
	vi.stubGlobal(
		"URL",
		class extends NativeURL {
			static createObjectURL() {
				return `blob:attachment-${++urlSequence}`;
			}
			static revokeObjectURL(value: string) {
				revoke(value);
			}
		},
	);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL, init: RequestInit = {}) => {
			requests.push({ url: String(url), init });
			const reply = replies.shift() ?? { asset, encoding: "base64", data: "eA==" };
			const body = typeof reply === "function" ? await reply(init) : reply;
			if (body instanceof Error) throw body;
			return new Response(JSON.stringify(body), { status: 200 });
		}),
	);
});
afterEach(() => vi.unstubAllGlobals());

function Wrapper({ children }: { children: ReactNode }) {
	return (
		<LiveProvider
			access="secret-token"
			backlog={createBacklogStore({ repo: "r", generatedAt: 0, states: ["todo"], idleMs: 1, items: [] })}
		>
			{children}
		</LiveProvider>
	);
}
function project(messages: ApplicationMessage[], tools: ApplicationTool[] = []): FeedEvent[] {
	return new ApplicationProjection().update({ ...snapshot, messages, tools }, 10);
}
function announce(value: ApplicationSnapshot = snapshot) {
	act(() =>
		FakeSocket.instances[0].receive("application", {
			protocolVersion: 1,
			cursor: { sessionId: value.sessionId, epoch: `epoch-${value.sessionId}`, sequence: 0 },
			at: 10,
			type: "snapshot",
			snapshot: value,
		}),
	);
}

it("renders an image-only user message from authenticated bytes and releases its object URL", async () => {
	const [event] = project([message([{ id: "i", type: "image", asset }], { role: "user" })]);
	const view = render(<ResultCard event={event} />, { wrapper: Wrapper });
	expect(screen.getByRole("heading", { name: "You" })).toBeInTheDocument();
	const image = await screen.findByRole("img", { name: "diagram.png" });
	expect(image).toHaveAttribute("src", "blob:attachment-1");
	expect(requests[0]).toMatchObject({
		url: "/api/application/assets/image-a?sessionId=s",
		init: { headers: { Authorization: "Bearer secret-token" } },
	});
	expect(screen.getByRole("link", { name: "Download diagram.png" })).toHaveAttribute("download", "diagram.png");
	view.unmount();
	expect(revoke).toHaveBeenCalledWith("blob:attachment-1");
});

it("keeps text, tool output, and following text in block order with one visible tool", () => {
	const tool: ApplicationTool = {
		toolCallId: "t",
		toolName: "inspect",
		text: "output",
		status: "completed",
		arguments: { path: "actual.ts", reason: "Inspect the\nactual file" },
		structuredContent: { records: [7] },
		content: [{ id: "out", type: "text", text: "Tool result" }],
		// The host decides how the call reads, its reason line included.
		display: { title: "inspect", reason: "Inspect the actual file", blocks: [{ type: "text", text: "Tool result" }] },
	};
	const events = project(
		[
			message([
				{ id: "a", type: "text", text: "Before tool" },
				{ id: "call", type: "toolCall", toolCallId: "t", name: "inspect", arguments: { path: "old.ts" } },
				{ id: "b", type: "text", text: "After tool" },
			]),
		],
		[tool],
	);
	expect(groupFeed(events)).toHaveLength(1);
	expect(groupFeed(events, true)).toHaveLength(2);
	expect(terminalEntries(events)).toHaveLength(1);
	const { container } = render(<ResultCard event={events[0]} />, { wrapper: Wrapper });
	for (;;) {
		const closed = [...container.querySelectorAll("details")].filter((element) => !element.open);
		if (closed.length === 0) break;
		for (const element of closed) {
			element.open = true;
			fireEvent(element, new Event("toggle"));
		}
	}
	const text = container.textContent;
	expect(text.indexOf("Before tool")).toBeLessThan(text.indexOf("Tool result"));
	expect(text.indexOf("Tool result")).toBeLessThan(text.indexOf("After tool"));
	expect(text).toContain("actual.ts");
	expect(text).not.toContain("old.ts");
	expect(within(screen.getByRole("region", { name: "Tool inspect" })).getByText(/"records"/)).toHaveTextContent("7");
	// The call's reason, on one line under the tool's name.
	expect(container.querySelector(".content-tool > .tool-reason")?.textContent).toBe("↳ Inspect the actual file");
});

it("shows the reason line the host's display states, and none without one", () => {
	const name = "mcp__octocode__localFetch";
	const rendered = (structuredContent: unknown, reason?: string) => {
		const tool: ApplicationTool = {
			toolCallId: "m",
			toolName: name,
			text: "output",
			status: "completed",
			arguments: { queries: [{ path: "a.ts" }], reason: "Copied from a native tool" },
			structuredContent,
			content: [{ id: "out", type: "text", text: "Tool result" }],
			display: {
				title: "octocode/localFetch",
				...(reason ? { reason } : {}),
				blocks: [{ type: "text", text: "Tool result" }],
			},
		};
		const events = project(
			[message([{ id: "call", type: "toolCall", toolCallId: "m", name, arguments: tool.arguments }])],
			[tool],
		);
		const { container, unmount } = render(<ResultCard event={events[0]} />, { wrapper: Wrapper });
		const text = container.querySelector(".content-tool > .tool-reason")?.textContent;
		unmount();
		return text;
	};
	expect(rendered({ results: [{ data: {} }] })).toBeUndefined();
	expect(rendered({ results: [{ data: { mainGoal: "Trace the parser" } }] }, "Trace the parser")).toBe(
		"↳ Trace the parser",
	);
});

it("lists each query row's returned goal and reasoning below the tool output, never from the arguments", () => {
	const name = "mcp__other__search";
	const rendered = (structuredContent: unknown, stated?: string) => {
		const tool: ApplicationTool = {
			toolCallId: "p",
			toolName: name,
			text: "output",
			status: "completed",
			arguments: { queries: [{ mainGoal: "From the input" }] },
			structuredContent,
			content: [{ id: "out", type: "text", text: "Tool result" }],
			display: {
				title: "other/search",
				...(stated ? { reason: stated } : {}),
				blocks: [{ type: "text", text: "Tool result" }],
			},
		};
		const events = project(
			[message([{ id: "call", type: "toolCall", toolCallId: "p", name, arguments: tool.arguments }])],
			[tool],
		);
		const { container, unmount } = render(<ResultCard event={events[0]} />, { wrapper: Wrapper });
		const lines = [...container.querySelectorAll(".content-tool > .tool-purposes > p")].map((line) => line.textContent);
		const order = container.textContent;
		const reason = container.querySelector(".content-tool > .tool-reason")?.textContent;
		unmount();
		return { lines, order, reason };
	};
	const shared = rendered(
		{
			results: [
				{ index: 0, mainGoal: "Map the parser", reasoning: "Entry point" },
				{ index: 1, mainGoal: "Map the parser", reasoning: "Its callers" },
			],
		},
		"Map the parser",
	);
	// The shared goal is the one-line reason under the name, so the block lists the reasoning rows.
	expect(shared.lines).toEqual(["· #0 Entry point", "· #1 Its callers"]);
	expect(shared.order.indexOf("Tool result")).toBeLessThan(shared.order.indexOf("Entry point"));
	expect(
		rendered(
			{
				results: [
					{ index: 0, mainGoal: "Find the loader" },
					{ index: 1, mainGoal: "Find the writer" },
				],
			},
			"Find the loader",
		).lines,
	).toEqual(["#1 Find the writer"]);
	const none = rendered({ results: [{ data: {} }] });
	expect(none.lines).toEqual([]);
	expect(none.reason).toBeUndefined();
});

it("renders reasoning, citations, resource references and unsupported content without external media requests", () => {
	const [event] = project([
		message([
			{ id: "r", type: "thinking", text: "Reasoning summary" },
			{
				id: "t",
				type: "text",
				text: "Answer",
				annotations: [
					{ type: "url_citation", title: "Source", url: "https://example.com/source" },
					{ type: "url_citation", title: "Unsafe", url: "javascript:alert(1)" },
				],
			},
			{ id: "m", type: "media", mimeType: "video/mp4", uri: "https://example.com/video", name: "Video" },
			{ id: "d", type: "resource", uri: "file:///private/secret", name: "Reference", text: "Resource text" },
			{ id: "u", type: "unsupported", providerType: "future_output", text: "Future output preserved" },
		]),
	]);
	render(<ResultCard event={event} />, { wrapper: Wrapper });
	expect(screen.getByText("Reasoning summary")).toBeInTheDocument();
	expect(screen.getByRole("link", { name: "Source" })).toHaveAttribute("href", "https://example.com/source");
	expect(screen.queryByRole("link", { name: "Unsafe" })).toBeNull();
	expect(screen.getByRole("link", { name: "Video" })).toHaveAttribute("href", "https://example.com/video");
	expect(screen.queryByRole("link", { name: "Reference" })).toBeNull();
	expect(screen.getByText("Future output preserved")).toBeInTheDocument();
	expect(requests).toEqual([]);
});

it("shows failed empty assistant messages with their provider error", () => {
	const [event] = project([
		message([], {
			status: "failed",
			stopReason: "error",
			errorMessage: "Provider rejected request",
			model: "model-a",
			provider: "vendor-a",
		}),
	]);
	render(<ResultCard event={event} />, { wrapper: Wrapper });
	expect(screen.getByRole("alert")).toHaveTextContent("Provider rejected request");
	expect(screen.getByText("Needs attention")).toBeInTheDocument();
	expect(screen.getByText("vendor-a / model-a")).toBeInTheDocument();
});

it("loads the complete text asset when a preview was shortened", async () => {
	const full = { id: "text-a", mimeType: "text/plain", size: 20 };
	replies = [{ asset: full, encoding: "utf8", data: "Complete original content" }];
	const [event] = project([message([{ id: "t", type: "text", text: "Short preview", full }])]);
	render(<ResultCard event={event} />, { wrapper: Wrapper });
	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	await screen.findByText("Complete original content");
	expect(screen.queryByText("Short preview")).toBeNull();
});

it("uploads an image and submits its session asset id without requiring text", async () => {
	replies = [
		{ asset },
		(init: RequestInit) => ({ receipt: { id: JSON.parse(String(init.body)).id, status: "accepted" } }),
	];
	render(<SessionComposer />, { wrapper: Wrapper });
	announce();
	const input = await screen.findByLabelText("Attach images");
	await userEvent.upload(input, new File(["x"], "diagram.png", { type: "image/png" }));
	await screen.findByRole("button", { name: "Remove diagram.png" });
	await userEvent.click(screen.getByRole("button", { name: "Send" }));
	await waitFor(() => expect(requests).toHaveLength(2));
	expect(JSON.parse(String(requests[0].init.body))).toEqual({
		sessionId: "s",
		mimeType: "image/png",
		name: "diagram.png",
		data: "eA==",
	});
	expect(JSON.parse(String(requests[1].init.body))).toMatchObject({
		sessionId: "s",
		action: "prompt",
		text: "",
		attachments: ["image-a"],
	});
	await waitFor(() => expect(screen.queryByRole("button", { name: "Remove diagram.png" })).toBeNull());
});

it("loads older messages separately without replacing the live session", async () => {
	replies = [
		{
			messages: [message([{ id: "old-t", type: "text", text: "Older answer" }], { id: "old" })],
			tools: [],
			hasMore: false,
		},
	];
	render(<HistoryPanel />, { wrapper: Wrapper });
	announce({
		...snapshot,
		messages: [message([{ id: "now-t", type: "text", text: "Current answer" }], { id: "current" })],
	});
	await userEvent.click(await screen.findByRole("button", { name: "Load earlier messages" }));
	await screen.findByText("Older answer");
	expect(requests[0].url).toBe("/api/application/history?sessionId=s&limit=50&before=current");
	expect(screen.getByText("Beginning of conversation")).toBeInTheDocument();
});

it("preserves text edited while an image upload is in flight", async () => {
	let finish: (value: unknown) => void = () => {};
	replies = [
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	];
	render(<SessionComposer />, { wrapper: Wrapper });
	announce();
	await userEvent.upload(
		await screen.findByLabelText("Attach images"),
		new File(["x"], "diagram.png", { type: "image/png" }),
	);
	await waitFor(() => expect(requests).toHaveLength(1));
	await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "Keep this latest draft");
	await act(async () => finish({ asset }));
	await screen.findByRole("button", { name: "Remove diagram.png" });
	expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Keep this latest draft");
});

it("does not attach an upload from a previous session to the new composer", async () => {
	let finish: (value: unknown) => void = () => {};
	replies = [
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	];
	render(<SessionComposer />, { wrapper: Wrapper });
	announce();
	await userEvent.upload(
		await screen.findByLabelText("Attach images"),
		new File(["x"], "diagram.png", { type: "image/png" }),
	);
	await waitFor(() => expect(requests).toHaveLength(1));
	announce({ ...snapshot, sessionId: "next" });
	await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "New session draft");
	await act(async () => {
		finish({ asset });
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(screen.queryByRole("button", { name: "Remove diagram.png" })).toBeNull();
	expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("New session draft");
	expect(requests).toHaveLength(1);
});

it("refreshes revised assets and releases the superseded object URL", async () => {
	const first = { ...asset, revision: "one" };
	const second = { ...asset, revision: "two" };
	replies = [
		{ asset: first, encoding: "base64", data: "eA==" },
		{ asset: second, encoding: "base64", data: "eQ==" },
	];
	const event = (value: ApplicationAsset) => project([message([{ id: "i", type: "image", asset: value }])])[0];
	const view = render(<ResultCard event={event(first)} />, { wrapper: Wrapper });
	expect(await screen.findByRole("img", { name: "diagram.png" })).toHaveAttribute("src", "blob:attachment-1");
	view.rerender(<ResultCard event={event(second)} />);
	await waitFor(() =>
		expect(screen.getByRole("img", { name: "diagram.png" })).toHaveAttribute("src", "blob:attachment-2"),
	);
	expect(revoke).toHaveBeenCalledWith("blob:attachment-1");
	expect(requests).toHaveLength(2);
});

it("shows an asset read failure instead of an empty image message", async () => {
	replies = [new Error("Attachment is no longer available")];
	const [event] = project([message([{ id: "i", type: "image", asset }])]);
	render(<ResultCard event={event} />, { wrapper: Wrapper });
	expect(await screen.findByRole("alert")).toHaveTextContent("Attachment is no longer available");
	expect(screen.queryByRole("img")).toBeNull();
});

it("clears loaded historical pages when the session changes branches", async () => {
	replies = [
		{
			messages: [message([{ id: "old-t", type: "text", text: "Old branch history" }], { id: "old" })],
			tools: [],
			hasMore: false,
		},
	];
	render(<HistoryPanel />, { wrapper: Wrapper });
	announce();
	await userEvent.click(await screen.findByRole("button", { name: "Load earlier messages" }));
	await screen.findByText("Old branch history");
	act(() =>
		FakeSocket.instances[0].receive("application", {
			protocolVersion: 1,
			cursor: { sessionId: "s", epoch: "epoch-s", sequence: 1 },
			at: 11,
			type: "event",
			event: { type: "session.reset", messages: [], tools: [] },
		}),
	);
	expect(screen.queryByText("Old branch history")).toBeNull();
	expect(screen.getByRole("button", { name: "Load earlier messages" })).toBeInTheDocument();
});

it("shows an unavailable-content notice while the following message remains readable", () => {
	const events = new ApplicationProjection().update(
		{
			...snapshot,
			errors: [
				{ type: "application.error", id: "e", code: "content-unavailable", message: "Attachment limit reached" },
			],
			messages: [message([{ id: "text", type: "text", text: "The next answer is intact" }])],
		},
		1,
	);
	render(
		<>
			{events.map((event) => (
				<ResultCard key={event.id} event={event} />
			))}
		</>,
		{ wrapper: Wrapper },
	);
	expect(screen.getByRole("alert")).toHaveTextContent("Attachment limit reached");
	expect(screen.getByText("The next answer is intact")).toBeInTheDocument();
});

it("shows streaming thinking open, then folds it as 'Thought for Ns' until the reader opens it", async () => {
	const content: ApplicationContentBlock[] = [{ id: "r", type: "thinking", text: "weighing options" }];
	const view = render(<ContentBlocks content={content} loadAsset={vi.fn()} streaming thoughtMs={4200} />, {
		wrapper: Wrapper,
	});
	const details = () => view.container.querySelector("details.reasoning-block") as HTMLDetailsElement;
	expect(screen.getByText("Thinking…")).toBeInTheDocument();
	expect(details().open).toBe(true);
	expect(view.container.querySelector(".reasoning-preview")).not.toBeNull();
	view.rerender(<ContentBlocks content={content} loadAsset={vi.fn()} thoughtMs={4200} />);
	expect(screen.getByText("Thought for 4s")).toBeInTheDocument();
	expect(details().open).toBe(false);
	await userEvent.click(screen.getByText("Thought for 4s"));
	expect(details().open).toBe(true);
});

const readTool = (extra: Partial<ApplicationTool> = {}, kind = "read"): ApplicationTool =>
	({
		toolCallId: "t1",
		order: 1,
		toolName: "reader",
		text: "ok",
		status: "completed",
		display: {
			title: "Read",
			kind,
			outcome: { text: "Read 3 files" },
			blocks: [{ type: "text", text: "VERBOSE-PLUMBING" }],
		},
		...extra,
	}) as ApplicationTool;

it("folds a completed read's verbose output but keeps its outcome, and keeps diffs and failures expanded", () => {
	const view = render(<ToolContent tool={readTool()} name="reader" toolCallId="t1" loadAsset={vi.fn()} />, {
		wrapper: Wrapper,
	});
	expect(screen.getByText("⎿ Read 3 files")).toBeInTheDocument();
	expect(screen.getByText("VERBOSE-PLUMBING").closest("details")).not.toBeNull();
	view.unmount();
	const failed = render(
		<ToolContent tool={readTool({ status: "failed" })} name="reader" toolCallId="t1" loadAsset={vi.fn()} />,
		{ wrapper: Wrapper },
	);
	expect(screen.getByText("VERBOSE-PLUMBING").closest("details")).toBeNull();
	failed.unmount();
	render(<ToolContent tool={readTool({}, "edit")} name="reader" toolCallId="t1" loadAsset={vi.fn()} />, {
		wrapper: Wrapper,
	});
	expect(screen.getByText("VERBOSE-PLUMBING").closest("details")).toBeNull();
});

it("preserves a user's manual toggle on ExploreGroup across live updates", async () => {
	const group = (tools: ApplicationTool[]) => {
		const entry = groupFeed(project([], tools))[0];
		if (entry?.kind !== "tools") throw new Error("expected tools group");
		return entry;
	};
	const first = group([
		readTool({ toolCallId: "t1", order: 1, status: "running" }),
		readTool({ toolCallId: "t2", order: 2, status: "completed" }),
	]);
	const view = render(<ExploreGroup entry={first} live />, { wrapper: Wrapper });
	const details = () => view.container.querySelector("details.explore-group");
	expect(details()?.hasAttribute("open")).toBe(true);

	await userEvent.click(screen.getByText("Explored 2 calls"));
	expect(details()?.hasAttribute("open")).toBe(false);

	const next = group([
		readTool({ toolCallId: "t1", order: 1, status: "running" }),
		readTool({ toolCallId: "t2", order: 2, status: "completed" }),
		readTool({ toolCallId: "t3", order: 3, status: "completed" }),
	]);
	view.rerender(<ExploreGroup entry={next} live />);
	expect(screen.getByText("Explored 3 calls")).toBeInTheDocument();
	expect(details()?.hasAttribute("open")).toBe(false);
});

it("omits aggregate thoughtMs on multi-thinking assistant messages", () => {
	const content: ApplicationContentBlock[] = [
		{ id: "r1", type: "thinking", text: "first step" },
		{ id: "r2", type: "thinking", text: "second step" },
	];
	render(<ContentBlocks content={content} loadAsset={vi.fn()} thoughtMs={4200} />, { wrapper: Wrapper });
	expect(screen.getAllByText("Thought")).toHaveLength(2);
	expect(screen.queryByText(/Thought for/)).toBeNull();
});

it("caches expanded assets in a bounded LRU and evicts oldest entries by count and byte budget", async () => {
	const loadAsset = vi.fn(
		async (id: string) => new NodeBlob([`body-${id}`], { type: "text/plain" }) as unknown as Blob,
	);
	const makeAsset = (id: string, size = 16): ApplicationAsset => ({ id, mimeType: "text/plain", size });

	const first = render(<ExpandedText text="preview" full={makeAsset("a-0")} loadAsset={loadAsset} plain />);
	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	await screen.findByText("body-a-0");
	first.unmount();

	// Cache hit: remounting and expanding the same asset does not hit loadAsset again.
	const hit = render(<ExpandedText text="preview" full={makeAsset("a-0")} loadAsset={loadAsset} plain />);
	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	await screen.findByText("body-a-0");
	expect(loadAsset).toHaveBeenCalledTimes(1);
	hit.unmount();

	// Count eviction: loading MAX_CACHED_ASSETS distinct assets evicts "a-0".
	for (let i = 1; i <= MAX_CACHED_ASSETS; i++) {
		const view = render(<ExpandedText text="preview" full={makeAsset(`a-${i}`)} loadAsset={loadAsset} plain />);
		await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
		await screen.findByText(`body-a-${i}`);
		view.unmount();
	}
	expect(loadAsset).toHaveBeenCalledTimes(1 + MAX_CACHED_ASSETS);

	const evictedByCount = render(<ExpandedText text="preview" full={makeAsset("a-0")} loadAsset={loadAsset} plain />);
	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	await screen.findByText("body-a-0");
	expect(loadAsset).toHaveBeenCalledTimes(2 + MAX_CACHED_ASSETS);
	evictedByCount.unmount();

	// Byte-budget eviction: two assets over half MAX_CACHED_BYTES evict the earlier one.
	clearAssetExpansionCacheForTests();
	loadAsset.mockClear();
	const halfPlus = Math.floor(MAX_CACHED_BYTES / 2) + 1024;
	const big1 = render(<ExpandedText text="preview" full={makeAsset("big-1", halfPlus)} loadAsset={loadAsset} plain />);
	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	await screen.findByText("body-big-1");
	big1.unmount();

	const big2 = render(<ExpandedText text="preview" full={makeAsset("big-2", halfPlus)} loadAsset={loadAsset} plain />);
	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	await screen.findByText("body-big-2");
	big2.unmount();

	const big1Again = render(
		<ExpandedText text="preview" full={makeAsset("big-1", halfPlus)} loadAsset={loadAsset} plain />,
	);
	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	await screen.findByText("body-big-1");
	expect(loadAsset).toHaveBeenCalledTimes(3);
	big1Again.unmount();
});

it("aborts an in-flight asset expansion on unmount and on asset key change", async () => {
	const signals: Array<AbortSignal | undefined> = [];
	const loadAsset = vi.fn((_id: string, signal?: AbortSignal) => {
		signals.push(signal);
		return new Promise<Blob>(() => {});
	});
	const a1: ApplicationAsset = { id: "slow-1", mimeType: "text/plain", size: 10 };
	const a2: ApplicationAsset = { id: "slow-2", mimeType: "text/plain", size: 10 };

	const view = render(<ExpandedText text="preview" full={a1} loadAsset={loadAsset} plain />);
	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	expect(signals).toHaveLength(1);
	expect(signals[0]?.aborted).toBe(false);

	// Changing the asset key aborts the previous in-flight request.
	view.rerender(<ExpandedText text="preview" full={a2} loadAsset={loadAsset} plain />);
	expect(signals[0]?.aborted).toBe(true);

	await userEvent.click(screen.getByRole("button", { name: "Load full content" }));
	expect(signals).toHaveLength(2);
	expect(signals[1]?.aborted).toBe(false);

	// Unmounting aborts the active in-flight request.
	view.unmount();
	expect(signals[1]?.aborted).toBe(true);
});

it("enforces turnFilesLabel edge cases for empty paths, mismatched totals, and negative counts", () => {
	expect(
		turnFilesLabel({
			customType: "octocode-turn",
			files: { added: 0, modified: 1, deleted: 0, plus: 4, minus: 1, only: { path: "", plus: 4, minus: 1 } },
		}),
	).toBe("1 file (+4 -1)");
	expect(
		turnFilesLabel({
			customType: "octocode-turn",
			files: { added: 0, modified: 0, deleted: 0, only: { path: "src/ghost.ts", plus: 2, minus: 0 } },
		}),
	).toBeUndefined();
	expect(
		turnFilesLabel({
			customType: "octocode-turn",
			files: { added: 1, modified: 1, deleted: 0, plus: 7, minus: 2, only: { path: "src/one.ts", plus: 1, minus: 0 } },
		}),
	).toBe("2 files (+7 -2)");
	expect(
		turnFilesLabel({
			customType: "octocode-turn",
			files: { added: -3, modified: 0, deleted: -1, plus: -5, minus: -2 },
		}),
	).toBeUndefined();
	expect(
		turnFilesLabel({
			customType: "octocode-turn",
			files: { added: -2, modified: 1, deleted: 1.5, plus: -4, minus: Number.NaN },
		}),
	).toBe("1 file (+0 -0)");
});

it("never offers an empty disclosure and retires the preview on the next block", () => {
	const block = { type: "thinking", id: "r", text: "" } as const;
	const loadAsset = vi.fn();
	const show = (content: ApplicationContentBlock[]) => (
		<ContentBlocks content={content} streaming loadAsset={loadAsset} />
	);
	const view = render(show([block]), { wrapper: Wrapper });
	expect(view.container.querySelector("details")).toBeNull();
	view.rerender(show([{ ...block, text: "private", redacted: true }]));
	expect(view.container.querySelector("details")).toBeNull();
	expect(view.container.textContent).not.toContain("private");
	const summary = { ...block, text: "Checking" };
	view.rerender(show([summary]));
	const details = view.container.querySelector("details");
	expect(details?.open).toBe(true);
	const more = { ...summary, text: "Checking config" };
	view.rerender(show([more]));
	expect(view.container.querySelector("details")).toBe(details);
	expect(view.container.querySelector(".reasoning-preview")).toHaveTextContent("Checking config");
	view.rerender(show([more, { type: "text", id: "a", text: "5 seconds" }]));
	expect(details?.open).toBe(false);
	expect(view.container.querySelector(".is-streaming")).toBeNull();
	expect(screen.getByText("5 seconds")).toBeInTheDocument();
	expect(loadAsset).not.toHaveBeenCalled();
});

it("preserves an explicit collapse and an explicit expansion through the answer", async () => {
	const first = { id: "b", type: "thinking", text: "Checking" } as const;
	const loadAsset = vi.fn();
	const show = (content: ApplicationContentBlock[]) => (
		<ContentBlocks content={content} streaming loadAsset={loadAsset} />
	);
	const view = render(show([first]), { wrapper: Wrapper });
	const summary = screen.getByText("Thinking…");
	await userEvent.click(summary);
	const more = { ...first, text: "Checking config" };
	view.rerender(show([more]));
	expect(summary.closest("details")?.open).toBe(false);
	await userEvent.click(summary);
	view.rerender(show([more, { type: "text", id: "a", text: "5 seconds" }]));
	expect(summary.closest("details")?.open).toBe(true);
	expect(view.container.querySelectorAll(".streaming-text")).toHaveLength(1);
	expect(screen.getByText("Checking config")).toBeVisible();
});

it("bounds a live summary without displaying half an emoji or trailing blank lines", () => {
	const text = "earlier🙂" + "x".repeat(599) + "\n\n";
	const { container } = render(
		<ContentBlocks streaming content={[{ type: "thinking", id: "r", text }]} loadAsset={vi.fn()} />,
		{ wrapper: Wrapper },
	);
	expect(container.querySelector(".reasoning-preview")?.textContent).toBe("x".repeat(599));
});
