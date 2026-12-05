import type { ApplicationEvent } from "@octocodeai/octocode-contracts";
import { afterEach, expect, it } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import { ApplicationService } from "../src/core/application/service.ts";

const services: ApplicationService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
});

function fixture() {
	let receive: ((event: AgentSessionEvent) => void) | undefined;
	const first = { role: "user", content: "question", timestamp: 1 };
	const answer = { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", timestamp: 2 };
	const session = {
		sessionId: "refresh",
		isStreaming: false,
		messages: [first, answer] as object[],
		branch: [
			{ id: "e1", type: "message" },
			{ id: "e2", type: "message" },
		] as { id: string; type: string }[],
		sessionManager: { getBranch: () => session.branch },
		subscribe(listener: typeof receive) {
			receive = listener;
			return () => {
				receive = undefined;
			};
		},
	};
	const service = new ApplicationService(session as unknown as AgentSession);
	services.push(service);
	const events: ApplicationEvent[] = [];
	service.subscribe((event) => events.push(event));
	const connection = service.connect();
	const frames = connection[Symbol.asyncIterator]();
	return {
		service,
		session,
		events,
		frames,
		emit: (event: unknown) => receive?.(event as AgentSessionEvent),
	};
}

it("keeps the transcript and live views when a turn boundary rebuilds equal context on a grown branch", async () => {
	const f = fixture();
	const initial = (await f.frames.next()).value;
	expect(initial).toMatchObject({ type: "snapshot" });
	const ids = f.service.getSnapshot().messages.map((message) => message.id);

	// turn_end: the context is rebuilt from the session file, reusing persisted objects or equal copies.
	f.session.messages = [f.session.messages[0], structuredClone(f.session.messages[1])];
	f.session.branch = [...f.session.branch, { id: "e3", type: "custom" }];
	f.emit({ type: "session_context_changed" });
	const next = { role: "user", content: "follow-up", timestamp: 3 };
	f.session.messages.push(next);
	f.emit({ type: "message_end", message: next });

	const frame = (await f.frames.next()).value;
	expect(frame).toMatchObject({ type: "event", cursor: { epoch: initial.cursor.epoch } });
	expect(f.events.map((event) => event.type)).not.toContain("session.reset");
	const snapshot = f.service.getSnapshot();
	expect(snapshot.messages.map((message) => message.id).slice(0, 2)).toEqual(ids);
	expect(snapshot.messages.map((message) => message.text)).toEqual(["question", "answer", "follow-up"]);
	expect(f.service.history({ before: ids[1] }).messages.map((message) => message.text)).toEqual(["question"]);
});

it("still resets when the content changes or the branch was replaced rather than extended", async () => {
	const changed = fixture();
	await changed.frames.next();
	changed.session.messages = [{ role: "user", content: "edited", timestamp: 1 }, changed.session.messages[1]];
	changed.session.branch = [...changed.session.branch, { id: "e3", type: "context_edit" }];
	changed.emit({ type: "session_context_changed" });
	expect((await changed.frames.next()).value).toMatchObject({ type: "resync", reason: "session-changed" });
	expect(changed.events.at(-1)).toMatchObject({ type: "session.reset" });

	const navigated = fixture();
	await navigated.frames.next();
	navigated.session.messages = [...navigated.session.messages];
	navigated.session.branch = [
		{ id: "e1", type: "message" },
		{ id: "other", type: "message" },
	];
	navigated.emit({ type: "session_context_changed" });
	expect((await navigated.frames.next()).value).toMatchObject({ type: "resync" });
});

it("keeps the transcript when the context grows by a custom message that was announced first", async () => {
	const f = fixture();
	await f.frames.next();
	const ids = f.service.getSnapshot().messages.map((message) => message.id);
	const notice = { role: "custom", customType: "note", content: "peer notice", display: true, timestamp: 3 };
	f.emit({ type: "message_start", message: notice });
	f.emit({ type: "message_end", message: notice });
	const shown = f.service.getSnapshot().messages.map((message) => message.id);
	expect(shown).toHaveLength(3);

	// The refresh rebuilds the context from the session file: equal copies, one message longer.
	f.session.messages = [...f.session.messages.map((message) => structuredClone(message)), structuredClone(notice)];
	f.session.branch = [...f.session.branch, { id: "e3", type: "custom_message" }];
	f.emit({ type: "session_context_changed" });
	const next = { role: "user", content: "follow-up", timestamp: 4 };
	f.session.messages.push(next);
	f.emit({ type: "message_end", message: next });

	expect(f.events.map((event) => event.type)).not.toContain("session.reset");
	const snapshot = f.service.getSnapshot();
	expect(snapshot.messages.map((message) => message.id).slice(0, 3)).toEqual(shown);
	expect(shown.slice(0, 2)).toEqual(ids);
	expect(snapshot.messages.map((message) => message.text)).toEqual(["question", "answer", "peer notice", "follow-up"]);
});

it("shows a message the context grew by without rebuilding the rest", async () => {
	const f = fixture();
	await f.frames.next();
	const ids = f.service.getSnapshot().messages.map((message) => message.id);
	f.session.messages = [...f.session.messages, { role: "custom", customType: "note", content: "silent", timestamp: 3 }];
	f.session.branch = [...f.session.branch, { id: "e3", type: "custom_message" }];
	f.emit({ type: "session_context_changed" });
	expect(f.events.map((event) => event.type)).not.toContain("session.reset");
	expect(f.events.at(-1)).toMatchObject({ type: "message.completed", message: { text: "silent" } });
	const snapshot = f.service.getSnapshot();
	expect(snapshot.messages.map((message) => message.id).slice(0, 2)).toEqual(ids);
	expect(snapshot.messages.map((message) => message.text)).toEqual(["question", "answer", "silent"]);
});

it("keeps a failed attempt, with its error, after an auto-retry's context edit rebuilds the transcript", async () => {
	const f = fixture();
	await f.frames.next();
	const failed = {
		role: "assistant",
		content: [{ type: "text", text: "partial" }],
		stopReason: "error",
		errorMessage: "502 bad gateway",
		timestamp: 3,
	};
	f.session.messages = [...f.session.messages, failed];
	f.session.branch = [...f.session.branch, { id: "e3", type: "message", message: failed } as never];
	f.emit({ type: "message_end", message: failed });
	expect(f.service.getSnapshot().messages.at(-1)).toMatchObject({ errorMessage: "502 bad gateway" });

	// The retry omits the failed attempt from the model context by a context edit.
	f.session.messages = f.session.messages.slice(0, 2).map((message) => structuredClone(message));
	f.session.branch = [
		...f.session.branch,
		{ id: "e4", type: "context_edit", targetId: "e3", replacement: null } as never,
	];
	f.emit({ type: "session_context_changed" });

	const snapshot = f.service.getSnapshot();
	expect(snapshot.messages.map((message) => message.text)).toEqual(["question", "answer", "partial"]);
	expect(snapshot.messages.at(-1)).toMatchObject({ errorMessage: "502 bad gateway" });
});

type BranchEntry = Record<string, unknown>;

/** The fixture after a failed attempt whose retry omitted it from the model context. */
async function retried(options: {
	failed: Record<string, unknown>;
	stamp?: number;
	kept?: object[];
	extra?: BranchEntry[];
}) {
	const f = fixture();
	await f.frames.next();
	const [first, answer] = f.session.messages;
	const entry = (id: string, message: object, at = 3): BranchEntry => ({
		id,
		type: "message",
		message,
		timestamp: new Date(options.stamp ?? at).toISOString(),
	});
	// The failed attempt was announced while it ran, so the transcript shows it.
	f.session.messages = [first, answer, options.failed];
	f.session.branch = [...f.session.branch, entry("e3", options.failed)] as never;
	f.emit({ type: "message_end", message: options.failed });
	// The retry omits it from the model context.
	f.session.branch = [
		...f.session.branch,
		{ id: "e4", type: "context_edit", targetId: "e3", replacement: null },
		...(options.extra ?? []),
	] as never;
	f.session.messages = [first, answer, ...(options.kept ?? [])];
	f.emit({ type: "session_context_changed" });
	return f;
}

const failedAttempt = (extra: Record<string, unknown> = {}) => ({
	role: "assistant",
	content: [{ type: "text", text: "partial" }],
	stopReason: "error",
	errorMessage: "502 bad gateway",
	timestamp: 3,
	...extra,
});

it("shows a retried attempt once when the context still holds an equal copy of it", async () => {
	const f = await retried({ failed: failedAttempt(), kept: [failedAttempt()] });
	expect(f.service.getSnapshot().messages.map((message) => message.text)).toEqual(["question", "answer", "partial"]);
});

it("does not bring back a message a context edit omitted that no retry set aside", async () => {
	const f = await retried({ failed: { role: "user", content: "hidden by the user", timestamp: 3 } });
	expect(f.service.getSnapshot().messages.map((message) => message.text)).toEqual(["question", "answer"]);
	const stopped = await retried({ failed: failedAttempt({ stopReason: "stop", errorMessage: undefined }) });
	expect(stopped.service.getSnapshot().messages.map((message) => message.text)).toEqual(["question", "answer"]);
});

it("places a retried attempt without a timestamp by its entry's time, not first", async () => {
	const later = { role: "user", content: "later", timestamp: 10 };
	const f = await retried({ failed: failedAttempt({ timestamp: undefined }), stamp: 5, kept: [later] });
	expect(f.service.getSnapshot().messages.map((message) => message.text)).toEqual([
		"question",
		"answer",
		"partial",
		"later",
	]);
});

it("keeps the failed attempt when its retry was cancelled before it ran", async () => {
	const f = await retried({
		failed: failedAttempt(),
		extra: [{ id: "e5", type: "custom", customType: "octocode-retry-cancelled", data: "e3" }],
	});
	const messages = f.service.getSnapshot().messages;
	expect(messages.map((message) => message.text)).toEqual(["question", "answer", "partial"]);
	expect(messages.at(-1)).toMatchObject({ errorMessage: "502 bad gateway" });
	// A client that replays the session sees the cancel, naming the attempt's edit target.
	const activities = f.service.getSnapshot().activities ?? [];
	expect(activities).toContainEqual(
		expect.objectContaining({ source: "session", data: { customType: "octocode-retry-cancelled", targetId: "e3" } }),
	);
});
