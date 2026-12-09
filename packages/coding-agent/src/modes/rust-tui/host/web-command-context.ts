import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Component, Container, TUI } from "@octocodeai/octocode-tui";

/** Only output and selectors created by this browser command belong to its response. Ordinary terminal work stays separate. */
interface CommandCapture {
	owner: symbol;
	ui: TUI;
	focused(): Component | null;
	transcript: Container;
	output: Component[];
	dialog?: { id: string; component: Component; focus: Component };
}
const webCommandContext = new AsyncLocalStorage<CommandCapture>();

export function captureCommandDialog(ui: TUI, component: Component, focus = component): void {
	const capture = webCommandContext.getStore();
	if (capture?.ui === ui) capture.dialog = { id: randomUUID(), component, focus };
}
