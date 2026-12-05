/**
 * The host types the bridge serializes fit the `terminal-client` schemas: each converter below is what the bridge
 * does to put a value on the wire, so a field added to a host type without a schema change stops compiling (the type
 * check) or stops validating (the runtime checks).
 */

import {
	type ApplicationAssetPayload,
	type ApplicationHistory,
	type Question,
	TERMINAL_INVOKE_OPERATIONS,
	TerminalAskViewSchema,
	type TerminalFooterState,
	TerminalFooterStateSchema,
	type TerminalPageHintSchema,
	type TerminalPermissionPromptSchema,
	type TerminalRpcCommand,
	type TerminalSessionExtrasSchema,
	type TerminalSessionRemovalSchema,
	TerminalSessionRowSchema,
	type TerminalUiRequest,
	TerminalUiRequestSchema,
	type TerminalUiResponse,
	type TerminalResponseData,
} from "@octocodeai/octocode-contracts";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import type { ApplicationOperations } from "../src/core/application/session-port.ts";
import type { AskView, PermissionPrompt } from "../src/core/features/types.ts";
import type { SessionInfo } from "../src/core/session-manager.ts";
import type { SessionExtras, SessionRemoval } from "../src/core/session-picker.ts";
import type { RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse } from "../src/modes/rpc/rpc-types.ts";
import { viewOf } from "../src/octocode/ask/question.ts";
import type { FooterState } from "../src/octocode/ui/footer/state.ts";
import type { RankedHint } from "../src/theme/hints.ts";
import type { ManagePageOptions } from "../src/theme/manage-page.ts";

/** A host value without `readonly`: a wire copy is a fresh object, so read-only-ness has no meaning there. */
type Writable<T> = T extends (...args: never[]) => unknown
	? T
	: T extends readonly (infer E)[]
		? Writable<E>[]
		: T extends object
			? { -readonly [K in keyof T]: Writable<T[K]> }
			: T;

type PageRequest = Extract<TerminalUiRequest, { method: "page" }>;
type PageData = Omit<ManagePageOptions, "onSelect" | "onHighlight" | "onKey" | "onInput" | "onCancel" | "viewportRows">;

// Each converter is the bridge's own step; it compiles only while the host type fits the schema.
// RPC mode's own `setStatus` request is not one the terminal host sends: statuses go through `host.footer`.
const uiRequest = (request: Exclude<RpcExtensionUIRequest, { method: "setStatus" }>): TerminalUiRequest => request;
const askView = (view: AskView): Static<typeof TerminalAskViewSchema> => view;
const permission = (prompt: PermissionPrompt): Static<typeof TerminalPermissionPromptSchema> => prompt;
const uiResponseIn = (response: TerminalUiResponse): RpcExtensionUIResponse => response;
const uiResponseOut = (response: RpcExtensionUIResponse): TerminalUiResponse => response;
const rpcCommand = (command: TerminalRpcCommand): RpcCommand => command;
const invokeOperations: readonly (keyof ApplicationOperations)[] = TERMINAL_INVOKE_OPERATIONS;
const history = (value: ApplicationHistory): TerminalResponseData<"history"> => value;
const historyBack = (value: TerminalResponseData<"history">): ApplicationHistory => value;
const assetPayload = (value: ApplicationAssetPayload): TerminalResponseData<"asset.read"> => value;
const sessionExtras = (value: SessionExtras): Static<typeof TerminalSessionExtrasSchema> => value;
const sessionRemoval = (value: SessionRemoval): Static<typeof TerminalSessionRemovalSchema> => value;
/**
 * `reported` is a set and `live` a read-only list on the host; both travel as arrays. The folder, home, session name,
 * busy flag and activity light are not footer state on the wire: `host.meta` and the client own them.
 */
const footerState = (state: FooterState): TerminalFooterState => {
	const {
		reported,
		live,
		cwd: _cwd,
		home: _home,
		sessionName: _name,
		running: _running,
		activity: _activity,
		activitySince: _since,
		...rest
	} = state;
	return { ...rest, ...(reported ? { reported: [...reported] } : {}), ...(live ? { live: [...live] } : {}) };
};
/** A row's `allMessagesText` stays on the host; dates travel as ISO strings. */
const sessionRow = (info: SessionInfo): Static<typeof TerminalSessionRowSchema> => {
	const { allMessagesText: _text, created, modified, ...rest } = info;
	return { ...rest, created: created.toISOString(), modified: modified.toISOString() };
};
const pageHint = (hint: RankedHint): Static<typeof TerminalPageHintSchema> =>
	hint[2] === undefined ? [hint[0], hint[1]] : [hint[0], hint[1], hint[2]];
const page = (id: string, options: PageData): PageRequest => {
	const { hints: _hints, ...data } = options as Writable<PageData>;
	return {
		type: "extension_ui_request",
		id,
		method: "page",
		...data,
		...(options.hints ? { hints: options.hints.map(pageHint) } : {}),
	};
};
void [uiRequest, askView, permission, uiResponseIn, uiResponseOut, rpcCommand, history, historyBack, assetPayload];
void [sessionExtras, sessionRemoval];

const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("terminal-client contract types", () => {
	it("serializes a host page, footer, session row and question card into frames the schemas accept", () => {
		const options: ManagePageOptions = {
			title: "Permissions",
			notes: ["Rules apply to this workspace."],
			facts: [{ label: "Mode", value: "workspace" }],
			sections: [
				{
					heading: "Allowed",
					rows: [{ id: "r1", name: "bash: npm test", badge: "on", tone: "success", keys: { d: "delete" } }],
				},
				{ heading: "Denied", rows: [], empty: "No denied rules." },
			],
			hints: [
				["enter", "open", 0],
				["esc", "close"],
			],
			nested: true,
			legend: ["ready", "off"],
			onSelect: () => {},
			onCancel: () => {},
			viewportRows: () => 24,
		};
		const frame = wire(page("g1", options));
		expect(Value.Check(TerminalUiRequestSchema, frame)).toBe(true);
		// The callbacks stay on the host.
		expect(Object.keys(frame)).not.toContain("onSelect");
		expect(frame.hints).toEqual([
			["enter", "open", 0],
			["esc", "close"],
		]);

		const state: FooterState = {
			usage: { input: 10, cacheRead: 0, output: 2, cost: 0.01, unpriced: false },
			reported: new Set(["agent-1"]),
			live: [{ id: "agent-2", cost: 0.3, unpriced: false, billing: "plan" }],
			context: { percent: null, window: 128000 },
			cwd: "/w",
		};
		const footer = wire(footerState(state));
		expect(Value.Check(TerminalFooterStateSchema, footer)).toBe(true);
		expect(footer.reported).toEqual(["agent-1"]);

		const info: SessionInfo = {
			path: "/s/a.jsonl",
			id: "a",
			cwd: "/w",
			name: "fix login",
			nameSource: "auto",
			created: new Date(Date.UTC(2026, 11, 1)),
			modified: new Date(Date.UTC(2026, 11, 1, 1)),
			messageCount: 3,
			firstMessage: "hi",
			allMessagesText: "hi there and every other message",
		};
		const row = wire(sessionRow(info));
		expect(Value.Check(TerminalSessionRowSchema, row)).toBe(true);
		expect(JSON.stringify(row)).not.toContain("every other message");

		const question: Question = {
			id: "q1",
			type: "approval",
			question: "Run `npm test`?",
			body: { text: "npm test" },
			options: [
				{ id: "allow", label: "Allow once", role: "allow_once" },
				{ id: "deny", label: "Deny", role: "deny", tone: "danger" },
			],
			writeIn: false,
			approval: { toolName: "bash", targets: ["npm test"] },
		};
		expect(Value.Check(TerminalAskViewSchema, wire(viewOf(question)))).toBe(true);
	});

	it("allows only operations the application port runs", () => {
		expect(invokeOperations).toEqual(TERMINAL_INVOKE_OPERATIONS);
		expect(invokeOperations).not.toContain("reload");
		expect(invokeOperations).not.toContain("prompt");
	});
});
