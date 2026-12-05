import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import {
	TerminalInputWatchSchema,
	TerminalPanelCloseSchema,
	TerminalPanelLinesSchema,
	TerminalPanelOpenSchema,
} from "./terminal-extension.ts";
import { frame } from "./terminal-shared.ts";

/**
 * `ui.custom` panels and `onTerminalInput` over the RPC channel: the same frames the terminal client uses
 * (`terminal-extension.ts`), carried as an `extension_ui_request` with `method: "panel"` (host → client) and as an
 * `extension_ui_panel` line (client → host). The host renders to SGR-styled lines; the client draws them and forwards keys
 * and its size. Neither direction gets a response.
 */

/** The host frames an RPC client receives. */
export const RpcPanelHostFrameSchema = Type.Union([
	TerminalPanelOpenSchema,
	TerminalPanelLinesSchema,
	TerminalPanelCloseSchema,
	TerminalInputWatchSchema,
]);
export type RpcPanelHostFrame = Static<typeof RpcPanelHostFrameSchema>;

/** The client frames the host accepts. */
export const RpcPanelClientFrameSchema = Type.Union([
	frame("panel.key", { id: Type.String({ minLength: 1, maxLength: 128 }), data: Type.String({ maxLength: 64 }) }),
	frame("panel.size", {
		id: Type.String({ minLength: 1, maxLength: 128 }),
		width: Type.Integer({ minimum: 1, maximum: 65535 }),
		height: Type.Integer({ minimum: 1, maximum: 65535 }),
	}),
	frame("input.key", { data: Type.String({ maxLength: 64 }) }),
]);
export type RpcPanelClientFrame = Static<typeof RpcPanelClientFrameSchema>;

/** The stdout record that carries a host frame. */
export interface RpcPanelRequest {
	type: "extension_ui_request";
	id: string;
	method: "panel";
	frame: RpcPanelHostFrame;
}

/** The stdin line that carries a client frame. */
export interface RpcPanelInput {
	type: "extension_ui_panel";
	frame: RpcPanelClientFrame;
}

/** `value` as a host frame, or undefined when it breaks the contract. */
export function parseRpcPanelHostFrame(value: unknown): RpcPanelHostFrame | undefined {
	return Value.Check(RpcPanelHostFrameSchema, value) ? value : undefined;
}

/** `value` as a client frame, or undefined when it breaks the contract. */
export function parseRpcPanelClientFrame(value: unknown): RpcPanelClientFrame | undefined {
	return Value.Check(RpcPanelClientFrameSchema, value) ? value : undefined;
}
