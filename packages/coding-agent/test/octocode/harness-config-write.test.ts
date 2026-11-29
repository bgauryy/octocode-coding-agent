import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfiguration } from "../../src/configuration/index.ts";
import type { ConfigContext } from "../../src/configuration/types.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { effectiveHarness } from "../../src/octocode/harness-config/layers.ts";
import { resolveAgents } from "../../src/octocode/harness-agents/resolve.ts";

let root: string;
const workspaceFile = () => path.join(root, "work", ".octocode", "harness.json");
const globalFile = () => path.join(root, "agent", "harness.json");
const ctx = (trusted = true): ConfigContext => ({
	cwd: path.join(root, "work"),
	agentDir: path.join(root, "agent"),
	home: root,
	projectTrusted: trusted,
	settings: SettingsManager.inMemory(),
});
const doc = (agents: Record<string, unknown>) => JSON.stringify({ version: 1, agents });
const put = (file: string, text: string) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
};

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-write-"));
	fs.mkdirSync(path.join(root, "work"), { recursive: true });
	vi.stubEnv("OCTOCODE_OFFLINE", "1");
});
afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("harness document writes", () => {
	it("previews scope, revision, semantic diff, affected agents and hashes without writing", async () => {
		const preview = await createConfiguration(ctx()).preview({
			verb: "disable",
			id: "agent:reviewer",
			scope: "project",
		});
		expect(preview.status).toBe("preview");
		if (preview.status !== "preview") return;
		expect(preview).toMatchObject({ scope: "project", baseRevision: "absent", affectedAgents: ["reviewer"] });
		expect(preview.changes).toEqual([{ path: "agents.reviewer.enabled", before: undefined, after: false }]);
		expect(preview.hashes.before).not.toBe(preview.hashes.after);
		expect(fs.existsSync(workspaceFile())).toBe(false);
	});

	it("writes the previewed change atomically and keeps unrelated fields", async () => {
		put(workspaceFile(), doc({ other: { enabled: false } }));
		const catalog = createConfiguration(ctx());
		const op = { verb: "disable", id: "agent:reviewer", scope: "project" } as const;
		const preview = await catalog.preview(op);
		if (preview.status !== "preview") throw new Error("expected preview");
		const result = await catalog.apply({ ...op, baseRevision: preview.baseRevision });
		expect(result.status).toBe("applied");
		expect(JSON.parse(fs.readFileSync(workspaceFile(), "utf8")).agents).toEqual({
			other: { enabled: false },
			reviewer: { enabled: false },
		});
		expect(fs.readdirSync(path.dirname(workspaceFile())).filter((name) => name !== "harness.json")).toEqual([]);
	});

	it("rejects a stale preview and leaves the file as the other writer left it", async () => {
		put(workspaceFile(), doc({}));
		const catalog = createConfiguration(ctx());
		const op = { verb: "disable", id: "agent:reviewer", scope: "project" } as const;
		const preview = await catalog.preview(op);
		if (preview.status !== "preview") throw new Error("expected preview");
		const theirs = doc({ planner: { enabled: false } });
		put(workspaceFile(), theirs);
		const result = await catalog.apply({ ...op, baseRevision: preview.baseRevision });
		expect(result).toMatchObject({ status: "refused" });
		expect((result as { reason: string }).reason).toMatch(/changed since the preview/i);
		expect(fs.readFileSync(workspaceFile(), "utf8")).toBe(theirs);
	});

	it("refuses to write over a malformed file and keeps its content", async () => {
		put(workspaceFile(), "{ not json");
		const catalog = createConfiguration(ctx());
		const result = await catalog.apply({ verb: "disable", id: "agent:reviewer", scope: "project" });
		expect(result.status).toBe("refused");
		expect((result as { reason: string }).reason).toMatch(/malformed|invalid/i);
		expect(fs.readFileSync(workspaceFile(), "utf8")).toBe("{ not json");
		expect((await catalog.preview({ verb: "disable", id: "agent:reviewer", scope: "project" })).status).toBe("refused");
	});

	it("refuses a file that fails the schema, and a document that tries to grant approval or trust", async () => {
		put(workspaceFile(), JSON.stringify({ version: 1, agents: {}, permissions: { approve: true } }));
		const catalog = createConfiguration(ctx());
		expect((await catalog.apply({ verb: "disable", id: "agent:reviewer", scope: "project" })).status).toBe("refused");
		fs.rmSync(workspaceFile());
		const grant = await catalog.apply({
			verb: "set",
			id: "agent:reviewer",
			scope: "project",
			value: { enabled: true, trusted: true, approval: "auto" },
		});
		expect(grant.status).toBe("refused");
		expect(fs.existsSync(workspaceFile())).toBe(false);
		put(workspaceFile(), JSON.stringify({ version: 1, trusted: true }));
		expect(() => effectiveHarness(ctx())).not.toThrow();
		expect(effectiveHarness(ctx()).agents).toEqual(effectiveHarness(ctx(false)).agents);
	});

	it("resolves run > workspace > global > built-in per field", () => {
		put(globalFile(), doc({ reviewer: { enabled: false }, planner: { enabled: false } }));
		put(workspaceFile(), doc({ planner: { enabled: true } }));
		const effective = effectiveHarness(ctx());
		expect(effective.agents.reviewer.enabled).toBe(false);
		expect(effective.agents.planner.enabled).toBe(true);
		const run = effectiveHarness(ctx(), { version: 1, agents: { reviewer: { enabled: true } } });
		expect(run.agents.reviewer.enabled).toBe(true);
		expect(resolveAgents(ctx()).find((agent) => agent.id === "reviewer")?.enabled).toBe(false);
	});

	it("an untrusted folder's workspace document is ignored", () => {
		put(workspaceFile(), doc({ reviewer: { enabled: false } }));
		expect(effectiveHarness(ctx(false)).agents.reviewer?.enabled).not.toBe(false);
		expect(effectiveHarness(ctx(true)).agents.reviewer.enabled).toBe(false);
	});

	it("keeps workspaces isolated from each other and from global", async () => {
		const other = path.join(root, "other");
		fs.mkdirSync(other);
		await createConfiguration(ctx()).apply({ verb: "disable", id: "agent:reviewer", scope: "project" });
		expect(fs.existsSync(path.join(other, ".octocode", "harness.json"))).toBe(false);
		expect(fs.existsSync(globalFile())).toBe(false);
		expect(effectiveHarness({ ...ctx(), cwd: other }).agents.reviewer?.enabled).not.toBe(false);
	});

	it("writes global scope to the agent dir and replaces arrays whole", async () => {
		const result = await createConfiguration(ctx()).apply({
			verb: "set",
			id: "harness-config:toolSets.leanFloor",
			scope: "global",
			value: ["read"],
		});
		expect(result.status).toBe("applied");
		expect(JSON.parse(fs.readFileSync(globalFile(), "utf8")).toolSets).toEqual({ leanFloor: ["read"] });
		expect(effectiveHarness(ctx()).toolSets.leanFloor).toEqual(["read"]);
		expect(fs.existsSync(workspaceFile())).toBe(false);
	});

	it("refuses run scope and untrusted project writes", async () => {
		const run = await createConfiguration(ctx()).apply({ verb: "disable", id: "agent:reviewer", scope: "run" });
		expect(run.status).toBe("refused");
		const untrusted = await createConfiguration(ctx(false)).apply({
			verb: "disable",
			id: "agent:reviewer",
			scope: "project",
		});
		expect(untrusted.status).toBe("refused");
	});
});
