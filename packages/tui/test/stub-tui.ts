import { Container, type Component, type TUI } from "../src/tui/exports.ts";
import type { Terminal } from "../src/terminal/types.ts";

/**
 * Minimal test-only TUI harness for live stateless component tests (`Editor`, `Markdown`, `Input`)
 * after the dead production TypeScript TUI runtime (`TuiMainScreen`) was deleted.
 */
export class StubTui extends Container {
	readonly terminal: Terminal;
	private focused: Component | null = null;
	private started = false;
	private pending = false;

	constructor(terminal: Terminal) {
		super();
		this.terminal = terminal;
	}

	start(): void {
		this.started = true;
		this.terminal.start(
			(data) => {
				this.focused?.handleInput?.(data);
			},
			() => this.requestRender(),
		);
		this.renderNow();
	}

	stop(): void {
		this.started = false;
		this.terminal.stop();
	}

	setFocus(component: Component | null): void {
		if (this.focused && "focused" in this.focused) {
			(this.focused as { focused: boolean }).focused = false;
		}
		this.focused = component;
		if (component && "focused" in component) {
			(component as { focused: boolean }).focused = true;
		}
	}

	requestRender(): void {
		if (!this.started || this.pending) return;
		this.pending = true;
		queueMicrotask(() => {
			this.pending = false;
			if (this.started) this.renderNow();
		});
	}

	private renderNow(): void {
		const lines = this.render(this.terminal.columns);
		this.terminal.write(`\x1b[2J\x1b[H${lines.join("\r\n")}`);
	}
}

export function createStubTui(terminal: Terminal): TUI {
	return new StubTui(terminal) as unknown as TUI;
}
