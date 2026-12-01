import { stripTerminalSequences, visibleWidth } from "@octocodeai/octocode-tui";
import { describe, expect, it } from "vitest";
import { type BannerPaint, bannerLines, ISSUES_URL } from "../../src/octocode/ui/banner.ts";
import { backlogStatusLine } from "../../src/octocode/ui/backlog-status.ts";
import type { BacklogCounts } from "../../src/octocode/backlog/counts.ts";

const counts = (
	items: Partial<BacklogCounts["items"]>,
	epics: Partial<BacklogCounts["epics"]> = {},
): BacklogCounts => ({
	items: { backlog: 0, todo: 0, ongoing: 0, done: 0, ...items },
	epics: { backlog: 0, todo: 0, ongoing: 0, done: 0, ...epics },
	closed: 0,
});

const plain: BannerPaint = { fg: (_color, text) => text };
const LABEL = ISSUES_URL.replace("https://", "");
const IDENTITY = { version: "0.9.1", model: "claude-opus-5-5", cwd: "~/code/octocodecode" };
const FULL = `v0.9.1 beta · claude-opus-5-5 · ~/code/octocodecode · report issues: ${LABEL}`;

describe("banner reveal", () => {
	it("wipes the art in from the left at constant height, then settles on the full banner", () => {
		const full = bannerLines(plain, 120);
		const half = bannerLines(plain, 120, undefined, 0.5);
		expect(half).toHaveLength(full.length);
		expect(half[0]).toBe(full[0].slice(0, 18).padEnd(full[0].length, " "));
		expect(half[2]).toBe("");
		expect(bannerLines(plain, 120, undefined, 0)[0].trim()).toBe("");
		expect(bannerLines(plain, 120, undefined, 1)).toEqual(full);
	});

	it("shows a typing cursor and leading-edge glow during reveal, then sweeps a shimmer wave", () => {
		const glows: number[] = [];
		let cursors = 0;
		const animated: BannerPaint = {
			fg: (_c, text) => text,
			ramp: (_t, text, glow = 0) => {
				if (glow > 0) glows.push(glow);
				return text;
			},
			cursor: (glyph) => {
				cursors++;
				return glyph;
			},
		};
		const typing = bannerLines(animated, 120, undefined, 0.5);
		expect(cursors).toBe(2);
		expect(typing[0]).toContain("▌");
		expect(glows.some((g) => g > 0)).toBe(true);

		glows.length = 0;
		cursors = 0;
		const sweeping = bannerLines(animated, 120, undefined, 1, 0.5);
		expect(cursors).toBe(0);
		expect(sweeping[0]).not.toContain("▌");
		expect(glows.some((g) => g > 0)).toBe(true);
	});
});

describe("banner wordmark and identity line", () => {
	it("is only the half-block octopus and name, and the identity line", () => {
		const lines = bannerLines(plain, 140, undefined, 1, undefined, IDENTITY);
		expect(lines).toEqual(["▄██▄ █▀█ █▀▀ ▀█▀ █▀█ █▀▀ █▀█ █▀▄ █▀▀", "▀▌▐▀ █▄█ █▄▄  █  █▄█ █▄▄ █▄█ █▄▀ ██▄", FULL]);
		expect(ISSUES_URL).toBe("https://github.com/bgauryy/octocodecode/issues");
		expect(lines.join("\n")).not.toMatch(/AGENT|BETA|research-driven|\/status|interrupt/);
	});

	it("falls back to theme tokens without a gradient: mark accent, name mdLink", () => {
		const painted: Array<[string, string]> = [];
		bannerLines(
			{
				fg: (color, text) => {
					painted.push([color, text]);
					return text;
				},
			},
			120,
		);
		expect(painted.some(([color, text]) => color === "accent" && text.includes("█"))).toBe(true);
		expect(painted.some(([color, text]) => color === "mdLink" && text.includes("█"))).toBe(true);
		expect(painted).toContainEqual(["mdLink", LABEL]);
	});

	it("paints the art along a left-to-right gradient", () => {
		const positions: number[] = [];
		bannerLines(
			{
				fg: (_c, text) => text,
				ramp: (t, text) => {
					positions.push(t);
					return text;
				},
			},
			120,
		);
		expect(positions[0]).toBe(0);
		expect(Math.max(...positions)).toBe(1);
	});

	it("adds one backlog line under the notice: counts by state, zeros left out, done includes done epics", () => {
		const line = backlogStatusLine(
			plain,
			counts({ ongoing: 3, todo: 6, backlog: 44, done: 118 }, { todo: 1, ongoing: 1, done: 2 }),
		);
		expect(line).toBe("Backlog  ▶ 3 ongoing · ☐ 6 to do · ⧗ 44 proposed · ◆ 2 epics · ✓ 120 done");
		expect(backlogStatusLine(plain, counts({ todo: 1 }))).toBe("Backlog  ☐ 1 to do");
		expect(backlogStatusLine(plain, counts({}))).toBeUndefined();
		const lines = bannerLines(plain, 120, (paint) => backlogStatusLine(paint, counts({ ongoing: 1 })));
		expect(lines).toHaveLength(4);
		expect(lines[3]).toBe("Backlog  ▶ 1 ongoing");
		// An empty board adds no line.
		expect(bannerLines(plain, 120, (paint) => backlogStatusLine(paint, counts({})))).toHaveLength(3);
		for (const width of [1, 20, 36]) {
			const narrow = bannerLines(plain, width, (paint) => backlogStatusLine(paint, counts({ ongoing: 3, todo: 6 })));
			expect(narrow).toHaveLength(4);
			expect(narrow.every((row) => visibleWidth(row) <= width)).toBe(true);
		}
	});

	it("shortens the identity line by width: cwd, then model, then the label; the link stays whole until cut with …", () => {
		const line = (width: number) => bannerLines(plain, width, undefined, 1, undefined, IDENTITY)[2];
		expect(line(FULL.length)).toBe(FULL);
		expect(line(FULL.length - 1)).toBe(`v0.9.1 beta · claude-opus-5-5 · report issues: ${LABEL}`);
		expect(line(`v0.9.1 beta · claude-opus-5-5 · report issues: ${LABEL}`.length - 1)).toBe(
			`v0.9.1 beta · report issues: ${LABEL}`,
		);
		expect(line(`v0.9.1 beta · report issues: ${LABEL}`.length - 1)).toBe(`v0.9.1 beta · ${LABEL}`);
		const cut = line(30);
		expect(stripTerminalSequences(cut).endsWith("…")).toBe(true);
		expect(visibleWidth(cut)).toBe(30);
		expect(bannerLines(plain, 140)[2]).toBe(`beta · report issues: ${LABEL}`);
	});

	it("keeps one height at every width and fits each line, with the plain name below the art's width", () => {
		expect(bannerLines(plain, 30)[0]).toBe("octocode");
		for (const width of [1, 4, 20, 35, 36, 80, 200]) {
			const lines = bannerLines(plain, width);
			// A resize never changes the rows above the transcript, so it never forces a scrollback redraw by itself.
			expect(lines, `width ${width}`).toHaveLength(3);
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
		}
	});
});
