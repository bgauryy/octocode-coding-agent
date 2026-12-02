import type { TerminalCapabilities } from "@octocodeai/octocode-common/terminal-types";
import { SETTINGS_DEFAULTS } from "../../settings-defaults.ts";
import {
	environmentLatencyFence,
	environmentWantsScreenReader,
	environmentWantsStillMotion,
} from "../motion-environment.ts";
import { ResourceSettingsAccessors } from "./resources.ts";

/**
 * The `terminal` settings group: capability overrides, images, redraws, progress, motion, screen-reader mode, the
 * display-lag fence, tints and marks, and the Rust terminal UI's extras.
 */
export abstract class TerminalDisplaySettingsAccessors extends ResourceSettingsAccessors {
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

	getRustTuiExtras(): boolean {
		return this.settings.terminal?.rustTuiExtras ?? SETTINGS_DEFAULTS.terminal.rustTuiExtras;
	}

	setRustTuiExtras(enabled: boolean): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.rustTuiExtras = enabled;
		this.markModified("terminal", "rustTuiExtras");
		this.save();
	}
}
