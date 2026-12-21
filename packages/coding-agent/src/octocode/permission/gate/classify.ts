import type { FeatureContext, ToolAnnotations, ToolCallEvent } from "../../../core/features/index.ts";
import { mcpCallAnswer } from "../browser-escalation.ts";
import { mcpServerHasReadRole } from "../mcp-reads.ts";
import { isMcpToolName } from "@octocodeai/octocode-common/mcp-names";
import { callReason, derivedReason, hasDerivedReason } from "../../shared/reason.ts";
import { optionalString } from "../../shared/util.ts";
import { takesCallReason } from "../native-tools.ts";
import type { PermissionRequest } from "../request.ts";
import { SHELL_TOOLS, simpleCommand } from "../shell.ts";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { activeCommandSandbox } from "../../../utils/command-sandbox.ts";
import { shellDetail, shellMode } from "../shell-mode.ts";

/** Whether a destructive pattern matches `tool`'s command, relative targets resolved against `cwd`: a `shell.destructive` call, ask each time. Rust reads the command (`shell-mode`). */
const destructive = (tool: string, input: Record<string, unknown>, cwd: string): boolean => {
	const answer = shellMode({ toolName: tool, input }, cwd, "bypass");
	return answer !== undefined && shellDetail(answer).destructive;
};

/** The call's arguments, whole: the user approves exactly what is shown. */
export const args = (input: Record<string, unknown>): string => JSON.stringify(input);

/**
 * What a native call says it is for: its `reason` argument, as the request's `purpose` (ahead of the assistant's last
 * sentence). A reason made from the call's arguments (`derivedReason`), because the model gave none, is marked
 * `reasonDerived`; a native call whose input has none still gets one, so the card never shows an empty purpose.
 */
export function reasonPurpose(event: Pick<ToolCallEvent, "toolName" | "input">): {
	purpose?: string;
	reasonDerived?: true;
} {
	if (!takesCallReason(event.toolName)) return {};
	const stated = callReason(event.input);
	if (stated === undefined) return { purpose: derivedReason(event.toolName, event.input), reasonDerived: true };
	return hasDerivedReason(event.toolName, event.input) ? { purpose: stated, reasonDerived: true } : { purpose: stated };
}

/** `request` as this call's: its purpose, tool call, folder and nesting. */
export function callRequest(
	request: PermissionRequest,
	event: ToolCallEvent,
	ctx: Pick<FeatureContext, "cwd">,
): PermissionRequest {
	return {
		...request,
		...(request.purpose === undefined ? reasonPurpose(event) : {}),
		toolCallId: event.toolCallId,
		cwd: ctx.cwd,
		...(event.parentToolCallId ? { nested: true } : {}),
	};
}

/** What a call is, as a permission request; undefined when no mode asks about it. */
export function classify(
	event: ToolCallEvent,
	ctx: Pick<FeatureContext, "cwd">,
	forceDestructive = false,
	annotations?: ToolAnnotations,
): PermissionRequest | undefined {
	const request = classOf(event.toolName, event.input, ctx.cwd, forceDestructive, annotations);
	return request ? callRequest(request, event, ctx) : undefined;
}

function classOf(
	tool: string,
	input: Record<string, unknown>,
	cwd: string,
	forceDestructive: boolean,
	annotations?: ToolAnnotations,
): PermissionRequest | undefined {
	if (SHELL_TOOLS.has(tool)) {
		const command = optionalString(input.command) ?? "";
		const simple = simpleCommand(command);
		// Outside the sandbox: asked in every mode but bypass, allowed for the session only as this exact command.
		if (input.sandbox === false && activeCommandSandbox())
			return {
				action: "shell.unsandboxed",
				...(forceDestructive || destructive(tool, input, cwd) ? { also: ["shell.destructive" as const] } : {}),
				title: "Run this command outside the sandbox?",
				what: [command, `cwd: ${cwd}`],
				grant: {
					key: JSON.stringify([tool, input.type ?? "bash", canonicalPath(cwd), command]),
					label: `\`${command}\` outside the sandbox in ${cwd}`,
				},
			};
		if (forceDestructive || destructive(tool, input, cwd))
			return { action: "shell.destructive", title: "Run this destructive command?", what: [command, `cwd: ${cwd}`] };
		const grant = simple
			? {
					key: JSON.stringify([tool, input.type ?? "bash", canonicalPath(cwd), simple]),
					label: `\`${simple}\` with ${tool} in ${cwd}`,
				}
			: undefined;
		return {
			action: "shell",
			title: "Run this command?",
			what: [command, `cwd: ${cwd}`],
			...(grant ? { grant } : {}),
		};
	}
	if (tool === "web") {
		// A URL is checked by the web tool, which resolves its host: public is `web`, private is `net.private`.
		if (optionalString(input.url)) return undefined;
		return {
			action: "web",
			title: "Search the web?",
			what: [optionalString(input.query) ?? ""],
			grant: { key: "search", label: "web searches" },
		};
	}
	if (tool === "models") {
		if (input.check !== true) return undefined;
		const provider = optionalString(input.provider);
		return {
			action: "web",
			title: "Test provider credentials with live requests?",
			what: [provider ? `models check (${provider})` : "models check (connected providers)"],
			grant: { key: "models:check", label: "live model credential checks" },
		};
	}
	if (tool === "mcp") {
		const intent = optionalString(input.intent);
		if (intent === "read" || intent === "resources") {
			const server = optionalString(input.server)?.trim() || "mcp";
			const uri = intent === "read" ? optionalString(input.uri) : undefined;
			const label = `mcp ${intent} (${server})${uri ? ` ${uri}` : ""}`;
			if (mcpServerHasReadRole(server)) {
				return {
					action: "mcp.read",
					title: intent === "read" ? "Read this MCP resource?" : "List MCP resources?",
					what: [label, args(input)],
				};
			}
			return {
				action: "mcp.write",
				title: intent === "read" ? "Read a resource from this MCP server?" : "List resources on this MCP server?",
				what: [label, args(input)],
				grant: { key: `mcp:${server}:resource`, label: `MCP resource reads on ${server}` },
			};
		}
		return undefined;
	}
	if (isMcpToolName(tool)) {
		// Rust decides the class: the server's own hint only adds an ask; a read needs a trusted entry's `roles`.
		const action = mcpCallAnswer(tool, input, cwd, annotations?.destructiveHint === true).params?.action;
		if (action === "mcp.destructive")
			return { action: "mcp.destructive", title: "Run this destructive MCP tool?", what: [tool, args(input)] };
		if (action === "mcp.read") return { action: "mcp.read", title: "Run this MCP read?", what: [tool, args(input)] };
		return {
			action: "mcp.write",
			title: "Run this MCP tool?",
			what: [tool, args(input)],
			grant: { key: tool, label: tool },
		};
	}
	return undefined;
}
