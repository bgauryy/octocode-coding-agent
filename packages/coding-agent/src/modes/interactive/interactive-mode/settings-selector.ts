/**
 * The live interface settings of /settings: shows the current settings and applies each change to the session and the
 * terminal UI.
 */

import { animationClock, setEmojiMarks, TuiAltScreen } from "@octocodeai/octocode-tui";
import { getApplicationPort } from "../../../core/application/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "../../../core/defaults.ts";
import { configureHttpDispatcher, formatHttpIdleTimeoutMs } from "../../../core/http-dispatcher.ts";
import { SettingsSelectorComponent } from "../components/settings-selector.ts";
import { ToolExecutionComponent } from "../components/tool-execution.ts";
import { AssistantMessageComponent } from "../components/assistant-message.ts";
import { UserMessageComponent } from "../components/user-message.ts";
import { SYSTEM_THEME_NAME } from "../../../theme/system-theme.ts";
import { getAvailableThemes } from "../../../theme/theme.ts";
import type { InteractiveModeHost } from "./host.ts";

/** Interactive-mode members used by the live settings list. */
type SettingsSelectorHost = Pick<
	InteractiveModeHost,
	| "activeStatusIndicator"
	| "applyFullscreenScrollbarSetting"
	| "chatContainer"
	| "defaultEditor"
	| "editor"
	| "uiStore"
	| "pendingMessagesContainer"
	| "rebuildChatFromMessages"
	| "renderer"
	| "session"
	| "settingsManager"
	| "setupAutocompleteProvider"
	| "showStatus"
	| "statusContainer"
	| "switchTuiMode"
	| "themeController"
	| "ui"
	| "updateEditorBorderColor"
>;

/** The interface and session settings that apply to the running terminal at once; `done` closes the list. */
export function createLiveSettingsSelector(host: SettingsSelectorHost, done: () => void): SettingsSelectorComponent {
	const defaultProvider = host.settingsManager.getDefaultProvider();
	const defaultModelId = host.settingsManager.getDefaultModel();
	const defaultModel = defaultProvider && defaultModelId ? `${defaultProvider}/${defaultModelId}` : "not set";
	const selector = new SettingsSelectorComponent(
		{
			defaultModel,
			currentModel: host.session.model,
			availableDefaultModels: host.session.modelRuntime.getAvailableSnapshot(),
			showImages: host.settingsManager.getShowImages(),
			imageWidthCells: host.settingsManager.getImageWidthCells(),
			autoResizeImages: host.settingsManager.getImageAutoResize(),
			blockImages: host.settingsManager.getBlockImages(),
			enableSkillCommands: host.settingsManager.getEnableSkillCommands(),
			steeringMode: host.session.steeringMode,
			followUpMode: host.session.followUpMode,
			transport: host.settingsManager.getTransport(),
			httpIdleTimeoutMs: host.settingsManager.getHttpIdleTimeoutMs(),
			cacheWarmingMode: host.settingsManager.getCacheWarmingMode(),
			cachePreferences: host.settingsManager.getCachePreferences(),
			thinkingLevel: host.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
			availableThinkingLevels: [...THINKING_LEVEL_OPTIONS],
			modelThinkingLevels: host.settingsManager.getAllModelThinkingLevels(),
			currentTheme: host.themeController.getThemeSelection() || SYSTEM_THEME_NAME,
			terminalTheme: host.themeController.getTerminalTheme(),
			availableThemes: getAvailableThemes(),
			hideThinkingBlock: host.uiStore.getState().view.hideThinking,
			mermaidRenderingMode: host.settingsManager.getMermaidRenderingMode(),
			collapseChangelog: host.settingsManager.getCollapseChangelog(),
			enableInstallTelemetry: host.settingsManager.getEnableInstallTelemetry(),
			doubleEscapeAction: host.settingsManager.getDoubleEscapeAction(),
			treeFilterMode: host.settingsManager.getTreeFilterMode(),
			showHardwareCursor: host.settingsManager.getShowHardwareCursor(),
			showCacheMissNotices: host.settingsManager.getShowCacheMissNotices(),
			editorPaddingX: host.settingsManager.getEditorPaddingX(),
			outputPad: host.settingsManager.getOutputPad(),
			autocompleteMaxVisible: host.settingsManager.getAutocompleteMaxVisible(),
			quietStartup: host.settingsManager.getQuietStartup(),
			clearOnShrink: host.settingsManager.getClearOnShrink(),
			showTerminalProgress: host.settingsManager.getShowTerminalProgress(),
			reduceMotion: host.settingsManager.getReduceMotion(),
			emojiMarks: host.settingsManager.getEmojiMarks(),
			tuiMode: host.ui.mode,
			fullscreenExitOutput: host.settingsManager.getFullscreenExitOutput(),
			fullscreenScrollbar: host.settingsManager.getFullscreenScrollbar(),
			fullscreenCopyOnSelect: host.settingsManager.getFullscreenCopyOnSelect(),
			fullscreenWheelScrollLines: host.settingsManager.getFullscreenWheelScrollLines(),
			warnings: host.settingsManager.getWarnings(),
			requestsPerMinute: host.settingsManager.getRequestsPerMinute(),
		},
		{
			onShowImagesChange: (enabled) => {
				host.settingsManager.setShowImages(enabled);
				for (const child of host.chatContainer.children) {
					if (
						child instanceof ToolExecutionComponent ||
						child instanceof AssistantMessageComponent ||
						child instanceof UserMessageComponent
					) {
						child.setShowImages(enabled);
					}
				}
			},
			onImageWidthCellsChange: (width) => {
				host.settingsManager.setImageWidthCells(width);
				for (const child of host.chatContainer.children) {
					if (
						child instanceof ToolExecutionComponent ||
						child instanceof AssistantMessageComponent ||
						child instanceof UserMessageComponent
					) {
						child.setImageWidthCells(width);
					}
				}
			},
			onAutoResizeImagesChange: (enabled) => {
				host.settingsManager.setImageAutoResize(enabled);
			},
			onBlockImagesChange: (blocked) => {
				host.settingsManager.setBlockImages(blocked);
			},
			onEnableSkillCommandsChange: (enabled) => {
				host.settingsManager.setEnableSkillCommands(enabled);
				host.setupAutocompleteProvider();
			},
			onSteeringModeChange: (mode) => {
				getApplicationPort(host.session).invoke("setSteeringMode", mode);
			},
			onFollowUpModeChange: (mode) => {
				getApplicationPort(host.session).invoke("setFollowUpMode", mode);
			},
			onTransportChange: (transport) => {
				host.settingsManager.setTransport(transport);
				host.session.agent.transport = transport;
			},
			onHttpIdleTimeoutMsChange: (timeoutMs) => {
				host.settingsManager.setHttpIdleTimeoutMs(timeoutMs);
				configureHttpDispatcher(timeoutMs);
				host.showStatus(`HTTP idle timeout: ${formatHttpIdleTimeoutMs(timeoutMs)}`);
			},
			onCacheWarmingModeChange: (mode) => {
				getApplicationPort(host.session).invoke("setCacheWarmingMode", mode);
				host.showStatus(`Cache warming: ${mode}`);
			},
			onCachePreferenceChange: (field, value) => {
				host.settingsManager.setCachePreference(field, value);
				host.showStatus("Cache preference saved. Use /status to inspect effective retention.");
			},
			onModelThinkingLevelChange: (provider, modelId, level) => {
				host.settingsManager.setModelThinkingLevel(provider, modelId, level);
				// If the override is for the current model, apply it to the session too
				const current = host.session.model;
				if (current && current.provider === provider && current.id === modelId) {
					getApplicationPort(host.session).invoke("setThinkingLevel", level);
					host.updateEditorBorderColor();
				}
			},
			onModelThinkingLevelRemove: (provider, modelId) => {
				host.settingsManager.removeModelThinkingLevel(provider, modelId);
				// If the override was for the current model, revert to global default
				const current = host.session.model;
				if (current && current.provider === provider && current.id === modelId) {
					const globalDefault = host.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
					getApplicationPort(host.session).invoke("setThinkingLevel", globalDefault);
					host.updateEditorBorderColor();
				}
			},
			onThemeChange: (themeSetting) => {
				host.settingsManager.setTheme(themeSetting);
				host.themeController.setThemeSetting(themeSetting);
			},
			onThemePreview: (themeName) => host.themeController.preview(themeName),
			onHideThinkingBlockChange: (hidden) => {
				host.uiStore.getState().setHideThinking(hidden);
				host.settingsManager.setHideThinkingBlock(hidden);
			},
			onMermaidRenderingModeChange: (mode) => {
				host.settingsManager.setMermaidRenderingMode(mode);
				host.chatContainer.invalidate();
				host.ui.requestRender();
			},
			onShowCacheMissNoticesChange: (shown) => {
				host.settingsManager.setShowCacheMissNotices(shown);
				host.rebuildChatFromMessages();
			},
			onCollapseChangelogChange: (collapsed) => {
				host.settingsManager.setCollapseChangelog(collapsed);
			},
			onEnableInstallTelemetryChange: (enabled) => {
				host.settingsManager.setEnableInstallTelemetry(enabled);
			},
			onQuietStartupChange: (quiet) => {
				host.settingsManager.setQuietStartup(quiet);
			},
			onDoubleEscapeActionChange: (action) => {
				host.settingsManager.setDoubleEscapeAction(action);
			},
			onTreeFilterModeChange: (mode) => {
				host.settingsManager.setTreeFilterMode(mode);
			},
			onShowHardwareCursorChange: (enabled) => {
				host.settingsManager.setShowHardwareCursor(enabled);
				host.ui.setShowHardwareCursor(enabled);
			},
			onEditorPaddingXChange: (padding) => {
				host.settingsManager.setEditorPaddingX(padding);
				host.defaultEditor.setPaddingX(padding);
				if (host.editor !== host.defaultEditor && host.editor.setPaddingX !== undefined) {
					host.editor.setPaddingX(padding);
				}
			},
			onOutputPadChange: (padding) => {
				host.settingsManager.setOutputPad(padding);
				// The view binder pads the live rows and asks for the frame.
				host.uiStore.getState().setOutputPad(padding);
			},
			onAutocompleteMaxVisibleChange: (maxVisible) => {
				host.settingsManager.setAutocompleteMaxVisible(maxVisible);
				host.defaultEditor.setAutocompleteMaxVisible(maxVisible);
				if (host.editor !== host.defaultEditor && host.editor.setAutocompleteMaxVisible !== undefined) {
					host.editor.setAutocompleteMaxVisible(maxVisible);
				}
			},
			onClearOnShrinkChange: (enabled) => {
				host.settingsManager.setClearOnShrink(enabled);
				host.ui.setClearOnShrink(enabled);
				if (!enabled && !host.activeStatusIndicator) {
					host.statusContainer.clear();
				}
			},
			onShowTerminalProgressChange: (enabled) => {
				host.settingsManager.setShowTerminalProgress(enabled);
			},
			onReduceMotionChange: (value) => {
				host.settingsManager.setReduceMotion(value);
				animationClock.setReducedMotion(host.settingsManager.isReduceMotionActive());
			},
			onEmojiMarksChange: (enabled) => {
				host.settingsManager.setEmojiMarks(enabled);
				setEmojiMarks(enabled);
			},
			onTuiModeChange: (mode) => {
				if (!host.switchTuiMode(mode)) {
					selector.getSettingsList().updateValue("tui-mode", host.ui.mode);
					host.showStatus("Close active overlays before changing TUI mode");
					return;
				}
				host.settingsManager.setTuiMode(mode);
				if (!host.activeStatusIndicator) host.statusContainer.clear();
				host.showStatus(`TUI mode: ${mode}`);
			},
			onFullscreenExitOutputChange: (output) => {
				host.settingsManager.setFullscreenExitOutput(output);
			},
			onFullscreenScrollbarChange: (mode) => {
				host.settingsManager.setFullscreenScrollbar(mode);
				host.applyFullscreenScrollbarSetting();
			},
			onFullscreenCopyOnSelectChange: (enabled) => {
				host.settingsManager.setFullscreenCopyOnSelect(enabled);
				if (host.renderer instanceof TuiAltScreen) host.renderer.setCopyOnSelect(enabled);
			},
			onFullscreenWheelScrollLinesChange: (lines) => {
				host.settingsManager.setFullscreenWheelScrollLines(lines);
				if (host.renderer instanceof TuiAltScreen) host.renderer.setWheelScrollLines(lines);
			},
			onRequestsPerMinuteChange: (limit) => {
				// Save where the shown value comes from: a workspace limit would hide a global change.
				const settings = host.settingsManager;
				const fromWorkspace = settings.getProjectSettings().requestsPerMinute === settings.getRequestsPerMinute();
				settings.setRequestsPerMinute(fromWorkspace ? "project" : "global", limit);
			},
			onWarningsChange: (warnings) => {
				host.settingsManager.setWarnings(warnings);
			},
			onCancel: () => {
				done();
				host.ui.requestRender();
			},
		},
	);
	return selector;
}
