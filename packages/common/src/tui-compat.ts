/**
 * Minimal pure-TS compatibility exports for non-interactive modules (`export-html`, `octocode/ui`, `core/keybindings`)
 * after the deletion of `@octocodeai/octocode-tui`. The interactive terminal UI is now `crates/octocode-tui` (Rust).
 */

export * from "./ansi.ts";
export * from "./multiplexer.ts";
export * from "./terminal-capabilities.ts";
export * from "./terminal-colors.ts";
export { fuzzyFilter, fuzzyScore } from "./terminal-text.ts";
export * from "./terminal-types.ts";
export * from "./terminal-width.ts";

import { stripTerminalSequences } from "./ansi.ts";
import type { Component } from "./terminal-types.ts";

export const CURSOR_MARKER = "\x1b_pi:c\x07";

export function stripAnsi(text: string): string {
	return stripTerminalSequences(text);
}

export function isScreenOwned(): boolean {
	return false;
}

export function getNativeClipboard(): undefined {
	return undefined;
}

export function matchesKey(_data: string, _key: string): boolean {
	return false;
}

export function isKeyRelease(_data: string): boolean {
	return false;
}

export function parseKey(_data: string): string | undefined {
	return undefined;
}

export function formatKeyText(key: string): string {
	return key;
}

export function splitDoubleEscape(data: string): string[] {
	return [data];
}

export function markPromptRows(rows: string[]): string[] {
	return rows;
}

export const TUI_KEYBINDINGS: Record<string, string | string[]> = {};

export class KeybindingsManager {
	static create(): KeybindingsManager {
		return new KeybindingsManager();
	}
	matches(_data: string, _action: string): boolean {
		return false;
	}
	getKeys(_action: string): string[] {
		return [];
	}
}

let activeKeybindings = KeybindingsManager.create();
export function setKeybindings(kb: KeybindingsManager): void {
	activeKeybindings = kb;
}
export function getKeybindings(): KeybindingsManager {
	return activeKeybindings;
}

export class HighlightCache {
	clear(): void {}
}

export class Text implements Component {
	private text: string;
	constructor(text = "", _padX = 0, _padY = 0) {
		this.text = text;
	}
	setText(text: string): void {
		this.text = text;
	}
	render(_width: number): string[] {
		return this.text.split("\n");
	}
	invalidate(): void {}
}

export class ThemedText extends Text {}
export class TruncatedText extends Text {}
export class VisualLinePreview extends Text {}

export class Spacer implements Component {
	private lines: number;
	constructor(lines = 1) {
		this.lines = lines;
	}
	render(_width: number): string[] {
		return Array.from({ length: this.lines }, () => "");
	}
	invalidate(): void {}
}

export class Container implements Component {
	children: Component[] = [];
	addChild(child: Component): void {
		this.children.push(child);
	}
	removeChild(child: Component): void {
		const idx = this.children.indexOf(child);
		if (idx !== -1) this.children.splice(idx, 1);
	}
	clear(): void {
		this.children.length = 0;
	}
	render(width: number): string[] {
		return this.children.flatMap((c) => c.render(width));
	}
	invalidate(): void {
		for (const c of this.children) c.invalidate();
	}
}

export class Box extends Container {}
export class VStack extends Container {}
export class HStack extends Container {}
export class Stack extends Container {}
export class ScrollView extends Container {}

export class Lines implements Component {
	private rows: string[];
	constructor(rows: string[] = []) {
		this.rows = rows;
	}
	render(_width: number): string[] {
		return this.rows;
	}
	invalidate(): void {}
}

export class Markdown extends Text {}
export class Input extends Text {}
export class Editor extends Text {}
export class ListView extends Container {}
export class SelectList extends Container {}
export class SettingsList extends Container {}

export function isKeyRepeat(_data: string): boolean {
	return false;
}

export function renderChanged(_target?: unknown): void {}

export function trackRenderChanges<T>(target: T): T {
	return target;
}

export function watchSelection(_cb?: unknown): () => void {
	return () => {};
}

export class TitlePainter {
	setTitle(_title: string): void {}
	clear(): void {}
	dispose(): void {}
}

export function hyperlink(text: string, _url?: string): string {
	return text;
}

export function linkPath(path: string, label?: string): string {
	return label ?? path;
}

export function pointerClicksActive(): boolean {
	return false;
}

export const SEARCH_GLYPH = "⌕";
export const TITLE_FRAME_MS = 120;

export function titleMark(state?: string): string {
	return state === "running" ? "◒" : "⏺";
}

export function shallowEqual(a: unknown, b: unknown): boolean {
	return Object.is(a, b);
}

export class Connected extends Container {}
export class MouseRegion extends Container {}

export { getNativeFileLister, type NativeFileLister, registerNativeFileLister } from "./native-file-lister.ts";

export function isScreenReaderMode(): boolean {
	return false;
}

export function fitRows(_rows: unknown[], _width?: number): string[] {
	return [];
}

export type TUI = Container & {
	start(): void;
	stop(): void;
	requestRender(force?: boolean): void;
	setFocus(c: Component | null): void;
};
