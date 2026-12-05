import { describe, expect, it } from "vitest";
import type { ApplicationConnection, ApplicationFrame, ApplicationPort } from "@octocodeai/octocode-contracts";
import { createApplicationFrame, createFrameQueue } from "../../src/core/application/service/frames.ts";
import { SharedSessionStream } from "../../src/octocode/web-daemon/shared-stream.ts";

/** A snapshot far past the 256 KB a queue holds of live backlog: a long session's whole transcript. */
function largeSnapshot(): ApplicationFrame {
	return {
		protocolVersion: 1,
		cursor: { sessionId: "s1", epoch: "e1", sequence: 1999 },
		at: 1,
		type: "snapshot",
		snapshot: {
			sessionId: "s1",
			messages: [{ id: "m1", role: "user", text: "x".repeat(600_000), complete: true }],
			streaming: false,
			steering: [],
			followUp: [],
			receipts: [],
			capabilities: ["prompt"],
		},
	} as unknown as ApplicationFrame;
}

function upstreamPort(frame: ApplicationFrame): ApplicationPort {
	const connection = (): ApplicationConnection => {
		let sent = false;
		let wake: ((result: IteratorResult<ApplicationFrame>) => void) | undefined;
		return {
			[Symbol.asyncIterator]: () => ({
				next: () => {
					if (!sent) {
						sent = true;
						return Promise.resolve({ value: frame, done: false });
					}
					return new Promise((resolve) => (wake = resolve));
				},
			}),
			close: () => wake?.({ value: undefined, done: true }),
			execute: async () => ({ id: "c", status: "accepted" }) as never,
		};
	};
	return { connect: connection, execute: async () => ({ id: "c", status: "accepted" }) as never } as ApplicationPort;
}

describe("a snapshot larger than the live backlog bound", () => {
	it("reaches a page whose connection opens it, not a resync", async () => {
		const queue = createFrameQueue(
			() =>
				createApplicationFrame(
					{ sessionId: "s1", epoch: "e1", sequence: 1999 },
					{ type: "resync", reason: "overflow" },
				),
			() => {},
		);
		queue.push(largeSnapshot());
		expect((await queue.iterator.next()).value?.type).toBe("snapshot");
	});

	it("reaches every tab that joins the shared session stream", async () => {
		const shared = new SharedSessionStream(upstreamPort(largeSnapshot()), "s1");
		const first = shared.connect({ sessionId: "s1" })[Symbol.asyncIterator]();
		expect((await first.next()).value?.type).toBe("snapshot");
		const second = shared.connect({ sessionId: "s1" })[Symbol.asyncIterator]();
		expect((await second.next()).value?.type).toBe("snapshot");
		shared.close();
	});

	it("still resyncs a reader that falls behind on live frames", async () => {
		const queue = createFrameQueue(
			() =>
				createApplicationFrame({ sessionId: "s1", epoch: "e1", sequence: 1 }, { type: "resync", reason: "overflow" }),
			() => {},
		);
		queue.push(largeSnapshot());
		for (let i = 0; i < 205; i++)
			queue.push(createApplicationFrame({ sessionId: "s1", epoch: "e1", sequence: 2 + i }, { type: "resumed" }));
		expect((await queue.iterator.next()).value?.type).toBe("resync");
	});
});
