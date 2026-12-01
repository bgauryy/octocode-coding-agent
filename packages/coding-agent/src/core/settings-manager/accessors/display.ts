import type {
	ScrollViewScrollbar,
	TerminalCapabilities,
	WheelScrollLines,
} from "@octocodeai/octocode-common/terminal-types";
import { SETTINGS_DEFAULTS } from "../../settings-defaults.ts";
import type { FullscreenExitOutput, MermaidRenderingMode, TuiMode, WarningSettings } from "../../settings-schema.ts";
import type { DisplaySettingsApi } from "../api/display.ts";
import { DEFAULT_THEME_SETTING } from "../constants.ts";
import {
	environmentLatencyFence,
	environmentWantsScreenReader,
	environmentWantsStillMotion,
} from "../motion-environment.ts";
import { ResourceSettingsAccessors } from "./resources.ts";

/** Theme, terminal, fullscreen, images, editor and markdown display, and warnings. */
export abstract class DisplaySettingsAccessors extends ResourceSettingsAccessors implements DisplaySettingsApi {
	getThemeSetting(): string {
		const value = this.settings.theme;
		if (typeof value === "string") return value;
		return DEFAULT_THEME_SETTING;
	}

	getTheme(): string | undefined {
		const theme = this.getThemeSetting();
		return theme?.includes("/") ? undefined : theme;
	}

	setTheme(theme: string): void {
		this.globalSettings.theme = theme;
		this.markModified("theme");
		this.save();
	}

	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? SETTINGS_DEFAULTS.hideThinkingBlock;
	}

	getShowCacheMissNotices(): boolean {
		return this.settings.showCacheMissNotices ?? SETTINGS_DEFAULTS.showCacheMissNotices;
	}

	setHideThinkingBlock(hide: boolean): void {
		this.globalSettings.hideThinkingBlock = hide;
		this.markModified("hideThinkingBlock");
		this.save();
	}

	setShowCacheMissNotices(show: boolean): void {
		this.globalSettings.showCacheMissNotices = show;
		this.markModified("showCacheMissNotices");
		this.save();
	}

	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities> {
		const terminal = this.settings.terminal;
		const images = terminal?.images;
		return {
			...(images === "kitty" || images === "iterm2" ? { images } : images === false ? { images: null } : {}),
			...(typeof terminal?.trueColor === "boolean" ? { trueColor: terminal.trueColor } : {}),
			...(typeof terminal?.hyperlinks === "boolean" ? { hyperlinks: terminal.hyperlinks } : {}),
		};
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? SETTINGS_DEFAULTS.terminal.showImages;
	}

	setShowImages(show: boolean): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.showImages = show;
		this.markModified("terminal", "showImages");
		this.save();
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		if (typeof width !== "number" || !Number.isFinite(width)) {
			return SETTINGS_DEFAULTS.terminal.imageWidthCells;
		}
		return Math.max(1, Math.floor(width));
	}

	setImageWidthCells(width: number): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.imageWidthCells = Math.max(1, Math.floor(width));
		this.markModified("terminal", "imageWidthCells");
		this.save();
	}

	getClearOnShrink(): boolean {
		// Settings takes precedence, then env var, then default false
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		if (process.env.OCTOCODE_CLEAR_ON_SHRINK === "1") return true;
		return SETTINGS_DEFAULTS.terminal.clearOnShrink;
	}

	setClearOnShrink(enabled: boolean): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.clearOnShrink = enabled;
		this.markModified("terminal", "clearOnShrink");
		this.save();
	}

	getReplayRows(): number {
		const rows = this.settings.terminal?.replayRows;
		return typeof rows === "number" && Number.isFinite(rows) && rows >= 0
			? Math.floor(rows)
			: SETTINGS_DEFAULTS.terminal.replayRows;
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? SETTINGS_DEFAULTS.terminal.showTerminalProgress;
	}

	setShowTerminalProgress(enabled: boolean): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.showTerminalProgress = enabled;
		this.markModified("terminal", "showTerminalProgress");
		this.save();
	}

	/** The stored choice: `true`, `false` or `"auto"` (follow the environment: see `environmentWantsStillMotion`). */
	getReduceMotion(): boolean | "auto" {
		const value = this.settings.terminal?.reduceMotion;
		return typeof value === "boolean" || value === "auto" ? value : SETTINGS_DEFAULTS.terminal.reduceMotion;
	}

	/** Whether motion is reduced now: screen-reader mode, else an explicit choice; `"auto"` is still when the environment asks for it. */
	isReduceMotionActive(): boolean {
		// Screen-reader text mode holds every decoration still, whatever `reduceMotion` says.
		if (this.isScreenReaderActive()) return true;
		const value = this.getReduceMotion();
		if (value !== "auto") return value;
		return environmentWantsStillMotion(process.env, process.stdout.isTTY);
	}

	setReduceMotion(value: boolean | "auto"): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.reduceMotion = value;
		this.markModified("terminal", "reduceMotion");
		this.save();
	}

	/** The stored choice: `true`, `false` or `"auto"` (follow `OCTOCODE_SCREEN_READER`). */
	getScreenReader(): boolean | "auto" {
		const value = this.settings.terminal?.screenReader;
		return typeof value === "boolean" || value === "auto" ? value : SETTINGS_DEFAULTS.terminal.screenReader;
	}

	/** Whether screen-reader text mode is on now: an explicit choice wins; `"auto"` follows the environment. */
	isScreenReaderActive(): boolean {
		const value = this.getScreenReader();
		return value === "auto" ? environmentWantsScreenReader(process.env) : value;
	}

	setScreenReader(value: boolean | "auto"): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.screenReader = value;
		this.markModified("terminal", "screenReader");
		this.save();
	}

	/** The stored choice: `true`, `false` or `"auto"` (on). */
	getLatencyFence(): boolean | "auto" {
		const value = this.settings.terminal?.latencyFence;
		return typeof value === "boolean" || value === "auto" ? value : SETTINGS_DEFAULTS.terminal.latencyFence;
	}

	/** Whether the display-lag fence runs: `OCTOCODE_LATENCY_FENCE=0|1` wins, else an explicit setting, else on. */
	isLatencyFenceActive(): boolean {
		const fromEnvironment = environmentLatencyFence(process.env);
		if (fromEnvironment !== undefined) return fromEnvironment;
		const value = this.getLatencyFence();
		return value === "auto" ? true : value;
	}

	setLatencyFence(value: boolean | "auto"): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.latencyFence = value;
		this.markModified("terminal", "latencyFence");
		this.save();
	}

	getSurfaceFills(): boolean {
		return this.settings.terminal?.surfaceFills ?? SETTINGS_DEFAULTS.terminal.surfaceFills;
	}

	setSurfaceFills(enabled: boolean): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.surfaceFills = enabled;
		this.markModified("terminal", "surfaceFills");
		this.save();
	}

	getToolBands(): boolean {
		return this.settings.terminal?.toolBands ?? SETTINGS_DEFAULTS.terminal.toolBands;
	}

	setToolBands(enabled: boolean): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.toolBands = enabled;
		this.markModified("terminal", "toolBands");
		this.save();
	}

	getEmojiMarks(): boolean {
		return this.settings.terminal?.emojiMarks ?? SETTINGS_DEFAULTS.terminal.emojiMarks;
	}

	setEmojiMarks(enabled: boolean): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.emojiMarks = enabled;
		this.markModified("terminal", "emojiMarks");
		this.save();
	}

	getTuiMode(): TuiMode {
		return this.settings.tuiMode === "regular" ? "regular" : SETTINGS_DEFAULTS.tuiMode;
	}

	setTuiMode(mode: TuiMode): void {
		this.globalSettings.tuiMode = mode;
		this.markModified("tuiMode");
		this.save();
	}

	getFullscreenExitOutput(): FullscreenExitOutput {
		return this.settings.fullscreenExitOutput === "resume-hint"
			? "resume-hint"
			: SETTINGS_DEFAULTS.fullscreenExitOutput;
	}

	setFullscreenExitOutput(output: FullscreenExitOutput): void {
		this.globalSettings.fullscreenExitOutput = output;
		this.markModified("fullscreenExitOutput");
		this.save();
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : SETTINGS_DEFAULTS.fullscreenScrollbar;
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.globalSettings.fullscreenScrollbar = mode;
		this.markModified("fullscreenScrollbar");
		this.save();
	}

	getFullscreenCopyOnSelect(): boolean {
		return this.settings.fullscreenCopyOnSelect ?? SETTINGS_DEFAULTS.fullscreenCopyOnSelect;
	}

	setFullscreenCopyOnSelect(enabled: boolean): void {
		this.globalSettings.fullscreenCopyOnSelect = enabled;
		this.markModified("fullscreenCopyOnSelect");
		this.save();
	}

	getFullscreenWheelScrollLines(): WheelScrollLines {
		const lines = this.settings.fullscreenWheelScrollLines;
		return typeof lines === "number" && Number.isFinite(lines)
			? Math.max(1, Math.min(100, Math.floor(lines)))
			: SETTINGS_DEFAULTS.fullscreenWheelScrollLines;
	}

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void {
		this.globalSettings.fullscreenWheelScrollLines =
			lines === "auto" ? lines : Math.max(1, Math.min(100, Math.floor(lines)));
		this.markModified("fullscreenWheelScrollLines");
		this.save();
	}

	/** Queued output bytes past which fullscreen frames are dropped, or undefined when frames are never dropped. */
	getFullscreenFrameQueueLimitBytes(): number | undefined {
		const kib = this.settings.fullscreenFrameQueueLimitKiB;
		if (kib === 0) return undefined;
		const limit =
			typeof kib === "number" && Number.isFinite(kib) ? kib : SETTINGS_DEFAULTS.fullscreenFrameQueueLimitKiB;
		return Math.max(64, Math.min(65536, Math.floor(limit))) * 1024;
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? SETTINGS_DEFAULTS.images.autoResize;
	}

	setImageAutoResize(enabled: boolean): void {
		this.globalSettings.images ??= {};
		this.globalSettings.images.autoResize = enabled;
		this.markModified("images", "autoResize");
		this.save();
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? SETTINGS_DEFAULTS.images.blockImages;
	}

	setBlockImages(blocked: boolean): void {
		this.globalSettings.images ??= {};
		this.globalSettings.images.blockImages = blocked;
		this.markModified("images", "blockImages");
		this.save();
	}

	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? SETTINGS_DEFAULTS.doubleEscapeAction;
	}

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.globalSettings.doubleEscapeAction = action;
		this.markModified("doubleEscapeAction");
		this.save();
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : SETTINGS_DEFAULTS.treeFilterMode;
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.globalSettings.treeFilterMode = mode;
		this.markModified("treeFilterMode");
		this.save();
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.OCTOCODE_HARDWARE_CURSOR === "1";
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.globalSettings.showHardwareCursor = enabled;
		this.markModified("showHardwareCursor");
		this.save();
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? SETTINGS_DEFAULTS.editorPaddingX;
	}

	setEditorPaddingX(padding: number): void {
		this.globalSettings.editorPaddingX = Math.max(0, Math.min(3, Math.floor(padding)));
		this.markModified("editorPaddingX");
		this.save();
	}

	getOutputPad(): 0 | 1 {
		return this.settings.outputPad === 0 ? 0 : SETTINGS_DEFAULTS.outputPad;
	}

	setOutputPad(padding: 0 | 1): void {
		this.globalSettings.outputPad = padding;
		this.markModified("outputPad");
		this.save();
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? SETTINGS_DEFAULTS.autocompleteMaxVisible;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.globalSettings.autocompleteMaxVisible = Math.max(3, Math.min(20, Math.floor(maxVisible)));
		this.markModified("autocompleteMaxVisible");
		this.save();
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? SETTINGS_DEFAULTS.markdown.codeBlockIndent;
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : SETTINGS_DEFAULTS.markdown.mermaid;
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.mermaid = mode;
		this.markModified("markdown", "mermaid");
		this.save();
	}

	getWarnings(): WarningSettings {
		return { ...this.settings.warnings };
	}

	setWarnings(warnings: WarningSettings): void {
		this.globalSettings.warnings = { ...warnings };
		this.markModified("warnings");
		this.save();
	}
}
