import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PreSession from "../src/modes/rust-tui/pre-session.ts";
import { fakeClient } from "./helpers/fake-terminal-client.ts";

// The real pre-session host, over a client the test drives by hand instead of the launcher's channel.
const rig = vi.hoisted(() => ({ current: undefined as undefined | { client: unknown }, starts: 0 }));
vi.mock("../src/modes/rust-tui/pre-session.ts", async (original) => {
	const actual = await original<typeof PreSession>();
	return {
		...actual,
		openPreSession: (options: Parameters<typeof actual.openPreSession>[0]) => {
			rig.starts++;
			return actual.openPreSession({ ...options, client: rig.current!.client as never });
		},
	};
});

import { SettingsManager } from "../src/core/settings-manager.ts";
import { closeStartupScreen, onStartupScreen } from "../src/cli/startup-screen.ts";
import { showFirstTimeSetup } from "../src/cli/startup-ui.ts";
import { showFolderTrustPrompt } from "../src/cli/trust-prompt.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const original = { fd: process.env.OCTOCODE_TERMINAL_HOST_FD };

describe("the questions before a session, on the Rust screen", () => {
	let fake: ReturnType<typeof fakeClient>;

	beforeEach(() => {
		fake = fakeClient();
		rig.current = fake;
		rig.starts = 0;
		process.env.OCTOCODE_TERMINAL_HOST_FD = "3";
	});
	afterEach(async () => {
		await closeStartupScreen();
		if (original.fd === undefined) delete process.env.OCTOCODE_TERMINAL_HOST_FD;
		else process.env.OCTOCODE_TERMINAL_HOST_FD = original.fd;
	});

	const reply = (value: string) => {
		const request = fake.requests().at(-1);
		fake.say({ type: "ui.response", response: { type: "extension_ui_response", id: request?.id ?? "", value } });
	};

	it("first-time setup previews a theme as the cursor moves, then saves the theme and the analytics choice", async () => {
		const settings = SettingsManager.inMemory();
		const done = showFirstTimeSetup(settings);
		await tick();
		expect(fake.requests().at(-1)).toMatchObject({ method: "themeSelect" });
		const metasBefore = fake.sent.filter((frame) => frame.type === "host.meta").length;
		fake.say({ type: "theme.set", id: "p1", name: "light", preview: true });
		await tick();
		expect(fake.sent.filter((frame) => frame.type === "host.meta").length).toBeGreaterThan(metasBefore);
		expect(settings.getTheme()).not.toBe("light");
		reply("light");
		await tick();
		const question = fake.requests().at(-1);
		expect(question).toMatchObject({ method: "select", title: "Share anonymous usage data?" });
		const share = (question as { options: string[] }).options.find((option) => option.startsWith("Share"));
		reply(share ?? "");
		await done;
		expect(settings.getTheme()).toBe("light");
		expect(settings.getEnableAnalytics()).toBe(true);
	});

	it("cancelling the analytics question saves nothing", async () => {
		const settings = SettingsManager.inMemory();
		const before = settings.getTheme();
		const done = showFirstTimeSetup(settings);
		await tick();
		reply("dark");
		await tick();
		const request = fake.requests().at(-1);
		fake.say({
			type: "ui.response",
			response: { type: "extension_ui_response", id: request?.id ?? "", cancelled: true },
		});
		await done;
		expect(settings.getTheme()).toBe(before);
	});

	it("serves trust and setup in a row with one client", async () => {
		const settings = SettingsManager.inMemory();
		const trust = showFolderTrustPrompt(settings, { path: "/work/app", projectFiles: [] });
		await tick();
		reply("folder");
		expect(await trust).toBe("folder");
		const setup = showFirstTimeSetup(settings);
		await tick();
		expect(fake.requests().map((request) => request.method)).toEqual(["trust", "themeSelect"]);
		reply("dark");
		await tick();
		reply("Don't share (default)");
		await setup;
		expect(rig.starts).toBe(1);
	});

	it("opens the questions again on the same client once the screen was closed", async () => {
		await onStartupScreen(SettingsManager.inMemory(), "/work", async () => 1);
		await closeStartupScreen();
		await onStartupScreen(SettingsManager.inMemory(), "/work", async () => 2);
		expect(rig.starts).toBe(2);
		expect(fake.client.closed).toBe(false);
	});
});
