import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { Container, Text } from "@octocodeai/octocode-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
import { showLoadedResources } from "../../../src/modes/interactive/interactive-mode/loaded-resources.ts";
import { rebindCurrentSession } from "../../../src/modes/interactive/interactive-mode/session-binding.ts";
import { handleReloadCommand } from "../../../src/modes/interactive/interactive-mode/session-commands.ts";
import { getEditorSlot } from "../../../src/modes/interactive/interactive-mode/dialog-slot.ts";
import { createFakeHost } from "../../interactive-mode-host.ts";
import { createUiStore, type UiStore } from "../../../src/modes/interactive/state/store.ts";
import { initTheme } from "../../../src/theme/theme.ts";
import { createHarness, createTestUiContext } from "../harness.ts";
import { testFeatures } from "../../helpers/features.ts";

type LoadedResourcesResult<T> = { [K in keyof T]: T[K] } & { diagnostics: [] };

type LoadedResourcesContext = {
	loadedResourcesContainer: Container;
	chatContainer: Container;
	options: { verbose?: boolean };
	settingsManager: {
		getQuietStartup: () => boolean;
		isProjectTrusted: () => boolean;
		getSettings: () => Record<string, never>;
	};
	sessionManager: { getCwd: () => string };
	session: {
		promptTemplates: [];
		resourceLoader: {
			getAgentsFiles: () => LoadedResourcesResult<{ agentsFiles: Array<{ path: string }> }>;
			getSystemPromptSource: () => { path: string } | undefined;
			getAppendSystemPromptSources: () => Array<{ path: string }>;
			getSkills: () => LoadedResourcesResult<{ skills: [] }>;
			getPrompts: () => LoadedResourcesResult<{ prompts: [] }>;
			getThemes: () => LoadedResourcesResult<{ themes: [] }>;
			getFeatures: () => { features: []; errors: [] };
		};
		featureHost: {
			getCommandDiagnostics: () => [];
			getRegisteredCommands: () => [];
		};
	};
	getStartupExpansionState: () => boolean;
	shouldShowStartupDetails: () => boolean;
	formatDisplayPath: (resourcePath: string) => string;
	formatContextPath: (resourcePath: string) => string;
	getBuiltInCommandConflictDiagnostics: (featureHost: LoadedResourcesContext["session"]["featureHost"]) => [];
};

type RebindContext = {
	unsubscribe?: () => void;
	applyRuntimeSettings: () => void;
	programStatus: { reset(): void };
	renderCurrentSessionState: () => void;
	bindCurrentSessionFeatures: () => Promise<void>;
	subscribeToAgent: () => void;
	updateAvailableProviderCount: () => Promise<void>;
	updateEditorBorderColor: () => void;
	updateTerminalTitle: () => void;
};

type ReloadCommandContext = {
	uiStore: UiStore;
	session: {
		isStreaming: boolean;
		isCompacting: boolean;
		reload: (options?: { beforeSessionStart?: () => void | Promise<void> }) => Promise<void>;
		resourceLoader: { getThemes: () => { themes: [] } };
		featureHost: unknown;
		modelRegistry: { getError: () => string | undefined };
	};
	settingsManager: {
		getHttpIdleTimeoutMs: () => number;
		getHideThinkingBlock: () => boolean;
		getOutputPad: () => 0 | 1;
		getEditorPaddingX: () => number;
		getAutocompleteMaxVisible: () => number;
		getShowHardwareCursor: () => boolean;
		getClearOnShrink: () => boolean;
	};
	keybindings: { reload: () => void };
	customHeader?: unknown;
	builtInHeader?: unknown;
	editorContainer: { clear: () => void; addChild: (component: unknown) => void };
	ui: {
		setFocus: (component: unknown) => void;
		requestRender: (force?: boolean) => void;
		setShowHardwareCursor: (enabled: boolean) => void;
		setClearOnShrink: (enabled: boolean) => void;
	};
	editor: unknown;
	defaultEditor: { setPaddingX: (padding: number) => void; setAutocompleteMaxVisible: (maxVisible: number) => void };
	themeController: { applyFromSettings: () => Promise<void> };
	resetFeatureUI: () => void;
	rebuildChatFromMessages: () => void;
	setupAutocompleteProvider: () => void;
	showLoadedResources: (options: unknown) => void;
	maybeSaveImplicitProjectTrustAfterReload: () => boolean;
	showStatus: (message: string) => void;
	showWarning: (message: string) => void;
	showError: (message: string) => void;
};

type ReloadCommandContextOverrides = Omit<
	Partial<ReloadCommandContext>,
	| "uiStore"
	| "session"
	| "settingsManager"
	| "keybindings"
	| "editorContainer"
	| "ui"
	| "defaultEditor"
	| "themeController"
> & {
	hideThinkingBlock?: boolean;
	session?: Partial<ReloadCommandContext["session"]>;
	settingsManager?: Partial<ReloadCommandContext["settingsManager"]>;
	keybindings?: Partial<ReloadCommandContext["keybindings"]>;
	editorContainer?: Partial<ReloadCommandContext["editorContainer"]>;
	ui?: Partial<ReloadCommandContext["ui"]>;
	defaultEditor?: Partial<ReloadCommandContext["defaultEditor"]>;
	themeController?: Partial<ReloadCommandContext["themeController"]>;
};

function createReloadCommandContext(overrides: ReloadCommandContextOverrides = {}): ReloadCommandContext {
	const editor = overrides.editor ?? {};
	return {
		uiStore: createUiStore({ view: { hideThinking: overrides.hideThinkingBlock ?? false } }),
		session: {
			isStreaming: false,
			isCompacting: false,
			reload: async (options) => {
				await options?.beforeSessionStart?.();
			},
			resourceLoader: { getThemes: () => ({ themes: [] }) },
			featureHost: {},
			modelRegistry: { getError: () => undefined },
			...overrides.session,
		},
		settingsManager: {
			getHttpIdleTimeoutMs: () => 0,
			getHideThinkingBlock: () => false,
			getOutputPad: () => 1,
			getEditorPaddingX: () => 1,
			getAutocompleteMaxVisible: () => 10,
			getShowHardwareCursor: () => false,
			getClearOnShrink: () => false,
			...overrides.settingsManager,
		},
		keybindings: { reload: () => {}, ...overrides.keybindings },
		editorContainer: { clear: () => {}, addChild: () => {}, ...overrides.editorContainer },
		ui: {
			setFocus: () => {},
			requestRender: () => {},
			setShowHardwareCursor: () => {},
			setClearOnShrink: () => {},
			...overrides.ui,
		},
		editor,
		defaultEditor: { setPaddingX: () => {}, setAutocompleteMaxVisible: () => {}, ...overrides.defaultEditor },
		themeController: { applyFromSettings: async () => {}, ...overrides.themeController },
		customHeader: overrides.customHeader,
		builtInHeader: overrides.builtInHeader,
		resetFeatureUI: overrides.resetFeatureUI ?? (() => {}),
		rebuildChatFromMessages: overrides.rebuildChatFromMessages ?? (() => {}),
		setupAutocompleteProvider: overrides.setupAutocompleteProvider ?? (() => {}),
		showLoadedResources: overrides.showLoadedResources ?? (() => {}),
		maybeSaveImplicitProjectTrustAfterReload: overrides.maybeSaveImplicitProjectTrustAfterReload ?? (() => false),
		showStatus: overrides.showStatus ?? (() => {}),
		showWarning: overrides.showWarning ?? (() => {}),
		showError: overrides.showError ?? (() => {}),
	};
}

type MessageEvent = Extract<AgentSessionEvent, { type: "message_start" | "message_end" }>;

function getMessageText(event: MessageEvent): string {
	const message = event.message;
	if (!("content" in message)) {
		return "";
	}
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

function createLoadedResourcesContext(): LoadedResourcesContext {
	return {
		loadedResourcesContainer: new Container(),
		chatContainer: new Container(),
		options: { verbose: true },
		settingsManager: { getQuietStartup: () => false, isProjectTrusted: () => true, getSettings: () => ({}) },
		sessionManager: { getCwd: () => "/repo" },
		session: {
			promptTemplates: [],
			resourceLoader: {
				getAgentsFiles: () => ({ agentsFiles: [{ path: "/repo/AGENTS.md" }], diagnostics: [] }),
				getSystemPromptSource: () => undefined,
				getAppendSystemPromptSources: () => [],
				getSkills: () => ({ skills: [], diagnostics: [] }),
				getPrompts: () => ({ prompts: [], diagnostics: [] }),
				getThemes: () => ({ themes: [], diagnostics: [] }),
				getFeatures: () => ({ features: [], errors: [] }),
			},
			featureHost: {
				getCommandDiagnostics: () => [],
				getRegisteredCommands: () => [],
			},
		},
		getStartupExpansionState: () => false,
		shouldShowStartupDetails: () => true,
		formatDisplayPath: (resourcePath) => resourcePath,
		formatContextPath: (resourcePath) => resourcePath.replace("/repo/", ""),
		getBuiltInCommandConflictDiagnostics: () => [],
	};
}

describe("session_start transient UI", () => {
	it("renders loaded resources before restored messages without stale entries", () => {
		initTheme("dark", false);
		const context = createLoadedResourcesContext();
		const root = new Container();
		root.addChild(context.loadedResourcesContainer);
		root.addChild(context.chatContainer);
		context.loadedResourcesContainer.addChild(new Text("stale resources", 0, 0));
		context.chatContainer.addChild(new Text("restored message", 0, 0));

		showLoadedResources(createFakeHost(context));

		const chatRendered = context.chatContainer.render(80).join("\n");
		expect(chatRendered).toContain("restored message");
		expect(chatRendered).not.toMatch(/Context\s+✓ \d/);

		const rendered = root
			.render(80)
			.join("\n")
			.replace(/\u001b\[[0-9;]*m/g, "");
		expect(rendered).not.toContain("stale resources");
		const listingAt = rendered.search(/Context\s+✓ \d/);
		expect(listingAt).toBeGreaterThanOrEqual(0);
		expect(listingAt).toBeLessThan(rendered.indexOf("restored message"));
	});

	it("renders replacement session state before session_start handlers can notify", async () => {
		const events: string[] = [];
		const harness = await createHarness({
			features: testFeatures([
				(api) => {
					api.bus.on("session_start", (_event, ctx) => {
						ctx.ui.notify("Hello Error", "error");
					});
				},
			]),
		});

		try {
			const context: RebindContext = {
				applyRuntimeSettings: () => events.push("apply"),
				programStatus: { reset: () => {} },
				renderCurrentSessionState: () => events.push("render"),
				bindCurrentSessionFeatures: async () => {
					events.push("bind");
					await harness.session.bindFeatures({
						uiContext: createTestUiContext({ notify: (message) => events.push(`notify:${message}`) }),
						mode: "tui",
					});
				},
				subscribeToAgent: () => events.push("subscribe"),
				updateAvailableProviderCount: async () => {},
				updateEditorBorderColor: () => {},
				updateTerminalTitle: () => {},
			};

			await rebindCurrentSession(createFakeHost(context), { renderBeforeBind: true });

			expect(events).toEqual(["apply", "render", "subscribe", "bind", "notify:Hello Error"]);
		} finally {
			harness.cleanup();
		}
	});

	it("subscribes before replacement session_start handlers send messages", async () => {
		const events: string[] = [];
		const harness = await createHarness({
			features: testFeatures([
				(api) => {
					api.bus.on("session_start", () => {
						api.session.sendMessage({
							customType: "session-start",
							content: "custom from start",
							display: true,
						});
					});
				},
			]),
		});

		try {
			const context: RebindContext = {
				applyRuntimeSettings: () => {},
				programStatus: { reset: () => {} },
				renderCurrentSessionState: () => events.push("render"),
				bindCurrentSessionFeatures: async () => {
					events.push("bind");
					await harness.session.bindFeatures({
						uiContext: createTestUiContext(),
						mode: "tui",
					});
				},
				subscribeToAgent: () => {
					events.push("subscribe");
					harness.session.subscribe((event) => {
						if (event.type !== "message_start" && event.type !== "message_end") {
							return;
						}
						events.push(`${event.type}:${event.message.role}:${getMessageText(event)}`);
					});
				},
				updateAvailableProviderCount: async () => {},
				updateEditorBorderColor: () => {},
				updateTerminalTitle: () => {},
			};

			await rebindCurrentSession(createFakeHost(context), { renderBeforeBind: true });

			expect(events).toEqual([
				"render",
				"subscribe",
				"bind",
				"message_start:custom:custom from start",
				"message_end:custom:custom from start",
			]);
		} finally {
			harness.cleanup();
		}
	});

	it("subscribes before replacement session_start handlers send user messages", async () => {
		const events: string[] = [];
		const harness = await createHarness({
			features: testFeatures([
				(api) => {
					api.bus.on("session_start", () => {
						api.session.sendUserMessage("user from start");
					});
				},
			]),
		});
		harness.setResponses([fauxAssistantMessage("assistant from start")]);

		try {
			const context: RebindContext = {
				applyRuntimeSettings: () => {},
				programStatus: { reset: () => {} },
				renderCurrentSessionState: () => events.push("render"),
				bindCurrentSessionFeatures: async () => {
					events.push("bind");
					await harness.session.bindFeatures({
						uiContext: createTestUiContext(),
						mode: "tui",
					});
				},
				subscribeToAgent: () => {
					events.push("subscribe");
					harness.session.subscribe((event) => {
						if (event.type !== "message_start" && event.type !== "message_end") {
							return;
						}
						events.push(`${event.type}:${event.message.role}:${getMessageText(event)}`);
					});
				},
				updateAvailableProviderCount: async () => {},
				updateEditorBorderColor: () => {},
				updateTerminalTitle: () => {},
			};

			await rebindCurrentSession(createFakeHost(context), { renderBeforeBind: true });
			await harness.session.agent.waitForIdle();

			expect(events.slice(0, 3)).toEqual(["render", "subscribe", "bind"]);
			expect(events).toContain("message_start:user:user from start");
			expect(events).toContain("message_end:user:user from start");
			expect(events).toContain("message_end:assistant:assistant from start");
		} finally {
			harness.cleanup();
		}
	});

	it("runs the reload render hook before reload session_start handlers can notify", async () => {
		const events: string[] = [];
		const beforeSessionStart = vi.fn(() => {
			events.push("render");
		});
		const harness = await createHarness({
			features: testFeatures([
				(api) => {
					api.bus.on("session_start", (event, ctx) => {
						events.push(`start:${event.reason}`);
						ctx.ui.notify(`notify:${event.reason}`, "error");
					});
				},
			]),
		});

		try {
			await harness.session.bindFeatures({
				uiContext: createTestUiContext({ notify: (message) => events.push(message) }),
				mode: "tui",
			});
			expect(events).toEqual(["start:startup", "notify:startup"]);

			events.length = 0;
			await harness.session.reload({ beforeSessionStart });

			expect(beforeSessionStart).toHaveBeenCalledTimes(1);
			expect(events).toEqual(["render", "start:reload", "notify:reload"]);
		} finally {
			harness.cleanup();
		}
	});

	it("refreshes hideThinkingBlock before rebuilding chat during reload", async () => {
		initTheme("dark", false);
		const events: string[] = [];
		const context: ReloadCommandContext = createReloadCommandContext({
			settingsManager: { getHideThinkingBlock: () => true },
			session: {
				reload: async (options) => {
					events.push("reload");
					await options?.beforeSessionStart?.();
					events.push(`start:${context.uiStore.getState().view.hideThinking}`);
				},
			},
			rebuildChatFromMessages: () => {
				events.push(`rebuild:${context.uiStore.getState().view.hideThinking}`);
			},
		});

		await handleReloadCommand(createFakeHost(context));

		expect(context.uiStore.getState().view.hideThinking).toBe(true);
		expect(events).toEqual(["reload", "rebuild:true", "start:true"]);
	});

	it("keeps the reload blocker focused until async reload completes", async () => {
		initTheme("dark", false);
		const editor = {};
		let focused: unknown;
		let chatRestored = false;
		let markReloadWaiting!: () => void;
		let finishReload!: () => void;
		const reloadWaiting = new Promise<void>((resolve) => {
			markReloadWaiting = resolve;
		});
		const reloadFinished = new Promise<void>((resolve) => {
			finishReload = resolve;
		});

		const context = createReloadCommandContext({
			editor,
			session: {
				reload: async (options) => {
					await options?.beforeSessionStart?.();
					markReloadWaiting();
					await reloadFinished;
				},
			},
			ui: {
				setFocus: (component) => {
					focused = component;
				},
			},
			rebuildChatFromMessages: () => {
				chatRestored = true;
			},
		});

		const reloadPromise = handleReloadCommand(createFakeHost(context));
		await reloadWaiting;

		expect(chatRestored).toBe(true);
		expect(focused).not.toBe(editor);

		finishReload();
		await reloadPromise;

		expect(focused).toBe(editor);
	});
	it("leaves a dialog that opened during the reload in place when the reload finishes", async () => {
		initTheme("dark", false);
		const editor = {};
		let focused: unknown;
		let markWaiting!: () => void;
		let finishReload!: () => void;
		const waiting = new Promise<void>((resolve) => {
			markWaiting = resolve;
		});
		const finished = new Promise<void>((resolve) => {
			finishReload = resolve;
		});
		const context = createReloadCommandContext({
			editor,
			session: {
				reload: async (options) => {
					await options?.beforeSessionStart?.();
					markWaiting();
					await finished;
				},
			},
			ui: {
				setFocus: (component) => {
					focused = component;
				},
			},
		});
		const host = createFakeHost(context);

		const reloading = handleReloadCommand(host);
		await waiting;
		const dialog = new Container();
		const lease = getEditorSlot(host).acquire({ cancel: () => {} });
		lease.mount(dialog);
		finishReload();
		await reloading;

		expect(focused).toBe(dialog);
		expect(lease.isCurrent()).toBe(true);
	});
});
