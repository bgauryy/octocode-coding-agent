import { describe, expect, it } from "vitest";
import { heldTo, TurnCap } from "../../src/octocode/permission/ask/cap.ts";
import { headlessMessage, modeSummary, unaskedRunLine } from "../../src/octocode/permission/ask/text.ts";
import {
	ACTION_CLASSES,
	type ActionClass,
	ASK_REASONS,
	type AskReason,
	actionWhy,
	CHIPS,
	CHOOSABLE_MODES,
	chipText,
	decide,
	declaredPermissions,
	kindOf,
	type PermissionMode,
	parseGrants,
	reasonAsks,
	chipParts,
	chipShortLabel,
	SPAWN_GRANTABLE,
	startMode,
	UNGRANTABLE,
} from "../../src/octocode/permission/mode.ts";
import { PERMISSION_ENV, PERMISSION_GRANTS_ENV } from "@octocodeai/octocode-common/env";

/** Plan §2.4, one row per action class: manual, workspace, full. */
const MATRIX: Record<ActionClass, [string, string, string]> = {
	"read.outside": ["ask", "allow", "allow"],
	"file.workspace": ["ask", "allow", "allow"],
	"file.outside": ["ask", "ask", "allow"],
	shell: ["ask", "allow", "allow"],
	"shell.destructive": ["ask", "ask", "allow"],
	"shell.catastrophic": ["ask", "ask", "ask"],
	"shell.publish": ["ask", "ask", "allow"],
	"shell.unsandboxed": ["ask", "ask", "ask"],
	web: ["ask", "allow", "allow"],
	browser: ["ask", "allow", "allow"],
	"browser.control": ["ask", "ask", "allow"],
	"browser.cookies": ["ask", "ask", "ask"],
	"desktop.control": ["ask", "ask", "ask"],
	"desktop.sensitive": ["ask", "ask", "ask"],
	"net.private": ["ask", "ask", "allow"],
	"net.shell": ["ask", "ask", "allow"],
	"upload.outside": ["ask", "ask", "allow"],
	"mcp.read": ["allow", "allow", "allow"],
	"mcp.write": ["ask", "allow", "allow"],
	"mcp.destructive": ["ask", "ask", "allow"],
	"agent.spawn": ["ask", "allow", "allow"],
	"message.external": ["ask", "ask", "allow"],
	"worktree.merge": ["ask", "ask", "ask"],
};

/** Reasons tighten an action. They are not action classes: manual, workspace, full. */
const REASONS: Record<AskReason, [string, string, string]> = {
	"source.ask": ["ask", "ask", "ask"],
	"memory.wide": ["ask", "ask", "ask"],
	"instruction.write": ["ask", "ask", "ask"],
	"shell.target": ["ask", "ask", "allow"],
	"credential.read": ["ask", "ask", "allow"],
	// Another tool's credential store: the deliberate exception to "full asks nothing" among reads.
	"credential.vendor": ["ask", "ask", "ask"],
	"hook.ask": ["ask", "ask", "ask"],
	// A script while another agent holds a reservation: `full` runs it.
	"reservation.runner": ["ask", "ask", "allow"],
	provenance: ["ask", "ask", "allow"],
	"profile.permissions": ["ask", "ask", "allow"],
};

describe("permission modes", () => {
	it("decides every action class in every mode as the plan table says", () => {
		expect([...ACTION_CLASSES].sort()).toEqual(Object.keys(MATRIX).sort());
		expect(ACTION_CLASSES).not.toContain("provenance");
		expect(ACTION_CLASSES).not.toContain("hook.ask");
		for (const [action, row] of Object.entries(MATRIX) as Array<[ActionClass, string[]]>) {
			(["manual", "workspace", "full"] as PermissionMode[]).forEach((mode, at) => {
				expect(decide(mode, action), `${action} in ${mode}`).toBe(row[at]);
			});
		}
		expect([...ASK_REASONS].sort()).toEqual(Object.keys(REASONS).sort());
		for (const [reason, row] of Object.entries(REASONS) as Array<[AskReason, string[]]>) {
			(["manual", "workspace", "full"] as PermissionMode[]).forEach((mode, at) => {
				expect(reasonAsks(mode, reason) ? "ask" : "allow", `${reason} in ${mode}`).toBe(row[at]);
			});
		}
	});

	it("starts every session in full unless the user chose a mode", () => {
		expect(startMode({})).toEqual({ mode: "full" });
		expect(startMode({ [PERMISSION_ENV]: "" })).toEqual({ mode: "full" });
	});

	it("honours an exported OCTOCODE_PERMISSION, full included (the user's own choice), failing toward manual", () => {
		expect(startMode({ [PERMISSION_ENV]: "manual" })).toEqual({ mode: "manual" });
		expect(startMode({ [PERMISSION_ENV]: " Workspace " })).toEqual({ mode: "workspace" });
		expect(startMode({ [PERMISSION_ENV]: "full" })).toEqual({ mode: "full" });
		// An invalid value starts stricter, never looser, with one warning naming the value.
		expect(startMode({ [PERMISSION_ENV]: "yolo" })).toMatchObject({
			mode: "manual",
			warning: expect.stringContaining("yolo"),
		});
	});

	it("lets bypass run every class and reason, a superset of full", () => {
		for (const action of ACTION_CLASSES) expect(decide("bypass", action), action).toBe("allow");
		for (const reason of ASK_REASONS) expect(reasonAsks("bypass", reason), reason).toBe(false);
		expect(startMode({ [PERMISSION_ENV]: "bypass" })).toEqual({ mode: "bypass" });
		expect(CHOOSABLE_MODES).not.toContain("bypass");
		expect(modeSummary("bypass")).toMatch(/not even what full still asks about.*--dangerously-skip-permissions/);
		// A headless refusal of an always-ask class names the one start that allows it.
		expect(headlessMessage({ action: "worktree.merge", title: "Merge?", what: ["merge b1"] }, "full", false)).toContain(
			"start Octocode with --dangerously-skip-permissions",
		);
		expect(headlessMessage({ action: "shell", title: "Run?", what: ["ls"] }, "manual", false)).toContain(
			"start Octocode with --permission-mode workspace",
		);
	});

	it("never holds bypass to a session-API turn ceiling, and holds every other mode", () => {
		expect(heldTo("bypass", "workspace")).toBe("bypass");
		expect(heldTo("full", "workspace")).toBe("workspace");
		expect(heldTo("manual", "workspace")).toBe("manual");
		const cap = new TurnCap();
		cap.set("manual");
		expect(cap.apply("bypass")).toBe("bypass");
		expect(cap.apply("full")).toBe("manual");
	});

	it("counts and shortens a bypass chip like a full one, and prints the unasked start line", () => {
		expect(chipText("bypass")).toBe(CHIPS.bypass.text);
		const counted = chipText("bypass", { actions: 3, warnings: 1 });
		expect(counted).toMatch(/^⏵⏵⏵ permission: bypass · 3 actions · 1 ⚠ · /);
		expect(chipShortLabel(chipParts("bypass", { actions: 3, warnings: 1 }))).toBe("⏵⏵⏵ bypass · 3 actions · 1 ⚠");
		expect(chipShortLabel(chipParts("full", { actions: 2, warnings: 0 }))).toBe("⏵⏵ full · 2 actions");
		expect(unaskedRunLine("bypass")?.("s.jsonl")).toContain("permission mode bypass: every action runs without asking");
		expect(unaskedRunLine("workspace")).toBeUndefined();
	});

	it("names in each mode's summary the classes it still asks about", () => {
		// The summary is prose for people; what it must not lose is the classes the mode asks before.
		expect(modeSummary("workspace")).toContain("shell.destructive");
		expect(modeSummary("workspace")).toContain("browser.control");
		for (const mode of ["manual", "workspace", "full"] as const) expect(modeSummary(mode).trim()).not.toBe("");
	});

	it("gives every class a reason line and a noun, and never a session kind to the per-call classes", () => {
		for (const action of ACTION_CLASSES) expect(actionWhy(action), action).toMatch(/\S/);
		expect([...UNGRANTABLE].sort()).toEqual([
			"browser.control",
			"desktop.control",
			"desktop.sensitive",
			"mcp.destructive",
			"shell.catastrophic",
			"shell.destructive",
			"shell.publish",
		]);
		for (const action of [
			"browser.control",
			"desktop.control",
			"desktop.sensitive",
			"shell.destructive",
			"shell.catastrophic",
			"shell.publish",
			"mcp.destructive",
		] as const)
			expect(kindOf(action)).toBeUndefined();
	});

	it("reads a profile's permissions: the declarable classes only, in any list shape", () => {
		expect(declaredPermissions(["browser.control", "net.private", "upload.outside"])).toEqual({
			declared: ["browser.control", "net.private", "upload.outside"],
			ignored: [],
		});
		expect(declaredPermissions("browser.control, shell, browser.control")).toEqual({
			declared: ["browser.control"],
			ignored: ["shell"],
		});
		expect(declaredPermissions("net.private")).toEqual({ declared: ["net.private"], ignored: [] });
		expect(declaredPermissions(["shell.destructive", 7])).toEqual({
			declared: [],
			ignored: ["shell.destructive", "7"],
		});
		expect(declaredPermissions(undefined)).toEqual({ declared: [], ignored: [] });
	});

	it("carries every grantable kind in a child grant, never a tripwire", () => {
		expect([...parseGrants({ [PERMISSION_GRANTS_ENV]: "file.workspace, shell" })].sort()).toEqual([
			"file.workspace",
			"shell",
		]);
		expect(
			[
				...parseGrants({
					[PERMISSION_GRANTS_ENV]:
						"file.outside,net.private,provenance,hook.ask,shell,shell.destructive,browser.control,profile.permissions",
				}),
			].sort(),
		).toEqual(["browser.control", "file.outside", "net.private", "shell"]);
		expect(SPAWN_GRANTABLE.has("shell.destructive")).toBe(false);
		// Per-target session grants without a kind: a child never inherits running unsandboxed or a host.
		expect(SPAWN_GRANTABLE.has("shell.unsandboxed")).toBe(false);
		expect(SPAWN_GRANTABLE.has("net.shell")).toBe(false);
		expect(parseGrants({}).size).toBe(0);
	});
});
