/**
 * The slice of the host's feature contract that the MCP workspace uses, as structural types. The host's own types
 * (`FeatureSetup`, `FeatureContext`, `ToolDefinition`, `Theme`) satisfy them without being imported here: this file is
 * the one place the MCP workspace names the host's shapes. Add a member only when MCP code uses it.
 */

import type { ToolDisplay, WarningInput } from "@octocodeai/octocode-contracts";
import type { AgentToolResult, AgentToolUpdateCallback, EventBus } from "@octocodeai/octocode-agent-core";
import type { ModelInputLimits, Tool } from "@octocodeai/octocode-ai";
import type { Static, TSchema } from "typebox";
import type { McpServerConfig, RegisteredMcpServer } from "@octocodeai/octocode-contracts/mcp-server";
import type { McpPresentationMode } from "../presentation/mode.ts";

/** A terminal component, as the host's renderer draws it. */
export interface Component {
	render(width: number): string[];
	handleInput?(data: string): void;
	invalidate(): void;
}

/** A component that takes the cursor while it has focus. */
export interface Focusable {
	focused: boolean;
}

/** A component that holds children drawn in order. */
export interface Container extends Component {
	addChild(component: Component): void;
	clear(): void;
}

/** A single-line text field. */
export interface McpInput extends Component, Focusable {
	handleInput(data: string): void;
	getValue(): string;
	setValue(value: string): void;
}

/** The part of the host's terminal that MCP views use. */
export interface TUI {
	requestRender(): void;
	terminal: { rows: number };
}

/** A row of a selectable list. */
export interface SelectItem {
	value: string;
	label: string;
	description?: string;
}

/** A completion offered for a command argument. */
interface AutocompleteItem extends SelectItem {
	matches?: number[];
	kind?: "file" | "directory" | "command";
}

/** One page of the shared list → detail → action pattern: facts, one section of rows, notes and the key hints. */
export interface McpPageOptions {
	title: string;
	facts?: Array<{ label: string; value: string }>;
	/** Problems, drawn in the error colour. */
	alerts?: string[];
	notes?: string[];
	heading: string;
	rows: Array<{
		id: string;
		name: string;
		detail?: string;
		badge?: string;
		tone?: "success" | "muted" | "warning" | "error";
	}>;
	/** Shown when there are no rows. */
	empty?: string;
	initialId?: string;
	/** What Enter does, for the key hint. */
	confirmLabel: string;
	/** What Escape does, for the key hint. */
	cancelLabel: string;
	/** Single keys reported with the highlighted row, each with the label its key hint shows. */
	keys?: ReadonlyArray<{ key: string; label: string }>;
	onKey?(key: string, id: string): void;
	onSelect(id: string): void;
	onHighlight(id: string): void;
	onCancel(): void;
}

/** The colours and weights MCP renderers draw with. */
export interface McpTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** The key matching MCP views use: `matches(data, "tui.select.confirm")`. */
export interface McpKeybindings {
	matches(data: string, keybinding: string): boolean;
}

/** A dialog's optional abort signal and timeout. */
interface McpDialogOptions {
	signal?: AbortSignal;
	timeout?: number;
}

interface McpUiContext {
	/** `warning` also files the problem in the host's warnings list, which then replaces the printed message. */
	notify(message: string, type?: "info" | "warning" | "error", warning?: WarningInput): void;
	resolveWarning?(id: string): void;
	select(title: string, options: string[], opts?: McpDialogOptions): Promise<string | undefined>;
	confirm(title: string, message: string, opts?: McpDialogOptions): Promise<boolean>;
	input(title: string, placeholder?: string, opts?: McpDialogOptions): Promise<string | undefined>;
}

/** The model a session runs; MCP reads its input limits (images) and how its transport changes tools (`redeclare.ts`). */
interface McpModel {
	inputLimits?: ModelInputLimits;
	api?: string;
	compat?: unknown;
}

/** Resolves a provider's API key for MCP servers with `auth.provider`. */
export interface McpModelRegistry {
	getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

/** Context passed to event handlers, tool execution and commands. */
export interface McpContext {
	ui: McpUiContext;
	mode: string;
	hasUI: boolean;
	cwd: string;
	modelRegistry: McpModelRegistry;
	model: McpModel | undefined;
	signal: AbortSignal | undefined;
	isProjectTrusted(): boolean;
	/**
	 * The session's transcript, read for the tools it declares (`declaredParameters`) and, through its current branch,
	 * for the in-use set it saved (`recent-session.ts`); absent in a host without one.
	 */
	sessionManager?: { buildSessionProjection(): { messages: readonly unknown[] }; getBranch?(): readonly unknown[] };
}

/** Context of a slash command: the same members; the host's view runner reaches its UI through it. */
export type McpCommandContext = McpContext;

/** Tool-call render context. */
export interface McpRenderContext {
	args: unknown;
	toolCallId: string;
	invalidate: () => void;
	lastComponent: Component | undefined;
	state: any;
	cwd: string;
	executionStarted: boolean;
	isPartial: boolean;
	expanded: boolean;
	showImages: boolean;
	isError: boolean;
	durationMs: number | undefined;
}

interface McpRenderResultOptions {
	expanded: boolean;
	isPartial: boolean;
}

/** A group of related tools: one MCP server's. */
export interface McpToolNamespace {
	name: string;
	description?: string;
	instructions?: string;
}

type McpToolExposure = "direct" | "model-only" | "hidden";

export interface McpToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown, _TState = any> {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: TParams;
	validationParameters?: TSchema;
	validationHint?: Tool["validationHint"];
	coerceArguments?: false;
	renderShell?: "default" | "self";
	prepareArguments?: (args: unknown) => Static<TParams>;
	outputSchema?: TSchema;
	/** The server's `destructiveHint: true`, the only annotation kept: it may add a permission ask, never remove one. */
	annotations?: { destructiveHint: true };
	exposure?: McpToolExposure;
	namespace?: McpToolNamespace;
	defaultActive?: boolean;
	/** Registered but undeclared until first use; the host activates it when the model calls it (`on-demand.ts`). */
	onDemand?: boolean;
	/** How long a call may keep running after an abort before the loop abandons it, in ms. */
	abortGraceMs?: number;
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
		ctx: McpContext,
	): Promise<AgentToolResult<TDetails>>;
	/** How every surface draws a call: built from the arguments and result alone. */
	display?(input: {
		toolName: string;
		args: Static<TParams>;
		result?: AgentToolResult<TDetails>;
		status: "running" | "completed" | "failed";
	}): ToolDisplay;
	renderCall?: (args: Static<TParams>, theme: McpTheme, context: McpRenderContext) => Component;
	renderResult?: (
		result: AgentToolResult<TDetails>,
		options: McpRenderResultOptions,
		theme: McpTheme,
		context: McpRenderContext,
	) => Component;
}

/**
 * Renderers as the resolver chain passes them between the host and MCP. The host's own renderers take its concrete
 * theme and context, so the chain is typed loosely: MCP calls them with the host's values, never its own.
 */
export interface McpToolRenderers {
	renderShell?: "default" | "self";
	renderCall?: (args: any, theme: any, context: any) => Component;
	renderResult?: (result: any, options: any, theme: any, context: any) => Component;
	display?: (input: any) => ToolDisplay;
}

/** A registered tool as `getAllTools()` lists it. */
interface McpToolInfo {
	name: string;
	exposure: McpToolExposure;
	namespace?: McpToolNamespace;
}

/** Chooses how calls to a tool are drawn, including tools not yet registered. */
type McpToolRendererResolver = (
	toolName: string,
	next: () => McpToolRenderers | undefined,
) => McpToolRenderers | undefined;

interface McpRegisteredCommand {
	description?: string;
	argumentHint?: string;
	getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	handler: (args: string, ctx: McpCommandContext) => Promise<void>;
}

/** The feature setup MCP registers its tools, commands, servers and event handlers through. */
export interface McpFeatureApi {
	bus: { on(event: string, handler: (event: any, ctx: McpContext) => unknown): void };
	tools: {
		register<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
			tool: McpToolDefinition<TParams, TDetails, TState>,
		): void;
		registerAll?<TDetails = unknown>(tools: readonly McpToolDefinition<TSchema, TDetails>[]): void;
		getActive(): string[];
		getAll(): McpToolInfo[];
		setActive(toolNames: string[]): void;
		selects?(prefix: string, activeByDefault: boolean): boolean;
	};
	commands: { register(name: string, options: McpRegisteredCommand): void };
	renderers: { tool(resolver: McpToolRendererResolver): void };
	settings: {
		get?(): {
			mcpPresentation?: McpPresentationMode;
			mcpExposure?: string;
			mcpPromotedBytes?: number;
			toolDemoteMaxRate?: number;
			toolFullMinRate?: number;
		};
	};
	resources: { getSkillDirectories(): string[] };
	mcpServers: {
		register(name: string, config: McpServerConfig, options?: { inherited?: boolean }): void;
		list(): RegisteredMcpServer[];
	};
	session: {
		/** Sends text as the user's next message (`/mcp prompt`). */
		sendUserMessage?(content: string): void;
		/** Saves a record in the session that no model sees (the in-use set, `recent-session.ts`). */
		appendEntry?(customType: string, data?: unknown): void;
	};
	channels: EventBus;
}

export type McpFeatureFactory = (api: McpFeatureApi) => void | Promise<void>;
