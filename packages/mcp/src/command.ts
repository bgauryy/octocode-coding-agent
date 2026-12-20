/** The `/mcp` slash command: its subcommands, argument completions, and the TUI manager entry. */

import { addMcpWithUi } from "./add-ui.ts";
import { firstLine } from "@octocodeai/octocode-common/clip";
import { CATALOG_ACTIONS, CATALOG_USAGE, catalogCommand } from "./catalog-command.ts";
import type { McpCommandContext } from "./host/types.ts";
import { hostPaths } from "./host.ts";
import { say } from "./notice.ts";
import { reconnect, signIn, signOut } from "./connections.ts";
import { formatMcpConfigLocations, formatMcpTool, formatMcpToolRow } from "./inspection.ts";
import { manage, signInWithUi, toolCatalog } from "./manager.ts";
import { formatStatus } from "./report.ts";
import { describeState, type McpServer } from "./server.ts";
import type { McpFeatureState } from "./state.ts";
import { getMcpSessionStatus } from "./status.ts";
import { hideTools } from "./tool-registry.ts";
import { registerMcpToolsPage } from "./tools-page.ts";
import { showMcpManager } from "./ui.ts";

const WEB_SETTINGS_CHANNEL = "web:open-settings:request";
export type OpenMcpWeb = (ctx: McpCommandContext) => Promise<void> | void;

function resolveOpenWeb(state: McpFeatureState, injected?: OpenMcpWeb): OpenMcpWeb | undefined {
	if (injected) return injected;
	type ChannelOpener = (ctx: McpCommandContext, section?: string) => Promise<void> | void;
	const box: { fn?: ChannelOpener } = {};
	state.api.channels.emit(WEB_SETTINGS_CHANNEL, (candidate: unknown) => {
		if (typeof candidate === "function") box.fn = candidate as ChannelOpener;
	});
	const found = box.fn;
	return found ? (ctx) => found(ctx, "mcp") : undefined;
}

/** `/mcp assign` and `/mcp exposure` moved to the server's tools page in the manager. */
const switchMoved = (action: string, name: string): string =>
	`Moved: open /mcp, select ${name || "<server>"}, then Tools › ${action === "assign" ? "Available to" : "Default for tools"}`;

/** `/mcp enable|disable` moved to the one configuration command. */
const enableMoved = (action: string, name: string, extra: readonly string[]): string =>
	`/mcp ${action} moved to /settings: run /settings ${action} mcp:${name || "<server>"}${extra.some((word) => word === "--local" || word === "-l") ? " --local" : ""}`;

const MCP_USAGE = `Usage: /mcp [list|config|web|add], /mcp tools [server] [tool], /mcp login|logout [server], /mcp restart|reconnect [server|all], /mcp stop [server|all], ${CATALOG_USAGE}`;

/** Resolve the server for a subcommand, asking when the name is omitted and ambiguous. */
async function pickServer(
	state: McpFeatureState,
	name: string | undefined,
	ctx: McpCommandContext,
	options: { eligible: (server: McpServer) => boolean; preferred: (server: McpServer) => boolean; none: string },
): Promise<McpServer | undefined> {
	if (name) {
		const server = state.findServer(name);
		if (!server) say(ctx, `No MCP server named "${name}".`, "warning");
		else if (!options.eligible(server)) say(ctx, options.none, "error");
		return server && options.eligible(server) ? server : undefined;
	}
	const candidates = state.servers.filter(options.eligible);
	if (candidates.length === 0) {
		say(ctx, options.none, "info");
		return undefined;
	}
	const preferred = candidates.filter(options.preferred);
	if (candidates.length === 1) return candidates[0];
	if (preferred.length === 1) return preferred[0];
	const choice = await ctx.ui.select(
		"MCP server",
		candidates.map((server) => server.entry.name),
	);
	return candidates.find((server) => server.entry.name === choice);
}

const usesOAuth = (server: McpServer) => server.connection?.oauthUrl !== undefined;
const oauthPick = {
	eligible: usesOAuth,
	preferred: (server: McpServer) => server.connection?.state === "needs-auth",
	none: "No enabled MCP server uses OAuth. Only HTTP servers without an Authorization header do.",
};

async function loginCommand(state: McpFeatureState, server: McpServer, ctx: McpCommandContext): Promise<void> {
	const { name } = server.entry;
	if (!ctx.hasUI) {
		say(ctx, `Signing in to MCP server "${name}" requires interactive mode.`, "error");
		return;
	}
	const { signal } = state.session;
	let failure: string | undefined;
	if (ctx.mode === "tui") {
		await showMcpManager(ctx, async (ui) => {
			failure = await signInWithUi(state, ui, server);
		});
	} else {
		failure = await signIn(state, server, {
			showAuthorizationUrl: (url) => {
				say(ctx, `Sign in to MCP server "${name}" in your browser:\n${url.href}`, "info");
				state.openUrl(url.href);
			},
			promptForRedirectUrl: (signal) =>
				ctx.ui.input(
					`Waiting for sign-in to "${name}". If the browser cannot reach this machine, paste the URL it was redirected to.`,
					"http://127.0.0.1:.../callback?code=...",
					{ signal },
				),
		});
	}
	// The session ended meanwhile, which cancelled the sign-in and made ctx stale.
	if (signal.aborted) return;
	if (failure) {
		say(ctx, failure, failure === "Sign-in cancelled." ? "info" : "error");
		return;
	}
	say(ctx, `Signed in to MCP server "${name}" (${server.connection?.tools.length ?? 0} tools).`, "info");
}

function getArgumentCompletions(state: McpFeatureState, prefix: string) {
	const { api } = state;
	const words = prefix.trimStart().split(/\s+/);
	const [action = "", name = "", value = ""] = words;
	if (words.length === 1) {
		const base = ["add", "list", "tools", "config", "login", "logout", "reconnect", ...CATALOG_ACTIONS];
		const pool = action ? [...base, "web", "restart", "stop"] : base;
		return pool.filter((item) => item.startsWith(action)).map((item) => ({ value: `${item} `, label: item }));
	}
	if (action === "tools") {
		if (words.length === 3)
			return toolCatalog(state, name)
				.filter((tool) => tool.name.startsWith(value))
				.map((tool) => ({
					value: `tools ${name} ${tool.name}`,
					label: tool.name,
					description: firstLine(tool.description ?? ""),
				}));
		if (words.length === 2)
			return getMcpSessionStatus(api.channels)
				.filter((server) => server.name.startsWith(name))
				.map((server) => ({ value: `tools ${server.name} `, label: server.name, description: server.state }));
		return null;
	}
	if (words.length !== 2 || !["login", "logout", "reconnect", "restart", "stop"].includes(action)) return null;
	return state.servers
		.filter(
			(candidate) =>
				((action !== "login" && action !== "logout") || usesOAuth(candidate)) && candidate.entry.name.startsWith(name),
		)
		.map((candidate) => ({
			value: `${action} ${candidate.entry.name}`,
			label: candidate.entry.name,
			description: describeState(candidate),
		}));
}

function showToolsCommand(state: McpFeatureState, name: string, extra: string[], ctx: McpCommandContext): void {
	if (extra.length > 1) {
		say(ctx, MCP_USAGE, "warning");
		return;
	}
	const snapshot = getMcpSessionStatus(state.api.channels).filter((server) => !name || server.name === name);
	if (name && snapshot.length === 0) {
		say(ctx, `No MCP server named "${name}".`, "warning");
		return;
	}
	const toolName = extra[0];
	if (toolName) {
		const tool = toolCatalog(state, name).find((candidate) => candidate.name === toolName);
		say(
			ctx,
			tool ? formatMcpTool(tool, true) : `No available tool named "${toolName}" on MCP server "${name}".`,
			tool ? "info" : "warning",
		);
	} else {
		const listed = snapshot.map((server) => {
			const tools = toolCatalog(state, server.name);
			return [
				`${server.name}: ${server.enabled ? server.state : "disabled"}`,
				...tools.map((tool) => `  ${formatMcpToolRow(tool, name !== "")}`),
				...(tools.length ? [] : ["  No tools available in the current connection."]),
			].join("\n");
		});
		if (listed.length === 0) {
			say(ctx, "No MCP servers configured. Use /mcp config to see configuration locations.", "info");
			return;
		}
		const hint = name ? `Description and schema: /mcp tools ${name} <tool>` : "Descriptions: /mcp tools <server>";
		say(ctx, `${listed.join("\n\n")}\n\n${hint}`, "info");
	}
}

async function reconnectCommand(state: McpFeatureState, name: string, ctx: McpCommandContext): Promise<void> {
	if (name === "all") {
		const targets = state.servers
			.filter((server) => server.connection)
			.map((server) => ({ name: server.entry.name, run: () => reconnect(server) }));
		if (targets.length === 0) return say(ctx, "No enabled MCP server to reconnect.", "info");
		const failures = (
			await Promise.all(targets.map(async (target) => ({ name: target.name, failure: await target.run() })))
		).filter((result) => result.failure);
		if (state.session.signal.aborted) return;
		say(
			ctx,
			failures.length
				? `Reconnected ${targets.length - failures.length} of ${targets.length} MCP servers. ${failures.map((result) => `${result.name}: ${result.failure}`).join("; ")}`
				: `Reconnected ${targets.length} MCP server${targets.length === 1 ? "" : "s"}.`,
			failures.length ? "error" : "info",
		);
		return;
	}
	const server = await pickServer(state, name, ctx, {
		eligible: (candidate) => candidate.connection !== undefined,
		preferred: (candidate) =>
			candidate.connection?.state === "failed" || candidate.connection?.state === "disconnected",
		none: "No enabled MCP server to reconnect.",
	});
	if (!server) return;
	const failure = await reconnect(server);
	if (failure) say(ctx, failure, "error");
	else {
		say(ctx, `Reconnected to MCP server "${server.entry.name}" (${describeState(server)}).`, "info");
	}
}

async function stopCommand(state: McpFeatureState, name: string | undefined, ctx: McpCommandContext): Promise<void> {
	if (name === "all") {
		const active = state.servers.filter((server) => server.connection && !server.connection.isStopped);
		if (active.length === 0) return say(ctx, "No running MCP server to stop.", "info");
		await Promise.all(
			active.map(async (server) => {
				await server.connection?.stop();
				hideTools(state, server.entry.name);
			}),
		);
		state.emitChange();
		say(ctx, `Stopped ${active.length} MCP server${active.length === 1 ? "" : "s"}.`, "info");
		return;
	}
	const server = await pickServer(state, name, ctx, {
		eligible: (candidate) => Boolean(candidate.connection && !candidate.connection.isStopped),
		preferred: (candidate) => candidate.connection?.state === "connected",
		none: "No running MCP server to stop.",
	});
	if (!server?.connection) return;
	await server.connection.stop();
	hideTools(state, server.entry.name);
	state.emitChange();
	say(ctx, `Stopped MCP server "${server.entry.name}".`, "info");
}

export function registerMcpCommand(state: McpFeatureState, openWeb?: OpenMcpWeb): void {
	registerMcpToolsPage(state.api.channels, state);
	state.api.commands.register("mcp", {
		description: "Manage MCP servers and their tools",
		argumentHint: "[list|config|web|add|tools|login|logout|restart|stop]",
		getArgumentCompletions: (prefix) => getArgumentCompletions(state, prefix),
		handler: async (args, ctx) => {
			const raw = args.trim().split(/\s+/).filter(Boolean);
			const cli = raw.includes("--cli");
			const [action, name, ...extra] = raw.filter((word) => word !== "--cli");
			const webOpener = resolveOpenWeb(state, openWeb);
			const statusText = () => {
				const base = formatStatus(state);
				return webOpener && ctx.hasUI ? `${base}\n\nConfigure in Local Web: /mcp config` : base;
			};
			if (action === undefined) {
				if (ctx.mode === "tui" && !cli) await showMcpManager(ctx, (ui) => manage(state, ui, ctx));
				else {
					await state.pending;
					say(ctx, statusText(), "info");
				}
				return;
			}
			if (action === "add") {
				if (ctx.mode === "tui" && !name)
					await showMcpManager(ctx, (ui) => addMcpWithUi(state, ui, { docsPath: hostPaths().mcpDocsPath?.() }));
				else
					say(ctx, "Run /mcp add without arguments in the terminal, or open web settings and choose Add MCP.", "info");
				return;
			}
			if (action === "list") {
				say(ctx, name ? MCP_USAGE : statusText(), name ? "warning" : "info");
				return;
			}
			if (action === "web" || action === "config") {
				if (name) return say(ctx, MCP_USAGE, "warning");
				if (!cli && webOpener && ctx.hasUI) {
					await webOpener(ctx);
					return;
				}
				say(ctx, formatMcpConfigLocations(state.configLocations()), "info");
				return;
			}
			if (action === "tools") {
				showToolsCommand(state, name, extra, ctx);
				return;
			}
			if (action === "enable" || action === "disable") {
				say(ctx, enableMoved(action, name, extra), "warning");
				return;
			}
			if (action === "exposure" || action === "assign") {
				say(ctx, switchMoved(action, name), "warning");
				return;
			}
			if ((CATALOG_ACTIONS as readonly string[]).includes(action)) return catalogCommand(state, args, ctx);
			if (extra.length > 0) {
				say(ctx, MCP_USAGE, "warning");
				return;
			}
			await state.pending;
			switch (action) {
				case "login": {
					const server = await pickServer(state, name, ctx, oauthPick);
					if (server) await loginCommand(state, server, ctx);
					return;
				}
				case "logout": {
					const server = await pickServer(state, name, ctx, oauthPick);
					if (!server) return;
					if (
						ctx.hasUI &&
						!(await ctx.ui.confirm(
							`Sign out of ${server.entry.name}?`,
							"Its stored credentials are removed; signing in again needs the browser.",
						))
					)
						return say(ctx, "Cancelled: nothing was signed out.", "info");
					const removed = await signOut(state, server);
					say(
						ctx,
						removed
							? `Signed out of MCP server "${server.entry.name}".`
							: `No stored credentials for MCP server "${server.entry.name}".`,
						"info",
					);
					return;
				}
				case "reconnect":
				case "restart":
					return reconnectCommand(state, name ?? "", ctx);
				case "stop":
					return stopCommand(state, name, ctx);
				default:
					say(ctx, MCP_USAGE, "warning");
			}
		},
	});
}
