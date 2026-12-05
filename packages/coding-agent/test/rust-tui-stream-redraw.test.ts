import type { ApplicationFrame, ApplicationMessage } from "@octocodeai/octocode-contracts";
import { Text } from "@octocodeai/octocode-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ClientStream } from "../src/modes/rust-tui/stream.ts";
import { initTheme } from "../src/theme/theme.ts";

const opened = vi.hoisted(() => [] as Array<{ push(frame: unknown): void; close: ReturnType<typeof vi.fn> }>);

// The application port stands in: every connection serves a snapshot of one custom message, then stays open.
vi.mock("../src/core/application/index.ts", () => ({
	getApplicationPort: () => ({
		connect: () => {
			const queue: unknown[] = [];
			let wake: (() => void) | undefined;
			const connection = {
				push(frame: unknown) {
					queue.push(frame);
					wake?.();
				},
				close: vi.fn(() => {
					queue.push(undefined);
					wake?.();
				}),
				async *[Symbol.asyncIterator]() {
					for (;;) {
						while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
						const next = queue.shift();
						if (next === undefined) return;
						yield next;
					}
				},
			};
			connection.push(snapshot());
			opened.push(connection);
			return connection;
		},
	}),
}));

const message: ApplicationMessage = {
	id: "m",
	role: "custom",
	customType: "card",
	text: "hi",
	complete: true,
};
function snapshot(): ApplicationFrame {
	return {
		protocolVersion: 1,
		cursor: { sessionId: "s", epoch: "e", sequence: 1 },
		at: 0,
		type: "snapshot",
		snapshot: { messages: [message] },
	} as unknown as ApplicationFrame;
}

const widthsOf = (written: ApplicationFrame[]) => written.map((frame) => frame.type);

describe("custom messages follow the client's terminal", () => {
	beforeAll(() => initTheme("dark"));

	function setup(draws = true) {
		const rendered: number[] = [];
		const written: ApplicationFrame[] = [];
		let columns = 100;
		const session = {
			sessionId: "s",
			featureHost: {
				getMessageRenderer: () =>
					draws
						? () => ({
								render: (width: number) => {
									rendered.push(width);
									return [`w${width}`];
								},
								invalidate() {},
							})
						: undefined,
			},
		};
		const stream = new ClientStream({
			write: async (frame) => {
				written.push(frame);
			},
			session: () => session as never,
			width: () => columns,
			closed: () => false,
			run: (work) => void work(),
			resynced: () => {},
		});
		return { stream, rendered, written, setColumns: (value: number) => (columns = value) };
	}

	it("sends the snapshot again at the new width once the size is known", async () => {
		const { stream, rendered, written, setColumns } = setup();
		await stream.connect();
		expect(rendered).toEqual([100]);
		setColumns(60);
		await stream.redraw();
		expect(rendered).toEqual([100, 60]);
		expect(widthsOf(written)).toEqual(["snapshot", "snapshot"]);
		stream.close();
	});

	it("sends nothing again when no message carries a renderer's rows", async () => {
		const { stream, written, setColumns } = setup(false);
		await stream.connect();
		setColumns(60);
		await stream.redraw();
		expect(widthsOf(written)).toEqual(["snapshot"]);
		stream.close();
	});
});
