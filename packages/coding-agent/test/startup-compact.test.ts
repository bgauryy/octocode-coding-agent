import { beforeAll, describe, expect, test, vi } from "vitest";
import { reportProblems } from "../../mcp/src/report.ts";
import { getWarningRegistry, WarningRegistry } from "../src/core/application/warnings.ts";
import { buildContextView } from "../src/core/discovery/context-view.ts";
import { UIPromptTracker } from "../src/core/features/runner/ui-prompt.ts";
import { startupWarnings } from "../src/modes/interactive/interactive-mode/discovery-rows.ts";
import type { LoadedRowSpec } from "../src/modes/interactive/interactive-mode/loaded-row.ts";
import { StatusStrip } from "../src/modes/interactive/interactive-mode/startup-strip.ts";
import { topActionable, WarningSummary } from "../src/modes/interactive/interactive-mode/warning-summary.ts";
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

	test("one status line, the summary and two actionable entries fit in 11 rows at 120 columns", () => {
		const registry = new WarningRegistry();
		registry.report(
			{ id: "skills:dup", source: "skills", severity: "info", title: "58 duplicate skills skipped", detail: ["a"] },
			1,
		);
		registry.report(
			{
				id: "security:off",
				source: "security",
				severity: "warning",
				title: "47 items off until checked",
				detail: [],
				fix: { command: "/security" },
			},
			2,
		);
		registry.report(
			{
				id: "routing:saved-default",
				source: "routing",
				severity: "warning",
				title: "Saved default x/y not used: no credentials",
				detail: [],
				fix: { command: "/providers" },
			},
			3,
		);
		registry.report(
			{
				id: "mcp:browser",
				source: "mcp",
				severity: "error",
				title: "browser: failed",
				detail: [],
				fix: { command: "/mcp" },
			},
			1,
		);
		const strip = new StatusStrip(
			[row("Context", 1), row("Skills", 17), row("MCP", 4, "broken", "2/4"), row("Model", 1)],
			false,
		);
		const summary = new WarningSummary(false, undefined, registry);
		const lines = text([...strip.render(120), ...summary.render(120)]);
		expect(lines.length).toBeLessThanOrEqual(11);
		expect(lines[0]).toBe("Context ✓ · Skills ✓ 17 · MCP ✗ 2/4 · Model ✓");
		expect(lines[1]).toContain("⚠ 3 warnings · /warnings");
		// The error comes first, then the newest warning; duplicates (info) are not counted or listed.
		expect(lines.slice(2)).toEqual([
			"  ✗ browser: failed · /mcp",
			"  ⚠ Saved default x/y not used: no credentials · /providers",
		]);
		expect(lines.join("\n")).not.toContain("duplicate");
		strip.setExpanded(true);
		expect(strip.render(120)).toEqual([]);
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

	test("startup warning inventory: every source reaches the registry and duplicate wording is demoted", () => {
		const view = {
			groups: [{ id: "skill", entries: [{ state: "shadowed", name: "lint" }] }],
			warnings: [
				{
					text: "41 duplicate skills skipped, kept ~/code/octocode/packages/octocode-mcp/skills (ctrl+o lists)",
					details: ["a"],
				},
				{ text: "1 duplicate skill skipped, kept ~/.agents/skills (ctrl+o lists)", details: ["b"] },
				{ text: "Skill listing over budget", details: [] },
			],
		} as never;
		const parsed = startupWarnings(view, [], []);
		expect(parsed.duplicates).toHaveLength(2);
		expect(parsed.warnings).toHaveLength(1);

		const registry = new WarningRegistry();
		const sources = [
			{
				id: "skills:dup:0",
				source: "skills" as const,
				severity: "info" as const,
				title: parsed.duplicates[0].text,
				detail: [],
			},
			{
				id: "skills:budget",
				source: "skills" as const,
				severity: "warning" as const,
				title: parsed.warnings[0].text,
				detail: [],
			},
			{
				id: "settings:ignored",
				source: "settings" as const,
				severity: "warning" as const,
				title: "Ignored settings key",
				detail: [],
			},
			{
				id: "security:off",
				source: "security" as const,
				severity: "warning" as const,
				title: "29 items off until checked",
				detail: [],
				fix: { command: "/security" },
			},
			{
				id: "crash:last",
				source: "crash" as const,
				severity: "warning" as const,
				title: "Previous session crashed",
				detail: [],
				fix: { command: "/bug" },
			},
			{
				id: "mcp:browser",
				source: "mcp" as const,
				severity: "error" as const,
				title: "browser: failed",
				detail: [],
				fix: { command: "/mcp" },
			},
			{
				id: "routing:saved-default",
				source: "routing" as const,
				severity: "warning" as const,
				title: "Saved default not used",
				detail: [],
				fix: { command: "/providers" },
			},
			{
				id: "terminal:tmux",
				source: "terminal" as const,
				severity: "warning" as const,
				title: "tmux passthrough",
				detail: [],
			},
		];
		for (const entry of sources) registry.report(entry);
		const listed = registry.list();
		expect(listed).toHaveLength(sources.length);
		for (const entry of sources) {
			expect(listed.find((w) => w.id === entry.id)?.title).toBe(entry.title);
		}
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
