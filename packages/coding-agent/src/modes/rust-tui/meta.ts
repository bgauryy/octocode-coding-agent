/**
 * `host.meta` (`crates/octocode-tui/WIRE.md` §4.2): who the host is, the theme resolved to
 * colours, the terminal's capabilities and every display setting the client draws with. The TS detection rules stay the
 * policy; the client reads no environment and no settings itself.
 */

import { homedir } from "node:os";
import {
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	type TerminalHostMeta,
	type TerminalHostSettings,
	U16_MAX,
	U32_MAX,
	U64_MAX,
	type WarningEntry,
} from "@octocodeai/octocode-contracts";
import { setEmojiMarks } from "@octocodeai/octocode-common/terminal-colors";
import {
	detectMultiplexer,
	getCapabilities,
	getTerminalColorMode,
	hasTmuxSession,
	mouseCaptureMessage,
	resolveEscapeTimeoutMs,
	resolvePasteTimeoutMs,
	setKeybindings,
	terminalSelectionHint,
	terminalWheelModel,
	tmuxClientTerminalNames,
	tmuxPaneAllowsPassthrough,
} from "@octocodeai/octocode-tui";
import { nextStepsEnabled } from "./next-steps.ts";
import { VERSION } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { startupStrip } from "../../core/startup/strip.ts";
import { startupBacklogCounts } from "../../octocode/ui/backlog-status.ts";
import { isWSL } from "../../utils/wsl.ts";
import { applyCapabilityOverrides, type ClientTheme } from "./theme.ts";

export type TerminalStartup = NonNullable<TerminalHostMeta["startup"]>;
export type StartupReason = TerminalStartup["reason"];
type ImageProtocol = NonNullable<TerminalHostMeta["terminal"]["imageProtocol"]>;
type Multiplexer = NonNullable<TerminalHostMeta["terminal"]["multiplexer"]>;

/**
 * The multiplexer the client runs in, with what the TS rules know of it: whether a DCS passthrough reaches the terminal
 * outside (tmux: a live session whose pane allows it; screen: inside a session) and, under tmux, the attached client's
 * terminal. The tmux answers come from the caches `primeTmuxCaches` fills; before it has answered they read as
 * unknown (no passthrough, no client terminal). Undefined outside a multiplexer.
 */
export function multiplexerFacts(env: NodeJS.ProcessEnv = process.env): Multiplexer | undefined {
	const kind = detectMultiplexer(env);
	if (kind === null) return undefined;
	if (kind !== "tmux") return { kind, passthrough: kind === "screen" && Boolean(env.STY) };
	const live = hasTmuxSession(env);
	const clientTerm = live ? tmuxClientTerminalNames(env)[0] : undefined;
	return {
		kind,
		passthrough: live && tmuxPaneAllowsPassthrough(env),
		...(clientTerm && clientTerm.length <= 128 ? { clientTerm } : {}),
	};
}

/**
 * The image protocol the client draws with: the one the terminal was detected with or the settings force, else sixel,
 * which only the Rust client draws, when its extras are on and `OCTOCODE_IMAGE_PROTOCOL=sixel` asks for it. A
 * `terminal.images: false` setting means none.
 */
function imageProtocol(settings: SettingsManager): ImageProtocol | undefined {
	applyCapabilityOverrides(settings);
	if (settings.getTerminalCapabilityOverrides().images === null) return undefined;
	const detected = getCapabilities().images;
	if (detected === "kitty" || detected === "iterm2") return detected;
	return settings.getRustTuiExtras() && process.env.OCTOCODE_IMAGE_PROTOCOL?.toLowerCase() === "sixel"
		? "sixel"
		: undefined;
}

/** `value` as a whole number in `[min, max]`: the client decodes these into Rust unsigned integers. */
const bounded = (value: number, min: number, max: number): number =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : value > 0 ? max : min;

/**
 * Every display setting, as `core/settings-defaults.ts` and the environment resolve them now. The mouse notices name
 * `keybindings`' mouse toggle. A `--verbose` start shows the startup header and details
 * whatever `quietStartup` says (`shouldShowStartupHeader`).
 */
export function hostSettings(
	settings: SettingsManager,
	keybindings?: KeybindingsManager,
	options: { verbose?: boolean } = {},
): TerminalHostSettings {
	applyCapabilityOverrides(settings);
	setEmojiMarks(settings.getEmojiMarks());
	if (keybindings) setKeybindings(keybindings);
	const wheel = settings.getFullscreenWheelScrollLines();
	const screenReader = settings.isScreenReaderActive();
	const extras = settings.getRustTuiExtras();
	return {
		reducedMotion: settings.isReduceMotionActive(),
		screenReader,
		showTerminalProgress: settings.getShowTerminalProgress(),
		quietStartup: options.verbose ? false : settings.getQuietStartup(),
		hideThinkingBlock: settings.getHideThinkingBlock(),
		showImages: settings.getShowImages(),
		imageWidthCells: bounded(settings.getImageWidthCells(), 1, U16_MAX),
		outputPad: settings.getOutputPad(),
		editorPaddingX: bounded(settings.getEditorPaddingX(), 0, U16_MAX),
		autocompleteMaxVisible: bounded(settings.getAutocompleteMaxVisible(), 1, U16_MAX),
		doubleEscapeAction: settings.getDoubleEscapeAction(),
		treeFilterMode: settings.getTreeFilterMode(),
		codeBlockIndent: settings.getCodeBlockIndent(),
		mermaidRendering: settings.getMermaidRenderingMode() === "off" ? "off" : "final",
		wheelScrollLines: wheel === "auto" ? "auto" : bounded(wheel, 1, U64_MAX),
		copyOnSelect: settings.getFullscreenCopyOnSelect(),
		emojiMarks: settings.getEmojiMarks(),
		toolBands: settings.getToolBands(),
		surfaceFills: settings.getSurfaceFills(),
		showHardwareCursor: settings.getShowHardwareCursor(),
		// The setting's owner resolves `$VISUAL`, `$EDITOR` and the platform default.
		externalEditor: settings.getExternalEditorCommand(),
		fullscreenExitOutput: settings.getFullscreenExitOutput(),
		// Opt-in behaviour.
		extras,
		// Hover needs bare pointer motion, which a multiplexer does not pass on; a screen reader reads no hover.
		hover: !screenReader && detectMultiplexer() === null,
		frameQueueLimitBytes: settings.getFullscreenFrameQueueLimitBytes() ?? null,
		interaction: {
			wheelModel: terminalWheelModel(),
			scrollbar: settings.getFullscreenScrollbar(),
			kitty: process.env.OCTOCODE_TUI_KITTY !== "0",
			// The terminal package's resolvers: longer over SSH, `OCTOCODE_TUI_ESC_TIMEOUT`/`_PASTE_TIMEOUT` override.
			escTimeoutMs: bounded(Math.round(resolveEscapeTimeoutMs()), 0, U64_MAX),
			pasteTimeoutMs: bounded(Math.round(resolvePasteTimeoutMs()), 0, U64_MAX),
			mouseNotices: {
				on: mouseCaptureMessage(true),
				off: mouseCaptureMessage(false),
				selectionHint: terminalSelectionHint(),
			},
		},
	};
}

interface MetaInput {
	session: AgentSession;
	cwd: string;
	/** The theme resolved for the client (`ClientThemeState.resolve`). */
	theme: ClientTheme;
	/** `startupFacts`, read once by the caller. */
	startup: TerminalStartup;
	/** The warnings registry's entries now. */
	warnings?: readonly WarningEntry[];
	keybindings: KeybindingsManager;
	/** The CLI's `--verbose`: the startup header shows whatever `quietStartup` says. */
	verbose?: boolean;
}

/** The keybindings the user resolved, each as an array of key ids (`keybindings.json` spelling). */
function bindings(keybindings: KeybindingsManager): Record<string, string[]> {
	return Object.fromEntries(
		Object.entries(keybindings.getResolvedBindings()).map(([id, keys]) => [
			id,
			Array.isArray(keys) ? [...keys] : keys ? [keys] : [],
		]),
	);
}

/** This repository's backlog counts at session start; only the native backlog has a board. */
function backlog(session: AgentSession): NonNullable<TerminalHostMeta["startup"]>["backlog"] {
	const native = session.featureHost
		.getRegisteredCommands()
		.some((command) => command.name === "backlog" && command.sourceInfo.owner === "native");
	return native ? startupBacklogCounts(session.featureHost.createCommandContext()) : undefined;
}

function sanitizeBacklog(
	counts: NonNullable<TerminalHostMeta["startup"]>["backlog"],
): NonNullable<TerminalHostMeta["startup"]>["backlog"] {
	if (!counts) return undefined;
	const stateCounts = (row: Record<"backlog" | "todo" | "ongoing" | "done", number>) => ({
		backlog: bounded(row.backlog, 0, U32_MAX),
		todo: bounded(row.todo, 0, U32_MAX),
		ongoing: bounded(row.ongoing, 0, U32_MAX),
		done: bounded(row.done, 0, U32_MAX),
	});
	return {
		items: stateCounts(counts.items),
		epics: stateCounts(counts.epics),
		closed: bounded(counts.closed, 0, U32_MAX),
	};
}

/** What the banner says about the session start: read once per bound session, never again by a resend. */
export function startupFacts(session: AgentSession, reason: StartupReason): TerminalStartup {
	const counts = reason === "reload" ? undefined : sanitizeBacklog(backlog(session));
	return {
		reason,
		hasMessages: session.messages.length > 0,
		...(counts ? { backlog: counts } : {}),
		strip: startupStrip(session).slice(0, 8),
	};
}

function sanitizeWarning(entry: WarningEntry): WarningEntry {
	return {
		id: entry.id || "warning",
		source: entry.source,
		severity: entry.severity,
		title: entry.title,
		detail: [...entry.detail],
		...(entry.fix
			? {
					fix: {
						...(entry.fix.command !== undefined ? { command: entry.fix.command } : {}),
						...(entry.fix.url !== undefined ? { url: entry.fix.url } : {}),
					},
				}
			: {}),
		firstSeen: Number.isFinite(entry.firstSeen) ? Math.max(0, Math.round(entry.firstSeen)) : 0,
		lastSeen: Number.isFinite(entry.lastSeen) ? Math.max(0, Math.round(entry.lastSeen)) : 0,
		count: Number.isFinite(entry.count) ? Math.min(0xffffffff, Math.max(1, Math.round(entry.count))) : 1,
		...(entry.resolved !== undefined ? { resolved: entry.resolved } : {}),
	};
}

export function hostMeta(input: MetaInput): TerminalHostMeta {
	const { session } = input;
	const settings = session.settingsManager;
	const capabilities = getCapabilities();
	const protocol = imageProtocol(settings);
	const sessionName = session.sessionManager.getSessionName();
	const sessionFile = session.sessionManager.getSessionFile();
	const multiplexer = multiplexerFacts();
	return {
		type: "host.meta",
		...(nextStepsEnabled(session) && { nextSteps: true as const }),
		protocol: TERMINAL_BRIDGE_PROTOCOL_VERSION,
		version: VERSION,
		cwd: input.cwd,
		home: homedir(),
		sessionId: session.sessionId,
		...(sessionName ? { sessionName } : {}),
		...(sessionFile ? { sessionFile } : {}),
		theme: input.theme,
		settings: hostSettings(settings, input.keybindings, { verbose: input.verbose }),
		startup: input.startup,
		...(input.warnings?.length ? { warnings: input.warnings.map(sanitizeWarning) } : {}),
		keybindings: bindings(input.keybindings),
		// The client keeps WSL's own key defaults and display text apart from Linux.
		platform: isWSL() ? "wsl" : process.platform,
		terminal: {
			hyperlinks: capabilities.hyperlinks,
			images: settings.getShowImages() && protocol !== undefined,
			...(protocol ? { imageProtocol: protocol } : {}),
			...(multiplexer ? { multiplexer } : {}),
			colorMode: getTerminalColorMode(capabilities),
			kittyPlaceholders: capabilities.kittyPlaceholders === true,
		},
	};
}
