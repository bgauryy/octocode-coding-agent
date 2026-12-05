import { EDIT_TOOL_EFFECT, FILE_TOOL_EFFECT } from "../tool-input/file-input.ts";
import type { ToolDefinition, ToolEffect } from "../../core/features/types.ts";

/**
 * The effect each native tool declared on its definition (`ToolDefinition.effect`), by tool name. Registration records it
 * (`declareToolEffect`); the gate, the read-only role, the isolated-tree guard, source policy and provenance read it, so a
 * new mutating tool is covered by declaring its effect and not by editing a list of names here.
 */
/**
 * Pi's single-file `write` with a `path` argument, as extensions written for Pi register it without declaring an
 * effect. A call without a readable path is undefined, so a guard treats every argument as consequential.
 */
const singleWriteEffect: ToolEffect = {
	kind: "write",
	changes: (input) =>
		typeof input.path === "string" && input.path ? [{ path: input.path, type: "write", detail: input }] : undefined,
};

/**
 * The `file` and `edit` tools start declared, so guards that run on a bare call (no session, no registration) still see
 * their paths; so does Pi's `write`, which an extension may register under that name with no effect of its own. The
 * `edit` effect also reads Pi's single-file `edit` shape (`{path}`).
 */
const declared = new Map<string, ToolEffect>([
	["file", FILE_TOOL_EFFECT],
	["edit", EDIT_TOOL_EFFECT],
	["write", singleWriteEffect],
]);

/** Records the effect `tool` declares, if any, and returns the tool. */
export function declareToolEffect<T extends Pick<ToolDefinition, "name" | "effect">>(tool: T): T {
	if (tool.effect) declared.set(tool.name, tool.effect);
	return tool;
}

/** The effect the registered tool `name` declared, or undefined (an MCP tool, a feature tool or an undeclared one). */
export const toolEffect = (name: string): ToolEffect | undefined => declared.get(name);

/** Whether the tool `name` declared an effect, which is the review a native registration needs. */
export const declaresEffect = (name: string): boolean => declared.has(name);
