import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as NormalizeModule from "../src/core/application/normalize.ts";

const shellReads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/core/application/normalize.ts", async (importOriginal) => ({
	...(await importOriginal<typeof NormalizeModule>()),
	completeShellOutput: () => {
		shellReads.count++;
		return { text: "full" };
	},
}));

const { BridgeFooter } = await import("../src/modes/rust-tui/footer.ts");
const { assertHostFrame } = await import("../src/modes/rust-tui/frame-check.ts");
const { projectionJson } = await import("../src/core/application/service/host-output.ts");
const { SessionFacts } = await import("../src/core/application/service/facts.ts");
const { createApplicationState } = await import("../src/core/application/state.ts");

describe("host frame check", () => {
	it("passes a valid frame and names the path and message of an invalid one", () => {
		const footer = new BridgeFooter("/tmp", () => {});
		try {
			const frame = footer.frame();
			expect(() => assertHostFrame(frame)).not.toThrow();
			expect(() => assertHostFrame({ ...frame, statuses: 1 } as unknown as TerminalHostFrame)).toThrow(
				/^Invalid host\.footer frame at \S+: /,
			);
		} finally {
			footer.dispose();
		}
	});
});

describe("shell output of a message", () => {
	beforeEach(() => {
		shellReads.count = 0;
	});
	const settled = () => ({
		role: "bashExecution",
		command: "ls",
		output: "",
		exitCode: 0,
		cancelled: false,
		truncated: true,
		fullOutputPath: "/tmp/x",
	});

	it("reads a settled message's file once however often it is projected", () => {
		const message = settled();
		const first = projectionJson([message]);
		expect(projectionJson([message])).toBe(first);
		expect(shellReads.count).toBe(1);
		expect(first).toContain('"fullOutput":"full"');
	});

	it("reads a message still running every time", () => {
		const message = { ...settled(), exitCode: undefined };
		projectionJson([message]);
		projectionJson([message]);
		expect(shellReads.count).toBe(2);
	});
});

describe("model list on settled runs", () => {
	const model = {
		provider: "p",
		id: "m",
		name: "M",
		input: ["text"],
		contextWindow: 1000,
		cost: undefined,
		reasoning: false,
	};
	function setup() {
		const calls = { snapshot: 0, billing: 0 };
		let models = [model];
		const session = {
			sessionId: "s",
			model: undefined,
			modelRuntime: {
				getAvailableSnapshot: () => {
					calls.snapshot++;
					return models;
				},
				getModels: () => models,
				isProviderDisabled: () => false,
				getProviderBilling: () => {
					calls.billing++;
					return "metered";
				},
				getProviderKind: () => "api",
				getCatalogUpdate: () => undefined,
				isModelDeprecated: () => false,
			},
			sessionManager: { getEntries: () => [] },
			getContextUsage: () => undefined,
		};
		const state = createApplicationState("s");
		const published: string[] = [];
		const publish = (event: { type: string }) => {
			published.push(event.type);
			state.setState(event.type === "session.models" ? { models: (event as unknown as { models: never }).models } : {});
		};
		const facts = new SessionFacts(() => session as never, state, { all: () => [], providers: () => [] });
		return { calls, facts, publish, published, setModels: (next: (typeof model)[]) => (models = next) };
	}

	it("builds the list once for the same catalog and again when a model appears", () => {
		const { calls, facts, publish, published, setModels } = setup();
		facts.sync(publish);
		expect(calls.billing).toBe(1);
		facts.sync(publish, { type: "agent_settled" } as never);
		facts.sync(publish, { type: "agent_settled" } as never);
		expect(calls.billing).toBe(1);
		setModels([model, { ...model, id: "n" }]);
		facts.sync(publish, { type: "agent_settled" } as never);
		expect(calls.billing).toBe(2);
		expect(published.filter((type) => type === "session.models")).toHaveLength(2);
		facts.sync(publish);
		expect(calls.billing).toBe(3);
	});
});
