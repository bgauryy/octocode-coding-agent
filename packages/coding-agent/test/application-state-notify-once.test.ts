import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.ts";
import { getApplicationPort } from "../src/core/application/registry.ts";
import type { ApplicationService } from "../src/core/application/service.ts";

const services: ApplicationService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
});

function scriptedSession(sessionId: string) {
	let receive: ((event: AgentSessionEvent) => void) | undefined;
	const session = {
		sessionId,
		messages: [] as unknown[],
		isStreaming: false,
		subscribe(listener: (event: AgentSessionEvent) => void) {
			receive = listener;
			return () => {
				receive = undefined;
			};
		},
	};
	const port = getApplicationPort(session as unknown as AgentSession);
	services.push(port);
	return { port, emit: (event: unknown) => receive?.(event as AgentSessionEvent) };
}

describe("application state notifications", () => {
	it("notifies a state view once per published event", () => {
		const { port, emit } = scriptedSession("notify-once");
		let notifications = 0;
		const stop = port.stateSource.subscribe(() => notifications++);
		const count = (work: () => void) => {
			const before = notifications;
			work();
			return notifications - before;
		};
		expect(count(() => emit({ type: "agent_start" }))).toBe(1);
		const partial = { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop" };
		expect(count(() => emit({ type: "message_start", message: { ...partial } }))).toBe(1);
		const deltas: number[] = [];
		for (let index = 0; index < 20; index++) {
			const delta = `word${index} `;
			partial.content[0].text += delta;
			deltas.push(
				count(() =>
					emit({
						type: "message_update",
						message: { ...partial },
						assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial },
					}),
				),
			);
		}
		expect(deltas).toEqual(Array.from({ length: 20 }, () => 1));
		expect(count(() => port.publishDomain({ type: "session.phase", phase: { state: "working", activity: "x" } }))).toBe(
			1,
		);
		// The view reads the event's whole state when it is told.
		let seen: string | undefined;
		const stopReading = port.stateSource.subscribe(() => {
			seen = [...port.stateSource.getState().messages.values()].at(-1)?.text;
		});
		emit({
			type: "message_update",
			message: { ...partial, content: [{ type: "text", text: `${partial.content[0].text}end` }] },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "end", partial },
		});
		expect(seen).toBe(`${partial.content[0].text}end`);
		stopReading();
		stop();
	});
});
