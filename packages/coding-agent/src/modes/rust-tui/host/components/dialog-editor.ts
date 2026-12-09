/**
 * Multi-line editor component for features.
 * Supports Ctrl+G for external editor.
 */

import {
	Container,
	Editor,
	type EditorOptions,
	type Focusable,
	getKeybindings,
	Spacer,
	Text,
	type TUI,
} from "@octocodeai/octocode-tui";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import type { KeybindingsManager } from "../../../../core/keybindings.ts";
import { editInExternalEditor } from "../external-editor.ts";
import { suspendTuiForForegroundChild } from "../suspend-tui.ts";
import { getEditorTheme, theme } from "../../../../theme/theme.ts";
import { DynamicBorder } from "../../../../theme/dynamic-border.ts";
import { keyHint } from "../../../../theme/theme-tui-helpers.ts";

interface DialogEditorOptions extends EditorOptions {
	description?: string;
}

export class DialogEditorComponent extends Container implements Focusable {
	private editor: Editor;
	private onSubmitCallback: (value: string) => void;
	private onCancelCallback: () => void;
	private tui: TUI;
	private keybindings: KeybindingsManager;
	private externalEditorCommand: string;
	/** Why the external editor could not run; empty (and drawn as nothing) otherwise. */
	private notice = new Text("", 1, 0);

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.editor.focused = value;
	}

	constructor(
		tui: TUI,
		keybindings: KeybindingsManager,
		title: string,
		prefill: string | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		options?: DialogEditorOptions,
		externalEditorCommand?: string,
	) {
		super();

		this.tui = tui;
		this.keybindings = keybindings;
		this.externalEditorCommand =
			externalEditorCommand ||
			process.env.VISUAL ||
			process.env.EDITOR ||
			(process.platform === "win32" ? "notepad" : "nano");
		this.onSubmitCallback = onSubmit;
		this.onCancelCallback = onCancel;
		const { description, ...editorOptions } = options ?? {};

		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		this.addChild(new Text(theme.fg("accent", title), 1, 0));
		if (description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("text", description), 1, 0));
		}
		this.addChild(new Spacer(1));

		this.editor = new Editor(tui, getEditorTheme(), editorOptions);
		if (prefill) {
			this.editor.setText(prefill);
		}
		// Wire up Enter to submit (Shift+Enter for newlines, like the main editor)
		this.editor.onSubmit = (text: string) => {
			this.onSubmitCallback(text);
		};
		this.addChild(this.editor);

		this.addChild(new Spacer(1));

		const hint =
			keyHint("tui.select.confirm", "submit") +
			"  " +
			keyHint("tui.input.newLine", "newline") +
			"  " +
			keyHint("tui.select.cancel", "cancel") +
			`  ${keyHint("app.editor.external", "external editor")}`;
		this.addChild(new Text(hint, 1, 0));
		this.addChild(this.notice);

		this.addChild(new Spacer(1));

		this.addChild(new DynamicBorder());
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
			return;
		}

		if (this.keybindings.matches(keyData, "app.editor.external")) {
			void this.handleOpenExternalEditor();
			return;
		}

		this.editor.handleInput(keyData);
	}

	private async handleOpenExternalEditor(): Promise<void> {
		// The external editor gets pasted text in full, as the main editor sends it.
		const content = this.editor.getExpandedText();
		this.notice.setText("");
		const result = await suspendTuiForForegroundChild(this.tui, () =>
			editInExternalEditor({
				command: this.externalEditorCommand,
				content,
			}),
		);
		if (result.status === "complete") {
			this.editor.setText(result.content);
		} else if (result.error) {
			// A non-zero exit (a deliberate cancel) has no error and stays silent, as in the main editor.
			this.notice.setText(theme.fg("error", sanitizeTerminalText(`External editor failed: ${result.error}`)));
		}
	}
}
