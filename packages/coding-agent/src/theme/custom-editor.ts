import { GLYPH } from "@octocodeai/octocode-common/terminal-colors";
import {
	Editor,
	type EditorOptions,
	type EditorTheme,
	isKeyRepeat,
	type Keybinding,
	markPromptRows,
	matchesKey,
	splitDoubleEscape,
	type TUI,
	visibleWidth,
} from "@octocodeai/octocode-tui";
import type { AppKeybinding, KeybindingsManager } from "../core/keybindings.ts";

/** The working status the editor draws in its top border; the terminal's `StatusIndicator` implements it. */
interface BorderStatus {
	renderInBorder(width: number): string;
	renderSpinnerInBorder(width: number): string;
}

export type CustomEditorOptions = EditorOptions & {
	/** Render working, compaction, summarization, and retry status in the editor's top border. */
	embedWorkingStatus?: boolean;
	/** Whether the editor's first row is marked as a shell prompt (OSC 133 A and B); unset: never. */
	markPrompt?: () => boolean;
};

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	private workingStatusIndicator: BorderStatus | undefined;
	public readonly embedWorkingStatus: boolean;
	private readonly markPrompt: (() => boolean) | undefined;
	public actionHandlers: Map<AppKeybinding, () => void> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	public onPasteImage?: () => void;
	/**
	 * A complete bracketed paste arrives here first; a returned string is inserted in its place. A promise (a paste that
	 * needs the file system) holds later input until it settles, so keys keep their order.
	 */
	public onPasteText?: (text: string) => string | undefined | Promise<string | undefined>;
	/** Input that arrived while an asynchronous paste rewrite was pending, replayed in order. */
	private heldInput: string[] | undefined;
	/** Up in an empty editor without autocomplete; return true to take it, false to browse prompt history as usual. */
	public onEmptyUp?: () => boolean;
	/** `?` typed in an empty editor (the shortcut list); the key is consumed and nothing is inserted. */
	public onEmptyQuestion?: () => void;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
		super(tui, theme, options);
		this.keybindings = keybindings;
		this.embedWorkingStatus = options?.embedWorkingStatus ?? false;
		this.markPrompt = options?.markPrompt;
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		return this.markPrompt?.() ? markPromptRows(lines) : lines;
	}

	setWorkingStatusIndicator(indicator: BorderStatus | undefined): void {
		this.workingStatusIndicator = indicator;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		if (!this.embedWorkingStatus || !this.workingStatusIndicator || width <= 0) {
			return super.renderTopBorder(width, hiddenLineCount);
		}

		let status = this.workingStatusIndicator.renderInBorder(Math.max(1, width - 5));
		let statusWidth = visibleWidth(status);
		if (statusWidth === 0) return super.renderTopBorder(width, hiddenLineCount);

		const overflowLabel = hiddenLineCount > 0 ? ` ${GLYPH.up} ${hiddenLineCount} more ` : undefined;
		const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
		const overflowStart = Math.floor((width - overflowLabelWidth) / 2);
		const canFitOverflow = () =>
			overflowLabel !== undefined && overflowLabelWidth + 2 <= width && overflowStart - (3 + statusWidth + 1) >= 1;

		if (overflowLabel && !canFitOverflow()) {
			status = this.workingStatusIndicator.renderSpinnerInBorder(width);
			statusWidth = visibleWidth(status);
		}

		if (canFitOverflow()) {
			const leftBlockWidth = 3 + statusWidth + 1;
			return (
				this.borderColor(`${GLYPH.rule.repeat(2)} `) +
				status +
				this.borderColor(
					` ${GLYPH.rule.repeat(overflowStart - leftBlockWidth)}${overflowLabel}${GLYPH.rule.repeat(width - overflowStart - overflowLabelWidth)}`,
				)
			);
		}

		if (width >= statusWidth + 5) {
			return (
				this.borderColor(`${GLYPH.rule.repeat(2)} `) +
				status +
				this.borderColor(` ${GLYPH.rule.repeat(width - statusWidth - 4)}`)
			);
		}

		status = this.workingStatusIndicator.renderSpinnerInBorder(width);
		statusWidth = visibleWidth(status);
		const prefixWidth = Math.min(3, Math.max(0, width - statusWidth));
		return (
			this.borderColor(GLYPH.rule.repeat(prefixWidth)) +
			status +
			this.borderColor(GLYPH.rule.repeat(Math.max(0, width - prefixWidth - statusWidth)))
		);
	}

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	/** The paste with its text replaced by `onPasteText`, when the read holds one whole bracketed paste. */
	private rewriteBracketedPaste(data: string): string | undefined | Promise<string | undefined> {
		const start = "\x1b[200~";
		const end = "\x1b[201~";
		if (!this.onPasteText || !data.startsWith(start) || !data.endsWith(end)) return undefined;
		const content = data.slice(start.length, -end.length);
		if (content.includes(start) || content.includes(end)) return undefined;
		const wrap = (replacement: string | undefined) =>
			replacement === undefined ? undefined : `${start}${replacement}${end}`;
		const replacement = this.onPasteText(content);
		return replacement instanceof Promise ? replacement.then(wrap) : wrap(replacement);
	}

	/** Whether `handleInput` passes printable `char` straight to the editor: no app or feature key takes it. */
	private reachesEditor(char: string): boolean {
		const appKeys: Keybinding[] = [
			"app.clipboard.pasteImage",
			"app.interrupt",
			"app.exit",
			"tui.editor.historyPrevious",
			"tui.editor.historyNext",
			...this.actionHandlers.keys(),
		];
		if (this.onEmptyUp) appKeys.push("tui.editor.cursorUp");
		if (char === "?" && this.takesQuestionMark()) return false;
		// A typed ASCII character: the bindings it matches are known, most often none.
		const typed = this.keybindings.typedBindings(char);
		if (typed) return !appKeys.some((action) => typed.has(action));
		return !appKeys.some((action) => this.keybindings.matches(char, action));
	}

	/** Whether `data` is a key the app acts on here: not Ctrl+D with text (delete) nor Ctrl+P/N in an open list (move). */
	private isAppKey(data: string): boolean {
		if (this.isShowingAutocomplete() && (matchesKey(data, "ctrl+p") || matchesKey(data, "ctrl+n"))) return false;
		const appKeys: Keybinding[] = ["app.clipboard.pasteImage", "app.interrupt", ...this.actionHandlers.keys()];
		if (this.getText().length === 0) appKeys.push("app.exit");
		return appKeys.some((action) => this.keybindings.matches(data, action));
	}

	private takesQuestionMark(): boolean {
		return this.onEmptyQuestion !== undefined && this.getText().length === 0;
	}

	protected override typedRunInput(): (data: string) => void {
		return CustomEditor.prototype.handleInput;
	}

	/**
	 * The characters before the first app or feature key reach the editor at once; that key goes through `handleInput`
	 * alone and ends the call, since it may open a selector or overlay. Returns how much of `text` was handled.
	 */
	protected override insertTypedRun(text: string): number {
		let run = 0;
		for (const char of text) {
			if (this.reachesEditor(char)) {
				run += char.length;
				continue;
			}
			if (run > 0) return super.insertTypedRun(text.slice(0, run));
			CustomEditor.prototype.handleInput.call(this, char);
			return char.length;
		}
		return run > 0 ? super.insertTypedRun(text) : 0;
	}

	handleInput(data: string): void {
		if (this.heldInput) {
			this.heldInput.push(data);
			return;
		}
		// Two Escapes that arrived in one read are two key presses, not Ctrl+Alt+[ (aborts and double-Esc need them).
		const presses = splitDoubleEscape(data);
		if (presses.length > 1) {
			for (const press of presses) this.handleInput(press);
			return;
		}
		const pasted = this.rewriteBracketedPaste(data);
		if (pasted instanceof Promise) {
			const held: string[] = [];
			this.heldInput = held;
			const settle = (replacement: string | undefined) => {
				this.heldInput = undefined;
				super.handleInput(replacement ?? data);
				for (const input of held) this.handleInput(input);
				// No key event follows an asynchronous settle, so the editor asks for the repaint itself.
				this.tui.requestRender();
			};
			// A failed rewrite leaves the paste as typed.
			void pasted.then(settle, () => settle(undefined));
			return;
		}
		if (pasted !== undefined) {
			super.handleInput(pasted);
			return;
		}
		// A held key repeats: an app key (interrupt, Ctrl+C, exit, any action) acts once, never again per repeat.
		if (isKeyRepeat(data) && this.isAppKey(data)) return;
		if (this.keybindings.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		// Escape/interrupt - only if autocomplete is NOT active (a list or a pending request takes Esc first)
		if (this.keybindings.matches(data, "app.interrupt")) {
			if (!this.isShowingAutocomplete() && !this.hasPendingAutocomplete()) {
				// Use dynamic onEscape if set, otherwise registered handler
				const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
				if (handler) {
					handler();
					return;
				}
			}
			// Let parent handle escape for autocomplete cancellation
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler();
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// An open list moves with Ctrl+P/Ctrl+N even though those cycle models by default.
		if (this.isShowingAutocomplete() && (matchesKey(data, "ctrl+p") || matchesKey(data, "ctrl+n"))) {
			super.handleInput(data);
			return;
		}

		// Explicit history bindings take precedence over app actions while the editor is focused.
		// This lets users bind Ctrl+P even though it cycles models by default.
		if (
			this.keybindings.matches(data, "tui.editor.historyPrevious") ||
			this.keybindings.matches(data, "tui.editor.historyNext")
		) {
			super.handleInput(data);
			return;
		}

		if (
			this.onEmptyUp &&
			this.getText().length === 0 &&
			!this.isShowingAutocomplete() &&
			this.keybindings.matches(data, "tui.editor.cursorUp") &&
			this.onEmptyUp()
		) {
			return;
		}

		if (data === "?" && this.takesQuestionMark()) {
			this.onEmptyQuestion?.();
			return;
		}

		for (const [action, handler] of this.actionHandlers) {
			if (action !== "app.interrupt" && action !== "app.exit" && this.keybindings.matches(data, action)) {
				handler();
				return;
			}
		}

		super.handleInput(data);
	}
}
