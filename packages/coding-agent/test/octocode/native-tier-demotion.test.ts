import path from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USAGE_FILE_NAME, UsageRecorder } from "@octocodeai/octocode-common/usage-counts";
import {
	nativeToolDeferred,
	redecideNativeTiers,
	settleNativeDeferral,
	withNativeDeferral,
} from "../../src/octocode/permission/native-deferral.ts";
import { tmp } from "./helpers.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 15, 12);

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(T0));
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** `declaring` main sessions declare `native/<name>` on the day `daysAgo` before now; the first `callers` call it. */
function seed(dir: string, name: string, declaring: number, callers: number, daysAgo = 0): void {
	const at = Date.now() - daysAgo * DAY;
	for (let i = 0; i < declaring; i++) {
		const recorder = new UsageRecorder(
			() => path.join(dir, USAGE_FILE_NAME),
			() => "main",
		);
		recorder.record("declared", [`native/${name}`], at);
		if (i < callers) recorder.record("called", [`native/${name}`], at);
	}
}

/** 21 declaring sessions over 3 days, none called it. */
function seedIdle(dir: string, name: string): void {
	for (const ago of [0, 1, 2]) seed(dir, name, 7, 0, ago);
}

const CAPABLE = {
	api: "anthropic-messages",
	compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
};
const tool = (name: string) => ({
	name,
	label: name,
	description: `The ${name} tool.`,
	parameters: Type.Object({ reason: Type.String(), op: Type.Union([Type.Literal("a"), Type.Literal("b")]) }),
	execute: vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} })),
});

function start(names: string[], settings: object = { mcpExposure: "usage" }) {
	const registered = new Map<string, { onDemand?: boolean; parameters: { additionalProperties?: unknown } }>();
	let on = ["mcp", ...names];
	const api = {
		settings: { get: () => settings },
		tools: {
			register: (definition: { name: string; onDemand?: boolean; parameters: never }) =>
				registered.set(definition.name, definition),
			getActive: () => on,
			setActive: (next: string[]) => (on = [...next]),
			selects: () => true,
		},
	};
	for (const name of names) registered.set(name, withNativeDeferral(api as never, tool(name) as never) as never);
	const ctx = { model: CAPABLE, sessionManager: { buildSessionProjection: () => ({ messages: [] }) } } as never;
	settleNativeDeferral(api as never, ctx);
	return { registered, active: () => on, compact: () => redecideNativeTiers(api as never, ctx) };
}

describe("native tool tiers from use", () => {
	it("declares a tool in full once 25% of the role's sessions used it", () => {
		const dir = tmp();
		vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", dir);
		seed(dir, "backlogPlan", 20, 5);
		seed(dir, "archive", 20, 4);
		expect(nativeToolDeferred("backlogPlan", { mcpExposure: "usage" }, {})).toBe(false);
		expect(nativeToolDeferred("archive", { mcpExposure: "usage" }, {})).toBe(true);
		expect(nativeToolDeferred("archive", { mcpExposure: "usage", toolFullMinRate: 0.2 }, {})).toBe(false);
	});

	it("lists an idle tool by name and description only, and keeps a pinned one declared", () => {
		const dir = tmp();
		vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", dir);
		seedIdle(dir, "backlogPlan");
		seedIdle(dir, "notify");
		const s = start(["backlogPlan", "notify"], {
			mcpExposure: "usage",
			nativeToolExposure: { notify: "deferred" },
		});
		expect(s.registered.get("backlogPlan")?.onDemand).toBe(true);
		expect(s.active()).not.toContain("backlogPlan");
		expect(s.registered.get("notify")?.onDemand).toBeUndefined();
		expect(s.active()).toContain("notify");
	});

	it("demotes nothing at toolDemoteMaxRate 0, and not before 3 days of data", () => {
		const dir = tmp();
		vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", dir);
		seedIdle(dir, "backlogPlan");
		seed(dir, "models", 30, 0, 0);
		const off = start(["backlogPlan"], { mcpExposure: "usage", toolDemoteMaxRate: 0 });
		expect(off.registered.get("backlogPlan")?.onDemand).toBeUndefined();
		const young = start(["memory"], { mcpExposure: "usage" });
		expect(young.registered.get("memory")?.onDemand).toBeUndefined();
	});

	it("changes the list at a compaction on a later day, not between, and keeps a tool it called", () => {
		const dir = tmp();
		vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", dir);
		const s = start(["backlogPlan", "notify"]);
		expect(s.registered.get("backlogPlan")?.onDemand).toBeUndefined();
		// Counts change in the day: a compaction the same day decides as the session start did.
		seedIdle(dir, "backlogPlan");
		seedIdle(dir, "notify");
		s.compact();
		expect(s.registered.get("backlogPlan")?.onDemand).toBeUndefined();
		// The next day's snapshot demotes both; the tool the session called keeps its form.
		vi.setSystemTime(T0 + DAY);
		(s.registered.get("notify") as unknown as { execute: (...args: unknown[]) => unknown }).execute("1", {});
		s.compact();
		expect(s.registered.get("backlogPlan")?.onDemand).toBe(true);
		expect(s.active()).not.toContain("backlogPlan");
		expect(s.registered.get("notify")?.onDemand).toBeUndefined();
		expect(s.active()).toContain("notify");
	});
});
