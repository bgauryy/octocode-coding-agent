import type { TerminalClientFrame, TerminalHello, TerminalHostFrame } from "@octocodeai/octocode-contracts";
import type { TerminalClient } from "../../src/modes/rust-tui/transport.ts";

/** A client the test drives by hand: what the host sends is recorded, what the "client" says is pushed. */
export function fakeClient() {
	const sent: TerminalHostFrame[] = [];
	const queue: TerminalClientFrame[] = [];
	let wake: (() => void) | undefined;
	let ended = false;
	let released = false;
	const abort = new AbortController();
	const client: TerminalClient = {
		send: (frame) => {
			sent.push(frame);
			return Promise.resolve();
		},
		frames: {
			[Symbol.asyncIterator]: () => ({
				next: async () => {
					released = false;
					while (queue.length === 0 && !ended && !released) await new Promise<void>((resolve) => (wake = resolve));
					const value = queue.shift();
					return value ? { value, done: false } : { value: undefined, done: true };
				},
			}),
		},
		hello: Promise.resolve({
			type: "hello",
			protocol: 2,
			client: "octocode-tui",
		} as TerminalHello),
		exited: Promise.resolve(0),
		get closed() {
			return abort.signal.aborted;
		},
		signal: abort.signal,
		kill: () => {
			ended = true;
			abort.abort();
			wake?.();
		},
		releaseFrames: () => {
			released = true;
			wake?.();
		},
	};
	return {
		client,
		sent,
		say(frame: TerminalClientFrame) {
			queue.push(frame);
			wake?.();
		},
		hangUp() {
			ended = true;
			abort.abort();
			wake?.();
		},
		requests: () => sent.flatMap((frame) => (frame.type === "ui.request" ? [frame.request] : [])),
	};
}
