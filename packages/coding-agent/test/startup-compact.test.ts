import { Container } from "@octocodeai/octocode-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { reportProblems } from "../../mcp/src/report.ts";
import { getWarningRegistry, WarningRegistry } from "../src/core/application/warnings.ts";
import { buildContextView } from "../src/core/discovery/context-view.ts";
import { UIPromptTracker } from "../src/core/features/runner/ui-prompt.ts";
import { startupWarnings } from "../src/modes/interactive/interactive-mode/discovery-rows.ts";
import type { LoadedRowSpec } from "../src/modes/interactive/interactive-mode/loaded-row.ts";
import { StatusStrip } from "../src/modes/interactive/interactive-mode/startup-strip.ts";
import { guardNotices, recordGate, resetGateRecords } from "../src/octocode/guard/registry.ts";
import {
	reportFeatureProblems,
	reportStartupDiagnostics,
	reportStartupWarning,
	reportStartupWarnings,
	topActionable,
	WarningSummary,
} from "../src/modes/interactive/interactive-mode/warning-summary.ts";
import { initTheme } from "../src/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const row = (
	label: string,
	count: number,
	state: "ready" | "broken" | "attention" = "ready",
	stripCount?: string,
): LoadedRowSpec => ({
	label,
	count: () => count,
	state: () => state,
	summary: () => "",
	...(stripCount ? { stripCount: () => stripCount } : {}),
});

const text = (lines: string[]) => lines.map((line) => stripAnsi(line));

describe("compact startup", () => {
	beforeAll(() => initTheme("dark"));

	test("duplicate skills are information, not warnings", () => {
		const view = {
			groups: [{ id: "skill", entries: [{ state: "shadowed", name: "lint" }] }],
			warnings: [{ text: "1 duplicate skill skipped, kept ~/a (ctrl+o lists)", details: ["x"] }],
		} as never;
		const result = startupWarnings(view, [], []);
		expect(result.warnings).toEqual([]);
		expect(result.duplicates).toHaveLength(1);
	});

	test("the startup composition fits 11 rows at 120 columns and ctrl+o lists every entry with its detail", () => {
		const registry = new WarningRegistry();
		const report = (
			id: string,
			source: "skills" | "security" | "routing" | "mcp" | "settings",
			severity: "info" | "warning" | "error",
			title: string,
			detail: string[],
			now: number,
			command?: string,
		) => registry.report({ id, source, severity, title, detail, ...(command ? { fix: { command } } : {}) }, now);
		report("skills:dup", "skills", "info", "58 duplicate skills skipped", ["~/a/lint"], 1);
		report(
			"security:off",
			"security",
			"warning",
			"47 items off until checked",
			["MCP server demo, skill lint"],
			2,
			"/security",
		);
		report(
			"routing:saved-default",
			"routing",
			"warning",
			"Saved default x/y not used: no credentials",
			["x/y"],
			3,
			"/providers",
		);
		report("mcp:browser", "mcp", "error", "browser: failed", ["not installed"], 1, "/mcp");
		report("settings:startup:0", "settings", "warning", "Invalid settings.json", ["line 3"], 0.5);

		// As loaded-resources.ts adds them to the startup container: the strip, then the summary with its gap.
		const strip = new StatusStrip(
			[row("Context", 1), row("Skills", 17), row("MCP", 4, "broken", "2/4"), row("Model", 1)],
			false,
		);
		const summary = new WarningSummary(false, undefined, registry, true);
		const container = new Container();
		container.addChild(strip);
		container.addChild(summary);

		const collapsed = text(container.render(120));
		expect(collapsed.length).toBeLessThanOrEqual(11);
		expect(collapsed).toEqual([
			"Context ✓ · Skills ✓ 17 · MCP ✗ 2/4 · Model ✓",
			"",
			"⚠ 4 warnings · /warnings · ctrl+o details",
			"  ✗ browser: failed · /mcp",
			"  ⚠ Saved default x/y not used: no credentials · /providers",
		]);
		expect(collapsed.join("\n")).not.toContain("duplicate");
		expect(collapsed.join("\n")).not.toContain("not installed");

		// ctrl+o: the startup expansion state reaches every expandable child.
		for (const child of [strip, summary]) child.setExpanded(true);
		const expanded = text(container.render(120));
		expect(expanded).toEqual([
			"",
			"⚠ 4 warnings · /warnings · ctrl+o details",
			"  ✗ browser: failed · /mcp",
			"    not installed",
			"  ⚠ Saved default x/y not used: no credentials · /providers",
			"    x/y",
			"  ⚠ 47 items off until checked · /security",
			"    MCP server demo, skill lint",
			"  ⚠ Invalid settings.json",
			"    line 3",
		]);
		expect(expanded.join("\n")).not.toContain("duplicate");
	});

	test("a late warning updates the summary in place", () => {
		const registry = new WarningRegistry();
		const render = vi.fn();
		const summary = new WarningSummary(false, render, registry);
		expect(summary.render(120)).toEqual([]);
		registry.report({
			id: "mcp:a",
			source: "mcp",
			severity: "error",
			title: "a: failed",
			detail: [],
			fix: { command: "/mcp" },
		});
		expect(render).toHaveBeenCalled();
		const [head, entry] = text(summary.render(120));
		expect(head).toContain("⚠ 1 warning · /warnings");
		expect(entry).toBe("  ✗ a: failed · /mcp");
		registry.resolve("mcp:a");
		expect(summary.render(120)).toEqual([]);
		summary.dispose();
	});

	test("entries without a command are counted but not named", () => {
		const registry = new WarningRegistry();
		registry.report({ id: "t", source: "terminal", severity: "warning", title: "tmux", detail: [] });
		expect(topActionable(registry.list())).toEqual([]);
		// Collapsed, the summary counts it but names no entry without a fix.
		expect(text(new WarningSummary(false, undefined, registry).render(120))).toEqual([
			"⚠ 1 warning · /warnings · ctrl+o details",
		]);
	});

	test("MCP reportProblems reports failures and resolves them on recovery via UIPromptTracker.wrap", () => {
		const registry = getWarningRegistry();
		registry.resolve("mcp:browser-recovery-test");
		const tracker = new UIPromptTracker(async () => {});
		const wrappedUI = tracker.wrap({ notify: vi.fn() } as never);
		const ctx = { hasUI: true, ui: wrappedUI } as never;
		const failedServer = {
			entry: { name: "browser-recovery-test", config: {} },
			connection: { state: "failed", error: "not installed" },
		} as never;
		reportProblems({ configErrors: [], servers: [failedServer] } as never, ctx);
		expect(registry.list().find((w) => w.id === "mcp:browser-recovery-test")?.resolved).toBeFalsy();

		const recoveredServer = {
			entry: { name: "browser-recovery-test", config: {} },
			connection: { state: "connected" },
		} as never;
		reportProblems({ configErrors: [], servers: [recoveredServer] } as never, ctx);
		expect(registry.list().find((w) => w.id === "mcp:browser-recovery-test")?.resolved).toBe(true);
	});

	test("real buildContextView duplicate-skill warning is demoted to duplicates by startupWarnings", () => {
		const view = buildContextView({
			discovery: new Map([
				[
					"skill",
					[
						{
							kind: "skill",
							path: "/a/lint/SKILL.md",
							name: "lint",
							scope: "project",
							product: "octocode",
							provenance: { origin: "octocode", scope: "project" },
						},
						{
							kind: "skill",
							path: "/b/lint/SKILL.md",
							name: "lint",
							scope: "global",
							product: "octocode",
							provenance: {
								origin: "octocode",
								scope: "global",
								shadowedBy: { path: "/a/lint/SKILL.md", origin: "octocode", scope: "project" },
							},
						},
					],
				],
			]),
			loaded: [],
			diagnostics: [],
			piRoots: [],
		} as never);
		const parsed = startupWarnings(view, [], []);
		expect(parsed.duplicates.length).toBeGreaterThanOrEqual(1);
		expect(parsed.warnings).toEqual([]);
	});

	describe("startup warning inventory: each real source files its text in the registry", () => {
		const titles = (registry: WarningRegistry, source: string) =>
			registry
				.list()
				.filter((w) => w.source === source && !w.resolved)
				.map((w) => w.title);

		test("startup listing warnings, budgets and duplicates keep their text; a reload resolves the gone ones", () => {
			const registry = new WarningRegistry();
			const duplicate = { text: "41 duplicate skills skipped, kept ~/a (ctrl+o lists)", details: ["a"] };
			const budget = { text: "Skill listing over budget; run /skills to trim", details: [] };
			const context = { text: "Context files over budget", details: [], source: "context" as const };
			reportStartupWarnings([budget, context], [duplicate], registry);
			expect(titles(registry, "skills")).toEqual(expect.arrayContaining([budget.text, duplicate.text]));
			expect(titles(registry, "context")).toEqual([context.text]);
			expect(registry.list().find((w) => w.title === duplicate.text)?.severity).toBe("info");
			expect(registry.list().find((w) => w.title === budget.text)?.fix?.command).toBe("/skills");
			reportStartupWarnings([], [], registry);
			expect(registry.list().filter((w) => !w.resolved)).toEqual([]);
		});

		test("resource diagnostics (feature loader) become one entry and resolve when clean", () => {
			const registry = new WarningRegistry();
			reportFeatureProblems([{ type: "error", message: "bad manifest", path: "/f/x" }], registry);
			const [entry] = registry.list();
			expect(entry?.detail).toEqual(["/f/x: bad manifest"]);
			expect(entry?.severity).toBe("error");
			reportFeatureProblems([], registry);
			expect(registry.list().every((w) => w.resolved)).toBe(true);
		});

		test("settings diagnostics are filed, information is shown instead", () => {
			const registry = new WarningRegistry();
			const shown: string[] = [];
			reportStartupDiagnostics(
				[
					{ type: "warning", message: "Invalid settings.json" },
					{ type: "info", message: "migrated" },
				] as never,
				(m) => shown.push(m),
				registry,
			);
			expect(titles(registry, "settings")).toEqual(["Invalid settings.json"]);
			expect(shown).toEqual(["migrated"]);
		});

		test("tmux, crash and routing problems keep their text and fix command", () => {
			const registry = new WarningRegistry();
			reportStartupWarning("terminal:tmux", "terminal", "tmux needs extended-keys", undefined, registry);
			reportStartupWarning("crash:last", "crash", "crashed. Run /bug to report it", "/bug", registry);
			reportStartupWarning("routing:saved-default", "routing", "Saved default not used", "/providers", registry);
			expect(titles(registry, "terminal")).toEqual(["tmux needs extended-keys"]);
			expect(titles(registry, "crash")).toEqual(["crashed. Run /bug to report it"]);
			expect(registry.list().find((w) => w.id === "routing:saved-default")?.fix?.command).toBe("/providers");
		});

		test("security notices from guardNotices carry a registry entry with the printed text", () => {
			resetGateRecords();
			const review = { item: { kind: "mcp", label: "demo" }, word: "new" } as never;
			recordGate(
				"mcp",
				{ reviews: [review], allowed: new Set(), imported: 0, warning: "store unreadable\nretry" },
				true,
			);
			const notices = guardNotices();
			resetGateRecords();
			const filed = notices.filter((n) => n.warning);
			expect(filed.map((n) => n.warning?.source)).toEqual(["security", "security"]);
			const registry = new WarningRegistry();
			for (const n of filed) registry.report(n.warning as never);
			expect(registry.list().map((w) => w.title)).toEqual(
				expect.arrayContaining(["store unreadable", "1 item is off until checked"]),
			);
			expect(registry.list().every((w) => w.fix?.command === "/security")).toBe(true);
		});

		test("MCP config errors and failed servers reach the registry through the wrapped UI", () => {
			const registry = getWarningRegistry();
			const tracker = new UIPromptTracker(async () => {});
			const ctx = { hasUI: true, ui: tracker.wrap({ notify: vi.fn() } as never) } as never;
			reportProblems(
				{
					configErrors: ["bad json in mcp.json\nline 3"],
					servers: [{ entry: { name: "inv-srv", config: {} }, connection: { state: "failed", error: "nope" } }],
				} as never,
				ctx,
			);
			const open = registry.list().filter((w) => w.source === "mcp" && !w.resolved);
			expect(open.map((w) => w.title)).toEqual(
				expect.arrayContaining(["config: bad json in mcp.json", expect.stringContaining("inv-srv")]),
			);
			registry.resolve("mcp:inv-srv");
			registry.resolve("mcp:config:bad json in mcp.json");
		});
	});
});

describe("MCP failure message terminator", () => {
	const messageFor = (error: string) => {
		const notify = vi.fn();
		const server = { entry: { name: "term-test", config: {} }, connection: { state: "failed", error } } as never;
		reportProblems({ configErrors: [], servers: [server] } as never, { hasUI: true, ui: { notify } } as never);
		return notify.mock.calls[0]?.[0] as string;
	};

	test.each(["not installed.", "not installed!", "not installed?"])(
		"%s is not followed by a second terminator",
		(error) => {
			const message = messageFor(error);
			expect(message).not.toMatch(/[.!?]\./);
			expect(message.endsWith("Run /mcp to fix.")).toBe(true);
		},
	);

	test("an error without a terminator gets one period", () => {
		expect(messageFor("not installed")).toMatch(/not installed\. Run \/mcp to fix\.$/);
	});
});
