import { animationClock, rgbColor, styleText } from "@octocodeai/octocode-tui";
import { describe, expect, it, vi } from "vitest";
import { toolHeader } from "../../src/octocode/render/tool.ts";
import {
	bannerHeader,
	packageVersion,
	registerUi,
	spinnerFrames,
	themeRamp,
	tokensPerSecond,
} from "../../src/octocode/ui/chrome.ts";
import { fakeCtx, fakeHost, theme } from "./fake-host.ts";

/** A theme with concrete colours, styled as a truecolor terminal would be. */
const colorTheme = {
	...(theme as object),
	appearance: "dark",
	colors: {
		accent: rgbColor(192, 132, 252),
		borderAccent: rgbColor(167, 139, 250),
		mdLink: rgbColor(165, 180, 252),
		syntaxOperator: rgbColor(94, 234, 212),
		dim: rgbColor(139, 148, 158),
		text: rgbColor(230, 237, 243),
	},
	style: (text: string, options: Parameters<typeof styleText>[1]) => styleText(text, options, "truecolor"),
} as never;

describe("chrome", () => {
	it("computes output tokens per second of streaming time", () => {
		expect(tokensPerSecond(400, 4_000)).toBe(100);
		expect(tokensPerSecond(0, 1_000)).toBeUndefined();
		expect(tokensPerSecond(400, 0)).toBeUndefined();
		// One chunk of a short reply: too brief to be a speed.
		expect(tokensPerSecond(10, 5)).toBeUndefined();
	});

	it("registers session chrome, leaves header/spinner to the Rust terminal client, and reports streaming speed after a run", async () => {
		const fake = fakeHost();
		registerUi(fake.api, false);
		expect(packageVersion()).toMatch(/^\d+\.\d+\.\d+/);
		expect([...fake.handlers.keys()]).toEqual(
			expect.arrayContaining(["agent_end", "agent_start", "message_end", "message_start", "session_start"]),
		);

		let footerStateSent = false;
		const ctx = fakeCtx({
			cwd: "/work/app",
			mode: "terminal-client",
			ui: {
				setFooterState: () => {
					footerStateSent = true;
				},
			},
		});
		await fake.emit("session_start", { reason: "startup" }, ctx);
		expect(ctx.ui.header).toBeUndefined();
		expect(footerStateSent).toBe(true);
		expect(animationClock.isRunning()).toBe(false);
		// Nothing goes into the session, so /resume and /fork never replay it.
		expect(fake.entries).toEqual([]);

		const now = vi.spyOn(Date, "now");
		await fake.emit("agent_start", {}, ctx);
		now.mockReturnValue(1_000);
		await fake.emit("message_start", { message: { role: "assistant" } }, ctx);
		await fake.emit("message_start", { message: { role: "user" } }, ctx);
		now.mockReturnValue(3_000);
		await fake.emit("message_end", { message: { role: "assistant", usage: { output: 100 } } }, ctx);
		await fake.emit("message_end", { message: { role: "assistant", usage: { output: 999 } } }, ctx);
		now.mockRestore();
		await fake.emit("agent_end", { messages: [] }, ctx);
		expect(ctx.ui.statuses.get("octocode-speed")).toBe("50 tok/s");
		await fake.emit("agent_end", { messages: [] }, fakeCtx({ cwd: "/x", hasUI: false }));

		// Print and RPC modes get no header.
		const rpc = fakeCtx({ cwd: "/work/app", mode: "rpc" });
		await fake.emit("session_start", { reason: "startup" }, rpc);
		expect(rpc.ui.header).toBeUndefined();

		// Subagents get no chrome at all.
		const child = fakeHost();
		registerUi(child.api, true);
		expect(child.handlers.size).toBe(0);
	});

	it("stops row clocks at run end", async () => {
		const fake = fakeHost();
		registerUi(fake.api, false);
		const ctx = fakeCtx({ cwd: "/work/app" });
		await fake.emit("session_start", { reason: "resume" }, ctx);
		vi.useFakeTimers();
		try {
			const invalidate = vi.fn();
			toolHeader(theme, { executionStarted: true, isPartial: true, state: {}, invalidate }, "Bash", "x");
			// Positive control: while the call runs, its clock asks for a repaint; only agent_end stops it.
			vi.advanceTimersByTime(1_000);
			expect(invalidate).toHaveBeenCalled();
			invalidate.mockClear();
			await fake.emit("agent_end", { messages: [] }, ctx);
			vi.advanceTimersByTime(3_000);
			expect(invalidate).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("paints the banner and spinner along the theme gradient, and falls back to tokens without concrete colours", () => {
		expect(themeRamp(theme)).toBeUndefined();
		expect(spinnerFrames(theme)[0]).toBe("⠋");
		const ramp = themeRamp(colorTheme)!;
		expect(ramp(0, "x")).toMatch(/\u001b\[[0-9;]*1[;m].*x/);
		expect(ramp(0, "x")).not.toBe(ramp(1, "x"));
		expect(new Set(spinnerFrames(colorTheme)).size).toBe(10);
	});

	it("draws the banner once per width: the same lines object until the width or theme changes", () => {
		const header = bannerHeader(colorTheme);
		const first = header.render(120);
		expect(header.render(120)).toBe(first);
		expect(header.render(80)).not.toBe(first);
		expect(animationClock.isRunning()).toBe(false);
	});

	it("repaints the banner in the new colours after invalidate (a theme change)", () => {
		const live = { ...(colorTheme as object), colors: { ...(colorTheme as { colors: object }).colors } };
		const header = bannerHeader(live as never);
		const before = header.render(120);
		live.colors = {
			...live.colors,
			accent: rgbColor(255, 0, 0),
			borderAccent: rgbColor(255, 0, 0),
			mdLink: rgbColor(255, 0, 0),
			syntaxOperator: rgbColor(255, 0, 0),
		};
		header.invalidate();
		const after = header.render(120);
		expect(after).not.toEqual(before);
		expect(after.join("\n")).toContain("255;0;0");
	});
});
