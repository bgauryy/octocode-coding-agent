import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import type { InventoryItem } from "../../src/octocode/harness/inventory.ts";
import {
	mcpItemFootprint,
	mcpItemHealth,
	mcpItems,
	type McpServerStatusWithError,
} from "../../src/octocode/harness/mcp-items.ts";
import { overviewLine, overviewRows } from "../../src/octocode/harness/overview.ts";
import { HarnessPicker } from "../../src/octocode/harness/picker.ts";
import {
	HEAVY_SKILL_DESCRIPTION_CHARS,
	mcpPreviewLines,
	skillItemFootprint,
	skillPreviewLines,
} from "../../src/octocode/harness/picker-preview.ts";
import { itemDetailLines, itemRowLine } from "../../src/octocode/harness/picker-rows.ts";
import { loadTheme } from "../../src/theme/theme-loader.ts";
import { initTheme } from "../../src/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { tmp } from "./helpers.ts";

// Style assertions require distinct color codes even when the test runner has NO_COLOR.
const theme = loadTheme("dark", "truecolor");
beforeAll(() => initTheme("dark"));

const server = (name: string, overrides: Partial<McpServerStatusWithError> = {}): McpServerStatusWithError => ({
	name,
	enabled: true,
	state: "connected",
	exposure: "direct",
	toolCount: 4,
	source: "/home/user/.octocode/mcp.json",
	scope: "global",
	...overrides,
});

describe("mcpItems health & error diagnostics", () => {
	it("surfaces warning/error badge and /mcp recovery hint for enabled failed servers", () => {
		const [failed] = mcpItems([server("broken", { state: "failed", toolCount: 0 })], "/home/user");
		expect(failed.on).toBe(true);
		expect(failed.detail).toContain("failed");
		expect(failed.detail).toContain("⚠ failed");
		expect(failed.detail).toContain("/mcp");
		expect(mcpItemHealth(failed)).toMatchObject({ failed: true, needsAuth: false });
	});

	it("sanitizes and surfaces error messages attached to McpServerStatus", () => {
		const [errored] = mcpItems(
			[
				server("crashed", {
					state: "failed",
					toolCount: 0,
					error: "\x1b[31mspawn ENOENT\x1b[0m\n  at /usr/bin/bad-mcp",
				}),
			],
			"/home/user",
		);
		expect(errored.detail).not.toContain("\x1b[");
		expect(errored.detail).not.toContain("\n");
		expect(errored.detail).toContain("⚠ error: spawn ENOENT at /usr/bin/bad-mcp");
		expect(errored.detail).toContain("run /mcp to inspect or restart");
		expect(mcpItemHealth(errored)).toMatchObject({
			failed: true,
			error: "spawn ENOENT at /usr/bin/bad-mcp",
		});
	});

	it("surfaces sign-in hint for enabled needs-auth servers", () => {
		const [auth] = mcpItems([server("github", { state: "needs-auth", toolCount: 0 })], "/home/user");
		expect(auth.detail).toContain("⚠ sign-in required");
		expect(auth.detail).toContain("run /mcp login github");
		expect(mcpItemHealth(auth)).toMatchObject({ failed: false, needsAuth: true });
	});

	it("does not flag disabled servers even when state is failed or error is set", () => {
		const [off] = mcpItems(
			[server("disabled-broken", { enabled: false, state: "failed", toolCount: 0, error: "exit code 1" })],
			"/home/user",
		);
		expect(off.on).toBe(false);
		expect(off.detail).not.toContain("⚠");
		expect(off.detail).not.toContain("exit code 1");
		expect(mcpItemHealth(off)).toMatchObject({ failed: false, needsAuth: false, disconnected: false });
	});

	it("surfaces concise disconnected (lazy) diagnostics only for enabled disconnected servers", () => {
		const [lazy, disabledLazy] = mcpItems(
			[
				server("lazy-srv", { state: "disconnected", toolCount: 0, exposure: "deferred" }),
				server("off-lazy", { enabled: false, state: "disconnected", toolCount: 0, exposure: "deferred" }),
			],
			"/home/user",
		);
		expect(lazy.on).toBe(true);
		expect(lazy.detail).toContain("disconnected (lazy)");
		expect(lazy.detail).toContain("/mcp");
		expect(mcpItemHealth(lazy)).toMatchObject({ failed: false, needsAuth: false, disconnected: true });

		expect(disabledLazy.on).toBe(false);
		expect(disabledLazy.detail).not.toContain("disconnected (lazy)");
		expect(mcpItemHealth(disabledLazy)).toMatchObject({ failed: false, needsAuth: false, disconnected: false });
	});
});

describe("MCP picker rows and preview footprint clarity", () => {
	it("renders error/warning-styled switch and badge on broken enabled MCP rows and healthy styling on ok rows", () => {
		const [ok, broken, auth] = mcpItems(
			[
				server("docs", { state: "connected", toolCount: 14, exposure: "direct" }),
				server("broken", { state: "failed", toolCount: 0, error: "connection refused" }),
				server("github", { state: "needs-auth", toolCount: 0 }),
			],
			"/home/user",
		);
		const okRaw = itemRowLine(ok, { selected: false, scope: "global", expanded: false }, theme);
		const brokenRaw = itemRowLine(broken, { selected: false, scope: "global", expanded: false }, theme);
		const authRaw = itemRowLine(auth, { selected: false, scope: "global", expanded: false }, theme);
		expect(okRaw).toContain(theme.fg("success", "[x]"));
		expect(brokenRaw).toContain(theme.fg("error", "[x]"));
		expect(authRaw).toContain(theme.fg("warning", "[x]"));
		expect(stripAnsi(okRaw)).toContain("[x] docs");
		expect(stripAnsi(brokenRaw)).toContain("[x] broken");
		expect(stripAnsi(brokenRaw)).toContain("⚠ error: connection refused");
		expect(stripAnsi(authRaw)).toContain("[x] github");
		expect(stripAnsi(authRaw)).toContain("run /mcp login github");
	});

	it("distinguishes direct always-in-prompt tools from deferred/onDemand zero-prefix-cost tools in preview", () => {
		const [direct, deferred, onDemand, hidden] = mcpItems(
			[
				server("octocode", { toolCount: 14, exposure: "direct" }),
				server("tracker", { toolCount: 6, exposure: "deferred" }),
				server("browser", { toolCount: 8, exposure: "onDemand" }),
				server("secret", { toolCount: 0, exposure: "hidden" }),
			],
			"/home/user",
		);
		expect(mcpItemFootprint(direct)).toEqual({ toolCount: 14, exposure: "direct" });
		expect(mcpItemFootprint(deferred)).toEqual({ toolCount: 6, exposure: "deferred" });
		expect(mcpPreviewLines(direct)).toContain("Footprint: 14 direct tools (always in prompt)");
		expect(mcpPreviewLines(deferred)).toContain("Footprint: 6 deferred tools (zero prefix cost; loaded on demand)");
		expect(mcpPreviewLines(onDemand)).toContain("Footprint: 8 on-demand tools (zero prefix cost)");
		expect(mcpPreviewLines(hidden)).toContain("Footprint: hidden (0 tools in prompt)");
	});

	it("shows sanitized error reason and actionable hint in the top lines of itemDetailLines (visible in picker footer)", () => {
		const [broken] = mcpItems(
			[server("broken", { state: "failed", toolCount: 0, exposure: "direct", error: "ECONNREFUSED 127.0.0.1:9999" })],
			"/home/user",
		);
		const lines = itemDetailLines(broken, "global", "~/settings.json", 100, true);
		expect(lines[0]).toContain("broken · switch on · ⚠ error");
		expect(lines[1]).toContain("Error: ECONNREFUSED 127.0.0.1:9999");
		expect(lines[1]).toContain("/mcp");
		expect(lines.some((line) => line.includes("Footprint: 0 direct tools (always in prompt)"))).toBe(true);
	});
	it("renders distinct muted styling and reconnect preview for disconnected MCP servers", () => {
		const [lazy] = mcpItems(
			[server("lazy-srv", { state: "disconnected", toolCount: 0, exposure: "deferred" })],
			"/home/user",
		);
		const raw = itemRowLine(lazy, { selected: false, scope: "global", expanded: false }, theme);
		expect(raw).toContain(theme.fg("muted", "[x]"));
		expect(raw).not.toContain(theme.fg("success", "[x]"));
		expect(stripAnsi(raw)).toContain("[x] lazy-srv");
		expect(stripAnsi(raw)).toContain("disconnected (lazy)");

		const preview = mcpPreviewLines(lazy);
		expect(preview).toContain("Disconnected — reconnects on use or run /mcp");
		const details = itemDetailLines(lazy, "global", "~/settings.json", 100, true);
		expect(details[0]).toContain("lazy-srv · switch on · disconnected (lazy)");
		expect(details[1]).toContain("Disconnected — reconnects on use or run /mcp");
	});
});

describe("/harness overview MCP failure count and direct/deferred tool footprint", () => {
	it("summarizes failed and disconnected servers and direct vs deferred active MCP tools in overviewRows and HarnessPicker", () => {
		const items = mcpItems(
			[
				server("core-mcp", { state: "connected", toolCount: 10, exposure: "direct" }),
				server("extra-mcp", { state: "connected", toolCount: 4, exposure: "direct" }),
				server("lazy-mcp", { state: "connected", toolCount: 6, exposure: "deferred" }),
				server("idle-mcp", { state: "disconnected", toolCount: 0, exposure: "deferred" }),
				server("broken-mcp", { state: "failed", toolCount: 0, exposure: "direct", error: "spawn ENOENT" }),
				server("off-mcp", { enabled: false, state: "failed", toolCount: 9, exposure: "direct", error: "ignored" }),
				server("held-mcp", { state: "not checked", toolCount: 5, exposure: "direct" }),
			],
			"/home/user",
		);
		const mcpRow = overviewRows(items).find((row) => row.section === "mcp")!;
		expect(mcpRow).toMatchObject({
			on: 6,
			off: 1,
			failed: 1,
			disconnected: 1,
			directTools: 14,
			deferredTools: 6,
		});
		const renderedOverview = stripAnsi(overviewLine(mcpRow, false, theme));
		expect(renderedOverview).toContain("6 on · 1 off");
		expect(renderedOverview).toContain("⚠ 1 failed");
		expect(renderedOverview).toContain("1 disconnected");
		expect(renderedOverview).toContain("14 direct tools in prompt");
		expect(renderedOverview).toContain("6 deferred");

		const picker = new HarnessPicker(
			{
				items,
				apply: vi.fn(() => "Saved"),
				paths: { global: "~/settings.json", project: ".octocode/settings.json" },
				height: 24,
				done: vi.fn(),
				requestRender: vi.fn(),
				section: "mcp",
			},
			theme,
			new KeybindingsManager(),
		);
		// Move selection down to broken-mcp so the inline footer preview displays its diagnostics.
		picker.handleInput("\x1b[B");
		picker.handleInput("\x1b[B");
		picker.handleInput("\x1b[B");
		picker.handleInput("\x1b[B");
		const out = stripAnsi(picker.render(100).join("\n"));
		expect(out).toContain("broken-mcp · switch on · ⚠ error");
		expect(out).toContain("Error: spawn ENOENT — run /mcp to inspect or restart");
	});
});

describe("skill inventory footprint and unloaded workspace skills", () => {
	function writeSkillItem(
		dir: string,
		name: string,
		description: string,
		options: { on: boolean; scope: "user" | "project" },
	): InventoryItem {
		const file = path.join(dir, name, "SKILL.md");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\nBody content.\n`);
		return {
			id: `skill:${file}`,
			name,
			host: "skills",
			kind: "skill",
			depth: 0,
			label: name,
			on: options.on,
			detail: `${options.scope === "project" ? "Project" : "User"} · ${file}`,
			...(options.scope === "project" ? { project: true as const } : {}),
			resource: {
				path: file,
				enabled: options.on,
				metadata: { source: "auto", scope: options.scope, origin: "top-level", baseDir: dir },
				resourceType: "skills",
				displayName: name,
				groupKey: `top-level:${options.scope}:auto:${dir}`,
				subgroupKey: "skills",
			},
		};
	}

	it("surfaces description footprint, heavy description badge, on-demand body note, and unloaded workspace skills", () => {
		const dir = tmp();
		const concise = writeSkillItem(dir, "concise-skill", "Short focused description.", { on: true, scope: "user" });
		const heavyDesc = "x".repeat(HEAVY_SKILL_DESCRIPTION_CHARS + 40);
		const heavy = writeSkillItem(dir, "heavy-skill", heavyDesc, { on: true, scope: "user" });
		const workspaceOff = writeSkillItem(dir, "repo-helper", "Workspace helper for local workflows.", {
			on: false,
			scope: "project",
		});
		const workspaceOn = writeSkillItem(dir, "repo-active", "Enabled workspace skill.", {
			on: true,
			scope: "project",
		});

		expect(skillItemFootprint(concise)).toMatchObject({
			descriptionChars: 26,
			approxTokens: 7,
			heavy: false,
			workspace: false,
			unloadedWorkspace: false,
		});
		expect(skillItemFootprint(heavy)).toMatchObject({
			descriptionChars: HEAVY_SKILL_DESCRIPTION_CHARS + 40,
			approxTokens: 50,
			heavy: true,
			workspace: false,
			unloadedWorkspace: false,
		});
		expect(skillItemFootprint(workspaceOff)).toMatchObject({
			heavy: false,
			workspace: true,
			unloadedWorkspace: true,
		});
		expect(skillItemFootprint(workspaceOn)).toMatchObject({
			heavy: false,
			workspace: true,
			unloadedWorkspace: false,
		});

		// Preview lines
		expect(skillPreviewLines(concise)[0]).toContain("26 chars (~7 tok)");
		expect(skillPreviewLines(concise)[0]).toContain("on-demand body");
		expect(skillPreviewLines(heavy)[0]).toContain("heavy description");
		expect(skillPreviewLines(heavy)[0]).toContain("on-demand body");
		expect(skillPreviewLines(workspaceOff)[0]).toContain("Workspace skill (off)");

		// Picker rows and detail lines
		const heavyRow = itemRowLine(heavy, { selected: false, scope: "global", expanded: false }, theme);
		expect(stripAnsi(heavyRow)).toContain("⚠ heavy description (~50 tok)");
		expect(heavyRow).toContain(theme.fg("warning", " · ⚠ heavy description (~50 tok)"));

		const wsOffRow = itemRowLine(workspaceOff, { selected: false, scope: "project", expanded: false }, theme);
		expect(stripAnsi(wsOffRow)).toContain("workspace (off)");
		expect(wsOffRow).toContain(theme.fg("accent", " · workspace (off)"));

		const wsOffDetails = itemDetailLines(workspaceOff, "project", ".octocode/settings.json", 100, false);
		expect(wsOffDetails[0]).toContain("repo-helper · switch off · workspace (off)");
		expect(wsOffDetails[1]).toContain("Workspace skill (off)");

		const heavyDetails = itemDetailLines(heavy, "global", "~/settings.json", 100, false);
		expect(heavyDetails[0]).toContain("heavy-skill · switch on · ⚠ heavy description");
		expect(heavyDetails[1]).toContain("heavy description");

		// Overview summary
		const skillsRow = overviewRows([concise, heavy, workspaceOff, workspaceOn]).find(
			(row) => row.section === "skills",
		)!;
		expect(skillsRow).toMatchObject({
			on: 3,
			off: 1,
			unloadedWorkspaceSkills: 1,
			heavySkills: 1,
			skillListingTokens: 7 + 50 + 6,
		});
		const rendered = stripAnsi(overviewLine(skillsRow, false, theme));
		expect(rendered).toContain("3 on · 1 off");
		expect(rendered).toContain("⚠ 1 heavy desc");
		expect(rendered).toContain("1 workspace off");
		expect(rendered).toContain("~63 listing tok");
	});
});
