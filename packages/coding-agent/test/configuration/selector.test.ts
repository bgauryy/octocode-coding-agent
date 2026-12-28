import "../../src/octocode/mcp-host/core-install.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { servePreSession } from "../../src/modes/rust-tui/pre-session.ts";
import { fakeClient } from "../helpers/fake-terminal-client.ts";
import { type Sandbox, createSandbox } from "../discovery/fixtures.ts";
import { configuration, context, globalSettingsFile, projectSettingsFile, readJson } from "./helpers.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

let sandbox: Sandbox;
let rig: ReturnType<typeof fakeClient>;
beforeEach(() => {
	sandbox = createSandbox();
});
afterEach(() => {
	rig?.hangUp();
	sandbox.cleanup();
});

/** `octocode configuration` on a pre-session client: the catalog is served until the client goes away. */
function configure(trusted = true, defaultScope?: "global" | "project") {
	rig = fakeClient();
	const ctx = context(sandbox, { trusted });
	const catalog = configuration(sandbox, { trusted });
	const served = servePreSession(
		rig.client,
		{
			settings: ctx.settings,
			cwd: sandbox.cwd,
			configuration: { catalog, ...(defaultScope ? { defaultScope } : {}) },
		},
		(screen) => screen.configure(),
	);
	let next = 0;
	const ask = async (frame: Record<string, unknown>) => {
		const id = `c${++next}`;
		rig.say({ ...frame, id } as never);
		return vi.waitFor(() => {
			const found = rig.sent.find((sent) => sent.type === "response" && sent.id === id);
			if (!found) throw new Error("no response yet");
			return found as { ok: true; data: any } | { ok: false; error: string };
		});
	};
	return { ask, served };
}

describe("configuration on the terminal client's settings list", () => {
	it("shows Auto suggestions globally, persists off and restores on", async () => {
		const { ask, served } = configure();
		const key = "terminal.nextSteps";
		const row = async (scope: "global" | "project") => {
			const listed = await ask({ type: "settings.list", scope });
			expect(listed.ok).toBe(true);
			return listed.ok && listed.data.settings.find((entry: { key: string }) => entry.key === key);
		};
		expect(await row("global")).toMatchObject({
			label: expect.stringContaining("Auto suggestions"),
			kind: "boolean",
			value: true,
		});
		expect(await row("project")).toBeUndefined();
		expect(await ask({ type: "settings.set", key, scope: "project", value: false })).toMatchObject({ ok: false });
		for (const value of [false, true]) {
			expect(await ask({ type: "settings.set", key, value })).toMatchObject({ ok: true });
			expect(readJson(globalSettingsFile(sandbox))).toMatchObject({ terminal: { nextSteps: value } });
			expect(await row("global")).toMatchObject({ value });
		}
		rig.hangUp();
		await served;
	});

	it("lists the catalog's rows and writes the scope the client names", async () => {
		const { ask, served } = configure();
		const listed = await ask({ type: "settings.list" });
		expect(listed.ok && listed.data.settings.find((row: any) => row.key === "tool:timer")).toMatchObject({
			kind: "boolean",
			value: true,
		});
		expect(await ask({ type: "settings.set", key: "tool:timer", value: false })).toMatchObject({ ok: true });
		expect(readJson(globalSettingsFile(sandbox))?.defaultTools).toEqual(["-timer"]);
		// The project's list starts from the value that applies (off, from the global file): turning it on writes there.
		const project = await ask({ type: "settings.list", scope: "project" });
		expect(project.ok && project.data.settings.find((row: any) => row.key === "tool:timer")).toMatchObject({
			value: false,
		});
		expect(await ask({ type: "settings.set", key: "tool:timer", value: true, scope: "project" })).toMatchObject({
			ok: true,
		});
		expect(readJson(projectSettingsFile(sandbox))?.defaultTools).toEqual(["+timer"]);
		rig.hangUp();
		await served;
	});

	it("sends one host.meta after a write and refuses an unknown key", async () => {
		const { ask } = configure();
		const metas = () => rig.sent.filter((frame) => frame.type === "host.meta").length;
		await tick();
		const before = metas();
		await ask({ type: "settings.set", key: "tool:timer", value: false });
		expect(metas()).toBe(before + 1);
		expect(await ask({ type: "settings.set", key: "no:such", value: true })).toMatchObject({ ok: false });
	});

	it("refuses a project write when the folder is not trusted", async () => {
		const { ask } = configure(false);
		const refused = await ask({ type: "settings.set", key: "tool:timer", value: false, scope: "project" });
		expect(refused).toMatchObject({ ok: false });
		expect(readJson(projectSettingsFile(sandbox))).toBeUndefined();
	});

	it("saves a theme the picker chooses and only previews one the cursor passes", async () => {
		const { ask } = configure();
		expect(await ask({ type: "themes.list" })).toMatchObject({ ok: true });
		expect(await ask({ type: "theme.set", name: "light", preview: true })).toMatchObject({ ok: true });
		expect(readJson(globalSettingsFile(sandbox))?.theme).toBeUndefined();
		expect(await ask({ type: "theme.set", name: "light" })).toMatchObject({ ok: true });
		await tick();
		expect(readJson(globalSettingsFile(sandbox))?.theme).toBe("light");
	});

	it("defaults unscoped list and set frames to project scope when --local is passed", async () => {
		const { ask, served } = configure(true, "project");
		const listed = await ask({ type: "settings.list" });
		expect(listed.ok && listed.data.settings.find((row: any) => row.key === "tool:timer")).toMatchObject({
			value: true,
		});
		expect(await ask({ type: "settings.set", key: "tool:timer", value: false })).toMatchObject({ ok: true });
		expect(readJson(projectSettingsFile(sandbox))?.defaultTools).toEqual(["-timer"]);
		expect(readJson(globalSettingsFile(sandbox))).toBeUndefined();
		rig.hangUp();
		await served;
	});

	it("serves no settings without a catalog", async () => {
		rig = fakeClient();
		void servePreSession(rig.client, { settings: context(sandbox).settings, cwd: sandbox.cwd }, (s) => s.configure());
		await tick();
		rig.say({ type: "settings.list", id: "x" });
		await tick();
		expect(rig.sent.find((sent) => sent.type === "response" && sent.id === "x")).toMatchObject({ ok: false });
	});
});
