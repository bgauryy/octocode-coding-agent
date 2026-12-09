import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { handleContextSize } from "../src/core/slash/context.ts";
import { handleThinkingCommand } from "../src/core/slash/model.ts";
import type { SlashPort } from "../src/core/slash/port.ts";

describe("host-neutral slash handlers", () => {
	it("import neither UI", () => {
		const dir = new URL("../src/core/slash/", import.meta.url);
		for (const file of readdirSync(dir)) {
			const source = readFileSync(new URL(file, dir), "utf8");
			expect(source, file).not.toMatch(/modes\/interactive|octocode-tui|packages\/tui|@octocodeai\/octocode-tui/);
		}
	});

	it("/context with a bad size warns through the port and opens nothing", async () => {
		const showWarning = vi.fn();
		const handled = await handleContextSize(
			{ session: {} as SlashPort["session"], select: vi.fn(), showStatus: vi.fn(), showWarning, render: vi.fn() },
			"banana",
		);
		expect(handled).toBe(true);
		expect(showWarning).toHaveBeenCalledOnce();
	});

	it("/effort with no selectable level reports a status", async () => {
		const showStatus = vi.fn();
		const host = {
			session: { getAvailableThinkingLevels: () => [] },
			showStatus,
			openThinkingPicker: vi.fn(),
		} as unknown as SlashPort;
		await handleThinkingCommand(host, "high");
		expect(showStatus).toHaveBeenCalledOnce();
		expect(host.openThinkingPicker).not.toHaveBeenCalled();
	});
});
