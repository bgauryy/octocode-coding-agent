import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { requireRustCoreNapi } from "../../src/core/rust-core/napi-bridge.ts";
import type { Fetched } from "../../src/octocode/web/fetch.ts";
import { configDiscovery, discoveryInput } from "../../src/core/discovery/service.ts";
import { grantFolder } from "../../src/octocode/trust/grants.ts";
import type { Toggles } from "../../src/core/extensibility/toggles.ts";

/**
 * The `/harness` switches of a user who turned Claude Code and Codex on. Their hook files (and Claude permission rules)
 * stay off by default, so a suite that tests what those files do starts from these toggles.
 */
export const HOOK_HARNESSES_ON: Toggles = Object.freeze({ "harness:claude": true, "harness:codex": true });

/** Settings with {@link HOOK_HARNESSES_ON}: for `fakeHost(...)`, `loadHooks(..., options)` or a settings file. */
export const HOOK_SETTINGS = Object.freeze({ toggles: HOOK_HARNESSES_ON });

/**
 * Records the decision a user would have made for a fixture's project folder, in the agent database `env` selects (the
 * process's by default; call it after the test has pointed OCTOCODE_HOME at its own). A real `octocode` process started in
 * the folder then passes the trust gate; the production code has no test-only switch.
 */
export function trustFolder(dir: string, env: NodeJS.ProcessEnv = process.env): void {
	grantFolder(dir, "folder", { source: "command", surface: "cli" }, { env });
}

/** The worker's `OCTOCODE_*` sandbox (`setup-env.ts`): temporary home and agent folder, MCP off, models.dev off. */
const SANDBOX_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("OCTOCODE_")));

/**
 * Drops the `OCTOCODE_*` values an earlier test set and restores the sandbox the suite started with, so one test's
 * settings never reach the next and none removes the suite's isolation. Set a test's own values after calling it.
 */
export function resetOctocodeEnv(): void {
	for (const name of Object.keys(process.env)) if (name.startsWith("OCTOCODE_")) delete process.env[name];
	Object.assign(process.env, SANDBOX_ENV);
}

const created: string[] = [];

/** A fresh temporary directory, removed when the test process exits. */
/**
 * The change tool a call goes to, as a model picks it: `edit` when every query is an exact replacement
 * (`type: "edit"` or `edits` without a type), `file` for writes, deletes, patches and anything else.
 */
export function changeToolName(args: unknown): "edit" | "file" {
	const queries = typeof args === "object" && args !== null ? (args as { queries?: unknown }).queries : undefined;
	if (!Array.isArray(queries) || queries.length === 0) return "file";
	return queries.every(
		(query) =>
			typeof query === "object" &&
			query !== null &&
			((query as { type?: unknown }).type === "edit" ||
				((query as { type?: unknown }).type === undefined && Array.isArray((query as { edits?: unknown }).edits))),
	)
		? "edit"
		: "file";
}

/**
 * A test's single tool capture over `registerFileTool`, which registers `edit` and then `file`: the result is the
 * `file` tool whose calls go to the tool a model would pick (`changeToolName`), so an exact replacement runs through
 * the `edit` tool. Any other registration is returned as it is.
 */
export function captureChangeTool<T>(held: T | undefined, registered: T): T {
	type Tool = { name?: string; execute: (...args: unknown[]) => unknown };
	const file = registered as Tool;
	const edit = held as Tool | undefined;
	if (file.name !== "file" || edit?.name !== "edit") return registered;
	const execute = (...args: unknown[]) => (changeToolName(args[1]) === "edit" ? edit : file).execute(...args);
	return { ...file, execute } as T;
}

/** `captureChangeTool` over a fake host's registered tools: `file`, its exact replacements sent to `edit`. */
export const changeTool = (tools: ReadonlyMap<string, any>): any =>
	captureChangeTool(tools.get("edit"), tools.get("file"));

export function tmp(prefix = "octocode-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	created.push(dir);
	return dir;
}

process.once("exit", () => {
	for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fetched page's text; a case that expects text fails on an image or a transport notice. */
export function asText(fetched: Fetched): string {
	if (typeof fetched !== "string")
		throw new Error(
			`expected page text, got ${"kind" in fetched ? `a ${fetched.reason} notice` : `an ${fetched.mimeType} image`}`,
		);
	return fetched;
}

function crc32(bytes: Uint8Array): number {
	let crc = 0xffff_ffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb8_8320 & -(crc & 1));
	}
	return (crc ^ 0xffff_ffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const chunk = Buffer.alloc(body.length + 8);
	chunk.writeUInt32BE(data.length, 0);
	body.copy(chunk, 4);
	chunk.writeUInt32BE(crc32(body), body.length + 4);
	return chunk;
}

/** A png of RGBA `pixels` (`width` x `height`), written without an image library. */
export function encodePng(pixels: Uint8Array, width: number, height: number): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA, no interlace
	const rows = Buffer.alloc((width * 4 + 1) * height); // filter byte 0 before each row
	for (let y = 0; y < height; y++)
		rows.set(pixels.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", header),
		pngChunk("IDAT", deflateSync(rows)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

/** A square RGBA png of incompressible pseudo-random pixels: `size` 512 encodes to about 1 MB. */
export function noisyPng(size: number): Buffer {
	const pixels = new Uint8Array(size * size * 4);
	let random = 17;
	for (let index = 0; index < pixels.length; index++) {
		random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0;
		pixels[index] = index % 4 === 3 ? 255 : random >>> 24;
	}
	return encodePng(pixels, size, size);
}

/** The pixel size of a decoded base64 or raw png/jpeg/webp image. */
export function pixelSize(image: string | Uint8Array): { width: number; height: number } {
	const probe = requireRustCoreNapi().imageProbeSync(typeof image === "string" ? Buffer.from(image, "base64") : image);
	if (!probe) throw new Error("not a decodable image");
	return { width: probe.width, height: probe.height };
}

/** Every prompt section an event's handlers wrote: base sections (cached with the tools) first, then the session's. */
export function allSections(event: {
	systemPromptOptions: { sections: Record<string, string>; baseSections?: Record<string, string> };
}): Record<string, string> {
	return { ...event.systemPromptOptions.baseSections, ...event.systemPromptOptions.sections };
}

/**
 * The skill files other agents' folders (Claude Code, Codex, Cursor) hold for a workspace, with their harness switched on,
 * as core discovery lists them: the same discovery the runtime loads skills through.
 */
export function vendorSkillFiles(
	cwd: string,
	home: string,
	projectTrusted = true,
	env: NodeJS.ProcessEnv = {},
): string[] {
	const toggles = { "harness:claude": true, "harness:codex": true, "harness:cursor": true };
	return configDiscovery
		.discover("skill", discoveryInput({ cwd, agentDir: tmp(), home, projectTrusted, env, piRoots: [], toggles }))
		.filter(({ provenance }) => ["claude", "codex", "cursor"].includes(provenance.vendor))
		.map(({ provenance }) => provenance.path);
}
