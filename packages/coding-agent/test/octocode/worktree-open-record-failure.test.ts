import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/core/features/index.ts";
import { openInTmux } from "../../src/octocode/worktrees/open.ts";

describe("openInTmux", () => {
	it("still reports the opening when recording who opened it throws", async () => {
		const notices: string[] = [];
		const ctx = { hasUI: true, ui: { notify: (t: string) => void notices.push(t) } } as unknown as CommandContext;
		await openInTmux("w", "/tmp", { placement: "window" }, ctx, {
			inTmux: true,
			env: { TMUX: "/sock,1,0" },
			invocation: () => ({ command: "octocode", prefix: [] }),
			tmux: { runner: async () => "@1\n" },
			opener: () => ({ id: "a" }),
			openings: { db: { throwing: true } } as never,
		});
		const text = notices.join("\n");
		expect(text).toContain("Opened Octocode in tmux");
		expect(text).toContain("could not record");
	});

	it("opens a worktree in cmux when CMUX_WORKSPACE_ID is present outside tmux", async () => {
		const notices: string[] = [];
		const ctx = { hasUI: true, ui: { notify: (t: string) => void notices.push(t) } } as unknown as CommandContext;
		await openInTmux("feat", "/tmp/feat", { placement: "window" }, ctx, {
			inTmux: false,
			env: { CMUX_WORKSPACE_ID: "workspace:1" },
			invocation: () => ({ command: "octocode", prefix: [] }),
			cmux: { runner: async () => "OK workspace:9\n" },
		});
		expect(notices.join("\n")).toContain("Opened Octocode in cmux workspace workspace:9");
	});
});
