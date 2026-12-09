/**
 * Types shared by the terminal host and its collaborator modules.
 */

import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { Usage, PromptAttachment } from "@octocodeai/octocode-ai/compat";
import type { EditorComponent, Terminal } from "@octocodeai/octocode-tui";
import type { AgentSessionRuntimeDiagnostic } from "../../../core/agent-session-services.ts";
import type { FolderTrustAsker } from "../../../core/folder-trust.ts";
import type { SessionEntry } from "../../../core/session-manager.ts";
import type { TuiMode } from "../../../core/settings-manager.ts";
import type { SourceInfo } from "../../../core/source-info.ts";
import type { TrustChoice, TrustPromptInput } from "./components/folder-trust-prompt.ts";
import type { AuthSelectorProvider } from "./components/oauth-selector.ts";

/** A link in a status line: the status helper validates `url` (http or https) and draws it as an OSC 8 hyperlink. */
interface StatusLink {
	url: string;
	/** Shown instead of the URL; defaults to the URL. */
	label?: string;
}

/** Status text: plain strings are shown without terminal controls; links are validated by the helper. */
export type StatusText = string | readonly (string | StatusLink)[];

export interface ActiveEditor extends EditorComponent {
	getCursor?(): { line: number; col: number };
}

export type CompactionQueuedMessage = {
	text: string;
	mode: "steer" | "followUp";
	/**
	 * Carried over a session switch rather than typed during compaction. A carried message waits for the user (Enter in
	 * an empty editor, the queue list, Alt+Up, Esc); compaction and run events never send it.
	 */
	carried?: true;
};

export type CompactionCostNotice = {
	type: "compaction_cost";
	kind: "compaction" | "branch_summary";
	usage: Usage;
};

export type RenderSessionItem =
	| AgentMessage
	| Extract<SessionEntry, { type: "custom" | "usage" }>
	| CompactionCostNotice;

/** A loaded resource path and the source it was loaded from. */
export interface SourcedPath {
	path: string;
	sourceInfo?: SourceInfo;
}

/** The group a loaded resource is listed under in the startup resource listing. */
type ScopeGroupName = "user" | "project" | "path";

/** Loaded resources of one scope; package resources are grouped by package source. */
export interface ScopeGroup {
	scope: ScopeGroupName;
	paths: SourcedPath[];
	packages: Map<string, SourcedPath[]>;
}

export type LoginProviderCompletionOption = {
	id: string;
	name: string;
	authTypes: AuthSelectorProvider["authType"][];
	subscription?: boolean;
};

/**
 * Options for the terminal host's initialization.
 */
export interface InteractiveModeOptions {
	/** Diagnostics collected before the interactive TUI was initialized. */
	startupDiagnostics?: AgentSessionRuntimeDiagnostic[];
	/** Warning message if session model couldn't be restored */
	modelFallbackMessage?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: PromptAttachment[];
	/** Additional messages to send after the initial message */
	initialMessages?: string[];
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
	tuiMode?: TuiMode;
	/** Initial interactive theme setting for this invocation. */
	initialThemeSetting?: string;
	/** Builds the asker a session switch into an untrusted folder uses, given the in-session way to ask the user. */
	createFolderTrustAsker?: (prompt: (input: TrustPromptInput) => Promise<TrustChoice>) => FolderTrustAsker;
	/** Terminal implementation. Defaults to the current process terminal. */
	terminal?: Terminal;
}
