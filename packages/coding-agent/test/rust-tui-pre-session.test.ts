import { afterEach, describe, expect, it } from "vitest";
import { openPreSession, servePreSession, type PreSessionOptions } from "../src/modes/rust-tui/pre-session.ts";
import { fakeClient } from "./helpers/fake-terminal-client.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const options = (): PreSessionOptions => ({ settings: SettingsManager.inMemory(), cwd: "/work/app" });

describe("the pre-session screen", () => {
	let rig: ReturnType<typeof fakeClient>;
	afterEach(() => rig?.hangUp());

	it("greets with host.meta, asks the trust question and maps the answer to a choice", async () => {
		rig = fakeClient();
		const asked = servePreSession(rig.client, options(), (screen) =>
			screen.trust({ path: "/work/app", parent: "/work", projectFiles: ["AGENTS.md"] }),
		);
		await tick();
		expect(rig.sent[0]?.type).toBe("host.meta");
		const [request] = rig.requests();
		expect(request).toMatchObject({ method: "trust", subject: "/work/app", armDelayMs: 300 });
		rig.say({ type: "ui.response", response: { type: "extension_ui_response", id: request.id, value: "parent" } });
		expect(await asked).toBe("parent");
	});

	it("treats an answer the question did not offer, and a cancel, as not-now", async () => {
		rig = fakeClient();
		const asked = servePreSession(rig.client, options(), (screen) =>
			screen.trust({ path: "/work/app", projectFiles: [] }),
		);
		await tick();
		const [request] = rig.requests();
		// No parent was offered: `parent` is not a row.
		rig.say({ type: "ui.response", response: { type: "extension_ui_response", id: request.id, value: "parent" } });
		expect(await asked).toBe("not-now");
	});

	it("previews a theme on a theme.set the client sends, and drops the preview when the question ends", async () => {
		rig = fakeClient();
		const asked = servePreSession(rig.client, options(), (screen) =>
			screen.themeSelect({
				title: "Pick a theme",
				rows: [
					{ label: "Dark", value: "dark" },
					{ label: "Light", value: "light" },
				],
			}),
		);
		await tick();
		const [request] = rig.requests();
		expect(request).toMatchObject({ method: "themeSelect" });
		const metas = () => rig.sent.filter((frame) => frame.type === "host.meta");
		const before = metas().length;
		rig.say({ type: "theme.set", id: "r1", name: "light", preview: true });
		await tick();
		expect(metas().length).toBe(before + 1);
		expect(rig.sent.find((frame) => frame.type === "response" && frame.id === "r1")).toMatchObject({ ok: true });
		rig.say({ type: "ui.response", response: { type: "extension_ui_response", id: request.id, value: "light" } });
		expect(await asked).toBe("light");
	});

	it("refuses a theme that is not installed and any request a session would serve", async () => {
		rig = fakeClient();
		const asked = servePreSession(rig.client, options(), (screen) => screen.confirm("Sure?", "Really"));
		await tick();
		rig.say({ type: "theme.set", id: "r1", name: "no-such-theme", preview: true });
		rig.say({ type: "themes.list", id: "r2" });
		await tick();
		for (const id of ["r1", "r2"])
			expect(rig.sent.find((frame) => frame.type === "response" && frame.id === id)).toMatchObject({ ok: false });
		const [request] = rig.requests();
		rig.say({ type: "ui.response", response: { type: "extension_ui_response", id: request.id, confirmed: true } });
		expect(await asked).toBe(true);
	});

	it("takes the default answer when the client goes away mid-question", async () => {
		rig = fakeClient();
		const asked = servePreSession(rig.client, options(), (screen) => screen.confirm("Sure?", "Really"));
		await tick();
		rig.hangUp();
		expect(await asked).toBe(false);
	});
});

describe("one client for many questions", () => {
	it("starts a single client for a multi-question flow and ends it once, on close", async () => {
		const rig = fakeClient();
		let starts = 0;
		const handle = await openPreSession("/bin/octocode-tui", {
			...options(),
			start: (_binary, args) => {
				starts++;
				expect(args).toContain("--pre-session");
				return rig.client;
			},
		});
		expect(handle).toBeDefined();
		const answer = async (ask: Promise<unknown>, value: string | { confirmed: boolean }) => {
			await tick();
			const request = rig.requests().at(-1);
			rig.say({
				type: "ui.response",
				response: {
					type: "extension_ui_response",
					id: request?.id ?? "",
					...(typeof value === "string" ? { value } : value),
				},
			});
			return ask;
		};
		const { screen } = handle!;
		expect(await answer(screen.trust({ path: "/work/app", projectFiles: [] }), "folder")).toBe("folder");
		expect(await answer(screen.confirm("Resume?", "Another process has it"), { confirmed: true })).toBe(true);
		expect(await answer(screen.select("Continue?", ["Continue", "Cancel"]), "Cancel")).toBe(1);
		expect(starts).toBe(1);
		expect(rig.requests().map((request) => request.method)).toEqual(["trust", "confirm", "select"]);
		expect(rig.sent.filter((frame) => frame.type === "host.meta")).toHaveLength(1);
		expect(handle!.closed).toBe(false);
		await handle!.close();
		expect(handle!.closed).toBe(true);
	});

	it("does not start a client that fails to start: the caller asks plainly", async () => {
		const handle = await openPreSession("/bin/octocode-tui", {
			...options(),
			start: () => {
				throw new Error("spawn ENOENT");
			},
		});
		expect(handle).toBeUndefined();
	});
});
