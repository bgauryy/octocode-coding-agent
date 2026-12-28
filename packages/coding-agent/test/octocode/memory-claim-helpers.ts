import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { openBacklog } from "../../src/octocode/backlog/context.ts";
import { registerMemory } from "../../src/octocode/memory/register.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx, fakeHost, fakePermission } from "./fake-host.ts";

/** Recall for a claimed backlog item: a workspace on disk, a registered memory feature and a claim to fire. */

export interface ClaimWorkspace {
	root: string;
	cwd: string;
}

/** A temporary workspace with `src/footer.ts` and an isolated home and database; undo with `dropClaimWorkspace`. */
export function claimWorkspace(prefix = "octo-claim-"): ClaimWorkspace {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const cwd = path.join(root, "repo");
	fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
	fs.writeFileSync(path.join(cwd, "src", "footer.ts"), "export const x = 1;\n");
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", "");
	vi.stubEnv("OCTOCODE_MEMORY_AUTO", "");
	return { root, cwd };
}

export function dropClaimWorkspace(workspace: ClaimWorkspace): void {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
	fs.rmSync(workspace.root, { recursive: true, force: true });
}

export interface ClaimSetup {
	isSubagent?: boolean;
	recall?: "off" | "main" | "all";
	env?: Record<string, string>;
	/** Added to the ctx before the feature sees it (a model, a window). */
	ctx?: Record<string, unknown>;
}

export function claimSetup(cwd: string, { isSubagent = false, recall, env, ctx: extra }: ClaimSetup = {}) {
	const fake = fakeHost();
	// One object the feature reads at each use: a test may change it later.
	const liveEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
	if (recall) Object.assign(fake.api.settings, { get: () => ({ memory: { recall } }) });
	registerMemory(fake.api, {
		commands: new Subcommands(),
		isSubagent,
		permission: fakePermission(),
		...(env ? { env: liveEnv } : {}),
	});
	const ctx = fakeCtx({ cwd, hasUI: true, mode: "rpc", ...extra });
	const branch: unknown[] = [];
	Object.assign(ctx, { isProjectTrusted: () => true });
	Object.assign(ctx.sessionManager, { getBranch: () => branch });
	const result = (toolName: string, input: Record<string, unknown>, extraEvent: Record<string, unknown> = {}) =>
		fake.fire(
			"tool_result",
			{ toolName, input, content: [{ type: "text", text: "ok" }], details: {}, isError: false, ...extraEvent },
			ctx,
		) as Promise<any>;
	return {
		fake,
		env: liveEnv,
		ctx,
		branch,
		result,
		claim: (id: string, extraEvent: Record<string, unknown> = {}) => result("backlog", { op: "claim", id }, extraEvent),
		start: (prompt: string) =>
			fake.fire(
				"before_agent_start",
				{ systemPromptOptions: { sections: {}, contextFiles: [] }, prompt, messageType: "user" },
				ctx,
			) as Promise<any>,
	};
}

export type ClaimHarness = ReturnType<typeof claimSetup>;

export const textOf = (result: { content: Array<{ text?: string }> }) =>
	result.content.map((part) => part.text).join("\n");

/** An ongoing item held by the session of `ctx`; returns its ref. */
export function addItem(ctx: ClaimHarness["ctx"], item: { title: string; goal: string } & Record<string, unknown>) {
	const { store } = openBacklog(ctx, { isSubagent: false });
	const added = store.add({ createdBy: "t", ...item });
	store.update(
		added.ref,
		{ state: "ongoing", why: "because" },
		{ id: ctx.sessionManager.getSessionId(), surface: "tool" },
	);
	return added.ref;
}

/** A note about `source`, with its anchor saved. */
export function anchoredNote(cwd: string, title: string, source: string) {
	const store = memoryStore(cwd);
	const { memory } = store.set({ title, author: "agent" }, Date.now(), undefined, [source]);
	store.finalizeSources(memory);
	return memory.id;
}

/** A child started with item `ref` held by the session of `parent`. */
export function claimChild(cwd: string, parent: ClaimHarness["ctx"], ref: string, recall?: "main" | "all") {
	return claimSetup(cwd, {
		isSubagent: true,
		...(recall ? { recall } : {}),
		env: { OCTOCODE_BACKLOG_ITEM: ref, OCTOCODE_PARENT_SESSION: parent.sessionManager.getSessionId() },
	});
}
