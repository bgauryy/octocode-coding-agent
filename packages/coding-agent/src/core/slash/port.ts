/**
 * What a slash handler asks of its host: statuses, warnings, errors, confirmations and the pickers it may open. The
 * terminal UIs implement it; handlers import nothing from either UI.
 */

import type { Model } from "@octocodeai/octocode-ai/compat";
import type { AgentSession } from "../agent-session.ts";
import type { SettingsManager } from "../settings-manager.ts";

export interface SlashPort {
	readonly session: AgentSession;
	readonly settingsManager: SettingsManager;
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
	/** Resolves true when the user accepts. */
	confirm(title: string, message: string): Promise<boolean>;
	/** Resolves the chosen label, or undefined when dismissed. */
	select(title: string, options: string[]): Promise<string | undefined>;
	/** Opens the model picker with an optional search. */
	openModelPicker(query?: string): void | Promise<void>;
	/** Opens the effort picker; resolves when it closes. */
	openThinkingPicker(): Promise<void>;
	/** The exact model a search term names, refreshing catalogs when needed. */
	findExactModelMatch(term: string): Promise<Model<any> | undefined>;
	warnAboutAnthropicSubscriptionAuth(model?: Model<any>): Promise<void>;
	/** The model or thinking level changed: refresh what shows it. */
	modelChanged(): void;
	render(): void;
}
