// The context sync of the Rust projection (`syncContext`) against the TypeScript `SessionSync`: the same sequence of
// rebuilt contexts must give views the same events (no rebuild for growth, a `session.reset` after any other change)
// and the same transcript afterwards.
import type { ApplicationEvent } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import { ApplicationService } from "../src/core/application/service.ts";
import { isRustCoreNapiAvailable, loadRustCoreNapi } from "../src/core/rust-core/napi-bridge.ts";

const services: ApplicationService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
});

const user = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp });
const reply = (text: string, timestamp: number) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	stopReason: "stop",
	timestamp,
});
const failed = (timestamp: number) => ({
	role: "assistant",
	content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
	stopReason: "error",
	errorMessage: "boom",
	timestamp,
});
const entry = (id: string, message: object) => ({
	id,
	type: "message",
	timestamp: "2026-01-01T00:00:00.000Z",
	message,
});

type Context = { messages: object[]; branch: object[]; sessionId?: string };
const a = user("a", 1);
const b = reply("b", 2);
const c = user("c", 3);
const steps: Record<string, Context[]> = {
	"an equal rebuild, then growth, then the same again": [
		{ messages: [a, b], branch: [entry("1", a), entry("2", b)] },
		{ messages: [structuredClone(a), structuredClone(b)], branch: [entry("1", a), entry("2", b)] },
		{ messages: [a, b, c], branch: [entry("1", a), entry("2", b), entry("3", c)] },
		{ messages: [a, b, c], branch: [entry("1", a), entry("2", b), entry("3", c)] },
	],
	"an edit that lost a message": [
		{ messages: [a, b], branch: [entry("1", a), entry("2", b)] },
		{ messages: [b], branch: [entry("2", b)] },
	],
	"a changed message": [
		{ messages: [a, b], branch: [entry("1", a), entry("2", b)] },
		{ messages: [a, reply("b changed", 2)], branch: [entry("1", a), entry("2", b)] },
	],
	"a failed attempt a retry set aside": [
		{ messages: [a], branch: [entry("1", a)] },
		{
			messages: [a, c],
			branch: [
				entry("1", a),
				entry("f", failed(2)),
				{ type: "context_edit", id: "e", targetId: "f", replacement: null },
				entry("3", c),
			],
		},
	],
	"another session": [
		{ messages: [a, b], branch: [entry("1", a), entry("2", b)] },
		{ messages: [c], branch: [entry("9", c)], sessionId: "other" },
	],
};

function typeOf(event: unknown): string {
	return String((event as { type?: string }).type);
}

describe.skipIf(!isRustCoreNapiAvailable())("syncContext against SessionSync", () => {
	for (const [name, contexts] of Object.entries(steps)) {
		it(name, () => {
			const addon = loadRustCoreNapi();
			if (!addon) throw new Error("addon");
			let receive: ((event: AgentSessionEvent) => void) | undefined;
			const first = contexts[0];
			const session = {
				sessionId: "sync",
				isStreaming: false,
				messages: first.messages,
				branch: first.branch,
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
			const ours: string[] = [];
			service.subscribe((event: ApplicationEvent) => ours.push(typeOf(event)));
			service.connect();
			const rust = new addon.ApplicationProjection("sync", "epoch", false);
			const theirs: string[] = [];
			const sync = (context: Context, following: boolean) => {
				const step = rust.syncContext(
					context.sessionId ?? "sync",
					JSON.stringify(context.messages),
					JSON.stringify(context.branch),
					following,
				);
				for (const line of step.events) theirs.push(typeOf(JSON.parse(line)));
			};
			sync(first, true);
			ours.length = 0;
			theirs.length = 0;
			for (const context of contexts.slice(1)) {
				session.messages = context.messages;
				session.branch = context.branch;
				if (context.sessionId) session.sessionId = context.sessionId;
				receive?.({ type: "session_context_changed" });
				sync(context, true);
			}
			const shown = (messages: { role: string; text?: string; retried?: boolean }[]) =>
				messages.map((message) => ({ role: message.role, text: message.text, retried: message.retried }));
			const wanted = ours.filter((type) => type === "session.reset" || type.startsWith("message"));
			expect(wanted.length, "the scenario shows views something").toBeGreaterThan(0);
			expect(theirs.filter((type) => type === "session.reset" || type.startsWith("message"))).toEqual(wanted);
			const snapshot = JSON.parse(rust.snapshot()) as { messages: { role: string; text?: string }[] };
			expect(shown(snapshot.messages)).toEqual(shown(service.getSnapshot().messages as never));
		});
	}
});
