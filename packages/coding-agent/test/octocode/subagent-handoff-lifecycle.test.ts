import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { prepareChildResourceFilesAsync } from "../../src/octocode/subagents/process/handoff-files.ts";
import { prepareRunEnvironment } from "../../src/octocode/subagents/run-host/environment.ts";
import { tmp } from "./helpers.ts";
import { HEADLESS_PORTS } from "../../src/main/run-host-ports.ts";
import { nativeFeatureSet } from "../helpers/native-features.ts";

it.each(["heap", "skills", "mcp-servers"])(
	"preserves a different launch's %s handoff after a collision",
	async (prefix) => {
		const scratch = tmp();
		const open = fs.promises.open.bind(fs.promises);
		let existing: string | undefined;
		const spy = vi
			.spyOn(fs.promises, "open")
			.mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
				if (typeof args[0] === "string" && path.basename(args[0]).startsWith(prefix + "-")) {
					await fs.promises.writeFile(args[0], "existing", { flag: "wx" });
					existing = args[0];
				}
				return open(...args);
			});
		try {
			await expect(
				prepareChildResourceFilesAsync({
					id: "duplicate",
					scratch,
					skillResources: { version: 1, resources: [], explicitSkills: [] },
					heapHandles: [{ handle: "file:0123456789ab", path: "/work/a.ts" }],
					mcpServers: { fixture: { command: "echo" } },
				}),
			).rejects.toMatchObject({ code: "EEXIST" });
			expect(existing).toBeDefined();
			expect(fs.readFileSync(existing!, "utf8")).toBe("existing");
			expect(fs.readdirSync(scratch)).toHaveLength(prefix === "mcp-servers" ? 0 : 1);
		} finally {
			spy.mockRestore();
			if (existing) await fs.promises.rm(existing, { force: true });
		}
	},
);

it("releases every child resource once even when a newer cleanup throws synchronously", async () => {
	const scratch = tmp();
	const env = await prepareRunEnvironment(
		{
			task: "demo",
			args: [],
			cwd: scratch,
			onProgress: () => {},
			identity: { id: "cleanup", scratch, heapHandles: [{ handle: "file:0123456789ab", path: "/work/a.ts" }] },
		},
		{ nativeFeatures: nativeFeatureSet(), headless: HEADLESS_PORTS },
	);
	const steps: string[] = [];
	env.onRelease(() => steps.push("last"));
	env.onRelease(() => {
		steps.push("first");
		throw new Error("release failed");
	});
	expect(fs.readdirSync(scratch)).toHaveLength(1);
	const releasing = env.release();
	expect(env.release()).toBe(releasing);
	await releasing;
	await env.release();
	expect(steps).toEqual(["first", "last"]);
	expect(fs.readdirSync(scratch)).toHaveLength(0);
});
