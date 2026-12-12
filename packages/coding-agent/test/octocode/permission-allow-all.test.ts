import { describe, expect, it } from "vitest";
import { PERMISSION_RELAY_ENV } from "@octocodeai/octocode-common/env";
import type { Question } from "@octocodeai/octocode-contracts";
import { permissionAnswer } from "../../src/octocode/ask/decode.ts";
import { Permission } from "../../src/octocode/permission/ask.ts";
import { ALLOW_ALL, allowsAll } from "../../src/octocode/permission/ask/text.ts";
import { PERMISSION_ID } from "../../src/octocode/permission/mode.ts";
import type { PermissionRequest } from "../../src/octocode/permission/request.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * A session the user narrowed to manual with /permissions (no exported start mode), whose dialog answers are scripted
 * and whose choices are recorded. An `env` exporting a start mode starts there instead.
 */
function session(answers: Array<string | undefined>, env: NodeJS.ProcessEnv = {}) {
	const fake = fakeHost();
	const permission = new Permission({ api: fake.api, env, isSubagent: false });
	const asked: string[][] = [];
	const ctx = Object.assign(fakeCtx({ cwd: tmp() }), { isProjectTrusted: () => false });
	Object.assign(ctx.ui, {
		select: async (_title: string, choices: string[]) => {
			asked.push(choices);
			return answers.shift();
		},
	});
	permission.start(ctx);
	if (env.OCTOCODE_PERMISSION === undefined) permission.setMode("manual", ctx);
	return { permission, ctx, asked, fake, env };
}

const shell = (command: string): PermissionRequest => ({
	action: "shell",
	title: "Run this command?",
	what: [command],
});
const offersAll = (choices: readonly string[]): boolean => choices.includes(ALLOW_ALL);

describe("Allow all for this session", () => {
	it("decodes the allow_all role, and only on an approval question", () => {
		const approval: Question = {
			id: "permission",
			type: "approval",
			question: "Run it?",
			options: [
				{ id: "a", label: ALLOW_ALL, role: "allow_all" },
				{ id: "d", label: "Deny", role: "deny" },
			],
		};
		expect(permissionAnswer(approval, { id: "permission", picks: ["a"] })).toBe("all");
		expect(permissionAnswer(approval, { id: "permission", cancelled: "declined" })).toBeUndefined();
		expect(permissionAnswer({ ...approval, type: "choice" }, { id: "permission", picks: ["a"] })).toBeUndefined();
	});

	it("allows the call, widens the session to full through the mode change, and records it in the log", async () => {
		const { permission, ctx, asked, fake } = session([ALLOW_ALL]);
		expect(await permission.check(ctx, shell("npm test"))).toEqual({ allowed: true, via: "user", lasts: "session" });
		expect(asked[0]).toEqual([
			"Allow once",
			"Allow all shell commands for this session",
			ALLOW_ALL,
			"Deny",
			"Deny and tell the agent why…",
		]);
		expect(permission.mode).toBe("full");
		// Later calls of any kind full allows run without a dialog.
		expect(await permission.check(ctx, { action: "web", title: "Fetch?", what: ["https://example.com"] })).toEqual({
			allowed: true,
			via: "mode",
			lasts: "call",
		});
		expect(asked).toHaveLength(1);
		permission.flushAudit();
		const audit = fake.entries.filter((entry) => entry.customType === PERMISSION_ID).map((entry) => entry.data);
		expect(audit).toContainEqual(expect.objectContaining({ action: "mode", what: ["manual → full"], via: "user" }));
		expect(audit).toContainEqual(
			expect.objectContaining({
				action: "shell",
				via: "user",
				note: expect.stringContaining("allowed all for this session"),
			}),
		);
		// The footer chip and the user's notice say full.
		expect(
			(ctx.ui as unknown as { notes: Array<{ message: string }> }).notes.map((note) => note.message),
		).toContainEqual(expect.stringMatching(/^Permission mode: full/));
	});

	it("is undone by /permissions, which narrows back and clears grants as any mode change does", async () => {
		const { permission, ctx } = session([ALLOW_ALL]);
		await permission.check(ctx, shell("npm test"));
		expect(await permission.chooseMode("manual", ctx)).toBe(true);
		expect(permission.mode).toBe("manual");
	});

	it("is never offered under an exported start mode below full, which bounds the session", async () => {
		const { permission, ctx, asked } = session(["Allow once"], { OCTOCODE_PERMISSION: "manual" });
		expect(await permission.check(ctx, shell("npm test"))).toMatchObject({ allowed: true });
		expect(offersAll(asked[0] ?? [])).toBe(false);
		expect(permission.mode).toBe("manual");
	});

	it("is never offered where full would still ask, nor in full itself", async () => {
		const { permission, ctx, asked } = session([undefined, undefined, undefined, undefined, undefined]);
		await permission.check(ctx, { action: "browser.cookies", title: "Use cookies?", what: ["example.com"] });
		await permission.check(ctx, { action: "shell", reasons: ["hook.ask"], title: "Run it?", what: ["rm build"] });
		await permission.check(ctx, {
			action: "shell",
			reasons: ["credential.vendor"],
			title: "Read it?",
			what: ["~/.aws"],
		});
		await permission.check(ctx, { ...shell("x"), asMode: "manual" });
		// Full runs it, but no session grant may cover it: a one-off confirm never widens the session.
		await permission.check(ctx, { action: "shell.destructive", title: "Wipe it?", what: ["rm -rf build"] });
		expect(asked).toHaveLength(5);
		for (const choices of asked) expect(offersAll(choices)).toBe(false);
		expect(permission.mode).toBe("manual");
		expect(allowsAll(shell("x"), "full", true)).toBe(false);
		expect(allowsAll(shell("x"), "bypass", true)).toBe(false);
		expect(allowsAll(shell("x"), "workspace", true)).toBe(true);
	});

	it("is not offered while a turn cap holds the session, nor in a subagent's relayed dialog", async () => {
		const { permission, ctx, asked } = session([undefined]);
		permission.turnCap.set("manual");
		await permission.check(ctx, shell("npm test"));
		expect(offersAll(asked[0])).toBe(false);

		const child = new Permission({
			api: fakeHost().api,
			env: { OCTOCODE_PERMISSION: "manual", [PERMISSION_RELAY_ENV]: "1" },
			isSubagent: true,
		});
		const childAsked: string[][] = [];
		const childCtx = Object.assign(fakeCtx({ cwd: tmp() }), { isProjectTrusted: () => false });
		Object.assign(childCtx.ui, {
			select: async (_title: string, choices: string[]) => {
				childAsked.push(choices);
				return undefined;
			},
		});
		child.start(childCtx);
		await child.check(childCtx, shell("npm test"));
		expect(childAsked).toHaveLength(1);
		expect(offersAll(childAsked[0])).toBe(false);
		expect(child.mode).toBe("manual");
	});

	it("refuses an all answer the dialog did not offer, and widens nothing", async () => {
		const { permission, ctx } = session([]);
		const verdict = await permission.check(
			ctx,
			{ action: "browser.cookies", title: "Use cookies?", what: ["example.com"] },
			async () => "all",
		);
		expect(verdict).toMatchObject({ allowed: false, via: "cancelled" });
		expect(permission.mode).toBe("manual");
	});
});
