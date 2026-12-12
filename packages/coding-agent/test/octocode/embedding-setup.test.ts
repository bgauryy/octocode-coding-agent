import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerMemoryCommand } from "../../src/octocode/memory/command.ts";
import { REAL_EMBEDDER_ENV, useEmbedder } from "../../src/octocode/history/vectors/embedder.ts";
import { EMBEDDING_MODELS, modelCacheDir } from "../../src/octocode/history/vectors/models.ts";
import { announceFallback, resetAnnouncement } from "../../src/octocode/history/vectors/notice.ts";
import { useVectorSettings } from "../../src/octocode/history/vectors/settings.ts";
import {
	clearFailure,
	noteDownloadFinished,
	noteDownloadStarted,
	recordFailure,
	useNoticeSink,
} from "../../src/octocode/history/vectors/status.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx } from "./fake-host.ts";

/**
 * The embedding runtime ships with Octocode and the 34 MB model downloads once in the background. The terminal says so
 * while it downloads, says once per session when recall fell back to words (offline, a failed download), and
 * `/memory embeddings` shows the status. Nothing is said when the user turned embeddings off.
 */

let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octo-embed-setup-"));
	for (const name of ["OCTOCODE_AGENT_DB", REAL_EMBEDDER_ENV, "OCTOCODE_OFFLINE"]) saved[name] = process.env[name];
	process.env.OCTOCODE_AGENT_DB = path.join(root, "home", "octocode.db");
	process.env[REAL_EMBEDDER_ENV] = "1";
	process.env.OCTOCODE_OFFLINE = "0";
	resetAnnouncement();
	clearFailure();
	useNoticeSink(undefined);
	useVectorSettings(undefined);
});
afterEach(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	useEmbedder(undefined);
	useNoticeSink(undefined);
	useVectorSettings(undefined);
	fs.rmSync(root, { recursive: true, force: true });
});

const notes = (ctx: ReturnType<typeof fakeCtx>) => ctx.ui.notes.map((note) => note.message);

describe("the model download line", () => {
	it("says it is downloading the first time and when it is ready, once, and nothing once the model is cached", () => {
		const ctx = fakeCtx({ cwd: root });
		useNoticeSink(ctx.ui);
		noteDownloadStarted("Snowflake/snowflake-arctic-embed-s");
		noteDownloadStarted("Snowflake/snowflake-arctic-embed-s");
		noteDownloadFinished();
		noteDownloadFinished();
		expect(notes(ctx)).toEqual([
			"Downloading embedding model Snowflake/snowflake-arctic-embed-s (34 MB)…",
			"Embedding model ready: recall now also matches by meaning.",
		]);
		const cached = fakeCtx({ cwd: root });
		useNoticeSink(cached.ui);
		fs.mkdirSync(path.join(modelCacheDir(), "Snowflake", "snowflake-arctic-embed-s"), { recursive: true });
		noteDownloadStarted("Snowflake/snowflake-arctic-embed-s");
		noteDownloadFinished();
		expect(notes(cached)).toEqual([]);
	});

	it("does not announce a download or its completion offline", () => {
		process.env.OCTOCODE_OFFLINE = "1";
		const ctx = fakeCtx({ cwd: root });
		useNoticeSink(ctx.ui);
		noteDownloadStarted("Snowflake/snowflake-arctic-embed-s");
		noteDownloadFinished();
		expect(notes(ctx)).toEqual([]);
	});

	it("says nothing without a terminal to say it in", () => {
		expect(() => noteDownloadStarted("Snowflake/snowflake-arctic-embed-s")).not.toThrow();
	});
});

describe("the fallback notice", () => {
	it("names the reason once per session when the model could not load (offline, download failed)", () => {
		const ctx = fakeCtx({ cwd: root });
		announceFallback(ctx.ui);
		expect(notes(ctx)).toEqual([]);
		recordFailure("getaddrinfo ENOTFOUND huggingface.co");
		announceFallback(ctx.ui);
		announceFallback(ctx.ui);
		expect(notes(ctx)).toEqual([
			"Semantic recall is off for now: getaddrinfo ENOTFOUND huggingface.co. Recall uses word search and retries later; /memory embeddings shows the status.",
		]);
		resetAnnouncement();
		announceFallback(ctx.ui);
		expect(notes(ctx)).toHaveLength(2);
	});

	it("says nothing when the user turned embeddings off, whatever failed", () => {
		useVectorSettings(() => ({ memory: { embeddings: false } }));
		recordFailure("offline");
		const ctx = fakeCtx({ cwd: root });
		announceFallback(ctx.ui);
		expect(notes(ctx)).toEqual([]);
	});

	it("says nothing in a test process that never opted in and has no embedder injected", () => {
		delete process.env[REAL_EMBEDDER_ENV];
		recordFailure("offline");
		const ctx = fakeCtx({ cwd: root });
		announceFallback(ctx.ui);
		expect(notes(ctx)).toEqual([]);
	});
});

describe("/memory embeddings", () => {
	const run = (args: string, ctx: ReturnType<typeof fakeCtx>) => {
		const commands = new Subcommands();
		registerMemoryCommand(commands, { store: () => ({}) as never, autoEnv: () => true, sync: {} as never });
		return commands.get("memory")!.handler(`embeddings ${args}`.trim(), ctx);
	};

	it("shows the runtime, the model and its download, this workspace's vectors, the backfill and the last failure", async () => {
		const ctx = fakeCtx({ cwd: root });
		recordFailure("offline");
		await run("", ctx);
		const text = notes(ctx).join("\n");
		expect(text).toContain("Embeddings: on");
		expect(text).toContain("Runtime: installed with Octocode");
		expect(text).toContain("Model: Snowflake/snowflake-arctic-embed-s (34 MB, not downloaded yet)");
		expect(text).toContain("Vectors in this workspace: 0");
		expect(text).toContain("Backfill: not started");
		expect(text).toContain("Last failure: offline");
		expect(text).toContain("/settings set memory.embeddings false");
	});

	it("says it is off, and why recall is by words, when the setting is off", async () => {
		useVectorSettings(() => ({ memory: { embeddings: false } }));
		const ctx = fakeCtx({ cwd: root });
		await run("status", ctx);
		expect(notes(ctx).join("\n")).toContain("Embeddings: off");
		expect(notes(ctx).join("\n")).toContain("/settings set memory.embeddings true");
	});

	it("rejects an unknown word with its usage", async () => {
		const ctx = fakeCtx({ cwd: root });
		await run("install", ctx);
		expect(notes(ctx).join("\n")).toContain("Usage: /memory embeddings [status|models]");
	});

	it("after a switch, reports the chosen model and its own download size, and says how to switch again", async () => {
		useVectorSettings(() => ({ memory: { embeddingModel: "Snowflake/snowflake-arctic-embed-m-v2.0" } }));
		const ctx = fakeCtx({ cwd: root });
		await run("", ctx);
		const text = notes(ctx).join("\n");
		expect(text).toContain("Model: Snowflake/snowflake-arctic-embed-m-v2.0 (311 MB, not downloaded yet)");
		expect(text).toContain("/settings set memory.embeddingModel");
		expect(text).toContain("/memory embeddings models");
	});

	it("gives no size for a model outside the list instead of a wrong one", async () => {
		useVectorSettings(() => ({ memory: { embeddingModel: "someone/custom-embedder" } }));
		const ctx = fakeCtx({ cwd: root });
		await run("", ctx);
		expect(notes(ctx).join("\n")).toContain("Model: someone/custom-embedder (not downloaded yet)");
	});

	it("lists every recommended model with its size, marks the one in use, and names the command that switches", async () => {
		useVectorSettings(() => ({ memory: { embeddingModel: "Snowflake/snowflake-arctic-embed-xs" } }));
		const ctx = fakeCtx({ cwd: root });
		await run("models", ctx);
		const lines = notes(ctx).join("\n").split("\n");
		const listed = EMBEDDING_MODELS.map((model) => lines.find((line) => line.includes(model.id)));
		expect(listed.every((line) => line !== undefined)).toBe(true);
		for (const [at, model] of EMBEDDING_MODELS.entries()) expect(listed[at]).toContain(`${model.mb} MB`);
		expect(lines.filter((line) => line.includes("(in use)"))).toEqual([
			expect.stringContaining("snowflake-arctic-embed-xs"),
		]);
		expect(lines.join("\n")).toContain("/settings set memory.embeddingModel <id>");
	});
});
