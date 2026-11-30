/**
 * A fatal error stops the UI and exits. The terminal restore that stopping queues (leave the alternate screen, show
 * the cursor, turn the key and paste modes off) reaches the shell first: the process exits once that output drained.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleFatalRuntimeError } from "../src/modes/interactive/interactive-mode/crash-reporting.ts";

afterEach(() => vi.restoreAllMocks());

describe("a fatal runtime error", () => {
	it("exits only after the terminal output queued by stopping the UI drained", async () => {
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		let drained!: (done: boolean) => void;
		const drainOutput = vi.fn(() => new Promise<boolean>((resolve) => (drained = resolve)));
		const order: string[] = [];
		const host = {
			showError: vi.fn(),
			uiStore: { getState: () => ({ view: { outputPad: 1 } }) },
			getCrashFeatureHint: () => undefined,
			recordCrash: () => false,
			crashReportInstructions: () => "",
			chatContainer: { addChild: vi.fn() },
			stop: vi.fn(() => order.push("stop")),
			ui: { terminal: { drainOutput } },
		};
		const handled = handleFatalRuntimeError(host as never, "Failed to create session", new Error("boom"));
		await vi.waitFor(() => expect(host.stop).toHaveBeenCalledOnce(), { timeout: 30000 });
		await Promise.resolve();
		expect(exit).not.toHaveBeenCalled();
		expect(drainOutput).toHaveBeenCalledOnce();
		drained(true);
		await handled;
		expect(exit).toHaveBeenCalledExactlyOnceWith(1);
		expect(order).toEqual(["stop"]);
	});
});
