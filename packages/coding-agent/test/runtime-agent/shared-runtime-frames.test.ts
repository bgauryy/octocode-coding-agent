import { afterEach, describe, expect, it, vi } from "vitest";

const events: Array<(line: string | null) => void> = [];

vi.mock("../../src/core/rust-core/napi-bridge.ts", () => ({
	requireRustCoreNapi: () => ({
		NapiPoolHandle: class {
			onEvent(listener: (line: string | null) => void) {
				events.push(listener);
			}
			shutdown() {}
			sendCommand() {
				return true;
			}
		},
	}),
}));

afterEach(() => {
	events.length = 0;
	vi.restoreAllMocks();
});

describe("SharedRuntime frames", () => {
	it("logs a frame that is not JSON instead of dropping it silently", async () => {
		const { SharedRuntime } = await import("../../src/core/rust-core/shared-runtime.ts");
		const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const runtime = new SharedRuntime(() => ({ maxConcurrency: 1, shellConcurrency: 1 }));
		runtime.ensure();
		events[0]("{not json");
		expect(write).toHaveBeenCalledWith(expect.stringContaining("not JSON"));
		runtime.shutdown();
	});
});
