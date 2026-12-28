/**
 * The slash table: every built-in (`BUILTIN_SLASH_COMMANDS`, with the aliases resolved by `parseSlashCommand`) has one
 * disposition. Native rows run their native handler, client rows answer with the view or
 * outcome the client performs, and host rows run here. No built-in reaches
 * the model as a prompt.
 */

import { MOUSE_USAGE } from "../../core/session-ops/outcomes.ts";
import type { TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { cacheWarmingReport } from "../../core/cache-warmer/report.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import { splitConfigWords, runConfigWords } from "../../configuration/command.ts";
import { formatSessionReport } from "../../octocode/shared/session-report.ts";
import { findCommand } from "./host/command-menu.ts";
import { saveGlobalDefaultModel, saveProjectDefaultModel } from "./host/default-model.ts";
import { statusReportLine } from "./host/status-report-line.ts";
import { formatResumeCommand } from "./host/helpers.ts";
import { handleModelCommand, handleThinkingCommand } from "../../core/slash/model.ts";
import type { Bridge } from "./bridge.ts";
import { menuCommandsOf } from "./commands.ts";
import { sessionCatalog } from "./settings.ts";
import {
	clone,
	compact,
	exportSession,
	modelControls,
	newSession,
	type OpenedPicker,
	quit,
	reload,
	rename,
} from "./slash-host.ts";
import { btw, context, diff, usage } from "./slash-reports.ts";
import { copyKind, forkLaunch, links } from "./slash-actions.ts";
import { changelog, importSession } from "./surfaces.ts";
import { bug, debug, share } from "./reports.ts";
import { STATUS_OWNER } from "./session-ui.ts";
import { openLogout, openModels, openProviders } from "./accounts.ts";
import { pickContextWindow } from "./host/context-window-picker.ts";
import { openWebSection, splitCliFlag, type WebSection, webSettingsAvailable } from "./host/web-section.ts";

type Outcome = TerminalSubmitOutcome;
type Row = (bridge: Bridge, args: string, text: string) => Outcome | Promise<Outcome>;

const open = (view: Extract<Outcome, { kind: "open" }>["view"], query?: string): Outcome => ({
	kind: "open",
	view,
	...(query ? { query } : {}),
});

/** The native feature's handler of built-in `name`, when the session runs the native features. */
const nativeCommand = (bridge: Bridge, name: string) =>
	bridge.session.featureHost
		.getRegisteredCommands()
		.find((entry) => entry.name === name && entry.sourceInfo.owner === "native");

/** Runs a native handler as typed; a failure is an error notice. */
async function runNative(bridge: Bridge, command: NonNullable<ReturnType<typeof nativeCommand>>, args: string) {
	try {
		await command.handler(args, bridge.session.featureHost.createCommandContext());
	} catch (error) {
		bridge.notice(errorMessage(error), "error");
	}
}

/** A built-in with a native handler (`/permissions`, `/resume`): it runs in the background. */
const native =
	(name: string): Row =>
	(bridge, args) => {
		const command = nativeCommand(bridge, name);
		if (!command) return { kind: "refused", message: `/${name} requires native features.` };
		bridge.run(() => runNative(bridge, command, args));
		return { kind: "ran", command: name };
	};

/** Runs the native command `name` as typed, for the provider pages' catalog rows. */
async function runNativeByName(bridge: Bridge, name: string, args: string): Promise<boolean> {
	const command = nativeCommand(bridge, name);
	if (!command) return false;
	await runNative(bridge, command, args);
	return true;
}

/** `/model --set-default [--local]`: the model this chat runs becomes the global or project default for new chats. */
async function saveCurrentModelAsDefault(bridge: Bridge, scope: "global" | "project" = "global"): Promise<Outcome> {
	const { model } = bridge.session;
	if (!model) return { kind: "refused", message: "No model is selected yet: choose one with /model first." };
	const host = {
		session: bridge.session,
		showStatus: (message: string) => bridge.status(message),
		showWarning: (message: string) => bridge.notice(message, "warning"),
		showError: (message: string) => bridge.notice(message, "error"),
		updateAvailableProviderCount: () => {
			bridge.footer.countProviders(bridge.session);
			bridge.commands.refresh(bridge.session);
		},
	};
	try {
		// The model already runs: save the default without re-switching it (no auth check, no effort reset).
		if (scope === "project") await saveProjectDefaultModel(host, model.provider, model.id);
		else await saveGlobalDefaultModel(host, model.provider, model.id);
	} catch (error) {
		return { kind: "refused", message: errorMessage(error) };
	}
	bridge.settingsChanged();
	return { kind: "ran", command: "model", owner: STATUS_OWNER };
}

/** The session's statistics, as `/status` shows them without the native features (`handleSessionCommand`). */
function sessionReport(bridge: Bridge): string {
	const { session } = bridge;
	const manager = session.sessionManager;
	const { model } = session;
	const plain = { bold: (text: string) => text, dim: (text: string) => text };
	const warming = cacheWarmingReport(
		{
			model,
			cacheWarmingStatus: session.cacheWarmingStatus,
			modelRuntime: session.modelRuntime,
			settingsManager: session.settingsManager,
		},
		plain,
	);
	return formatSessionReport(
		{
			stats: session.getSessionStats(),
			entries: manager.getEntries(),
			branch: manager.getBranch(),
			prices: session.modelRuntime,
			selectedModelKey: `${model?.provider}/${model?.id}`,
			name: manager.getSessionName(),
			resumeCommand: formatResumeCommand(manager),
			afterCache: `${warming.join("\n")}\n`,
		},
		plain,
	);
}

/**
 * `/status`: the native summary when the session runs the native features, its statistics otherwise, then every footer
 * status in full (`Live status`, with `✗ ERROR ·` and `⚠ WARNING ·` marks), which the compact footer cannot show.
 */
const status: Row = (bridge, args) => {
	const command = nativeCommand(bridge, "status");
	bridge.run(async () => {
		if (command) await runNative(bridge, command, args);
		else bridge.notice(sessionReport(bridge));
		const statuses = [...bridge.footer.data.getState().statuses];
		if (statuses.length > 0)
			bridge.notice(["Live status", ...statuses.map(([key, entry]) => statusReportLine(key, entry))].join("\n"));
	});
	return { kind: "ran", command: "status" };
};

/** Runs a terminal page in the background. */
const viaTerminal = (bridge: Bridge, name: string, terminal: () => Promise<void>): Outcome => {
	bridge.run(terminal);
	return { kind: "ran", command: name };
};

/** Opens `section` in the Local Web, else (no web settings, or it failed) runs the terminal page. */
const viaWeb = (
	bridge: Bridge,
	name: string,
	section: WebSection,
	terminal: () => Promise<void>,
	instead?: string,
): Outcome =>
	viaTerminal(bridge, name, async () => {
		if (!(await openWebSection(bridge, section, instead))) await terminal();
	});

/** The submit's answer after the model controls ran: the picker they asked for, or nothing more to do. */
const afterControls = (name: string, opened: OpenedPicker): Outcome =>
	opened.view === "model"
		? open("model", opened.query)
		: opened.view === "thinking"
			? open("thinking")
			: { kind: "ran", command: name };

const TABLE: Record<string, Row> = {
	...Object.fromEntries(
		["permissions", "agents", "messages", "cron", "monitor", "loop", "realm", "plan", "usage", "resume"].map((name) => [
			name,
			native(name),
		]),
	),
	modelsettings: (bridge, args, text) => {
		const { cli, rest } = splitCliFlag(args);
		if (rest && rest !== "check") return { kind: "refused", message: "Usage: /modelsettings [check] [--cli]" };
		if (!rest && !cli && webSettingsAvailable(bridge))
			return viaWeb(bridge, "modelsettings", "routes", async () => void native("modelsettings")(bridge, "", text));
		return native("modelsettings")(bridge, rest, text);
	},
	status,
	btw: (bridge, args) => btw(bridge, args.trim()),
	context: (bridge, args) => context(bridge, args.trim()),
	"context-window": async (bridge, args) => {
		const typed = args.trim() || (await pickContextWindow(bridge));
		return typed ? context(bridge, typed, "context-window") : { kind: "ran", command: "context-window" };
	},
	diff: (bridge, args) => diff(bridge, args.trim()),
	help: (bridge, args) => {
		const query = args.trim();
		const named = query ? findCommand(menuCommandsOf(bridge.session), query) : undefined;
		return named ? usage(named) : open("commands", query.replace(/^\//, ""));
	},
	/** `/settings` (`/config`): the Local Web settings when it serves them, `--cli` the terminal list; words run here. */
	settings: async (bridge, args) => {
		let words = splitConfigWords(args);
		if (words[0] === "auto-suggestions") {
			const action = words[1];
			if (words.length > 2 || (action !== undefined && action !== "on" && action !== "off"))
				return { kind: "refused", message: "Usage: /config auto-suggestions [on|off]" };
			words = [action === "on" ? "enable" : action === "off" ? "disable" : "get", "terminal.nextSteps"];
		}
		if (words.length === 0 && webSettingsAvailable(bridge))
			return viaWeb(bridge, "settings", "settings", async () => {}, "use /settings --cli for the terminal list");
		if (words.length === 0 || (words.length === 1 && words[0] === "--cli")) return open("settings");
		const outcome = await runConfigWords(sessionCatalog(bridge), words, "/settings", { listRows: 40 });
		bridge.settingsChanged();
		return outcome.ok
			? { kind: "report", title: "/settings", markdown: outcome.lines.join("\n") }
			: { kind: "refused", message: outcome.lines.join("\n") };
	},
	/**
	 * `/model [ref] [--set-default] [--local]`: picks a model or saves the current/named model as the global or project
	 * default for new chats.
	 */
	model: async (bridge, args) => {
		const ref = args.trim();
		if (!ref) return open("model");
		const tokens = ref.split(/\s+/).filter(Boolean);
		const isDefaultOnly =
			tokens.some((t) => t === "--set-default" || t === "--default") &&
			tokens.every((t) => t === "--set-default" || t === "--default" || t === "--local" || t === "--project");
		if (isDefaultOnly) {
			const scope = tokens.some((t) => t === "--local" || t === "--project") ? "project" : "global";
			return saveCurrentModelAsDefault(bridge, scope);
		}
		const opened: OpenedPicker = {};
		await handleModelCommand(modelControls(bridge, opened), ref);
		// A term no cached model matched refreshed the catalogs: `/model ` completes from the models listed now.
		bridge.commands.refresh(bridge.session);
		return afterControls("model", opened);
	},
	/**
	 * `/effort [level]`: the command (`handleThinkingCommand`): a level the model offers (clamped to what it
	 * runs), the reasoning a provider manages itself, an unknown level, and the saved default beside the picker.
	 */
	effort: async (bridge, args) => {
		const opened: OpenedPicker = {};
		await handleThinkingCommand(modelControls(bridge, opened), args.trim() || undefined);
		return afterControls("effort", opened);
	},
	tree: () => open("tree"),
	fork: (bridge, args) => (args.trim() ? forkLaunch(bridge, args) : open("fork")),
	queue: () => open("queue"),
	keys: () => open("hotkeys"),
	find: () => open("search"),
	links: (bridge, args) => (args.trim() ? links(bridge, args) : open("links")),
	copy: (bridge, args) => (!args.trim() || args.trim() === "message" ? { kind: "copy" } : copyKind(bridge, args)),
	mouse: (_bridge, args) => {
		const word = args.trim();
		if (word === "on") return { kind: "mouse", capture: true };
		if (word === "off") return { kind: "mouse", capture: false };
		return word ? { kind: "refused", message: MOUSE_USAGE } : { kind: "mouse" };
	},
	rename: (bridge, args) => rename(bridge, args),
	new: (bridge, args) => newSession(bridge, args),
	clear: (bridge, args) => newSession(bridge, args),
	reset: (bridge, args) => newSession(bridge, args),
	clone: (bridge) => clone(bridge),
	compact: (bridge, args) => compact(bridge, args),
	export: (bridge, _args, text) => exportSession(bridge, text),
	reload: (bridge) => reload(bridge),
	quit: (bridge) => quit(bridge),
	import: (bridge, _args, text) => importSession(bridge, text),
	changelog: () => changelog(),
	// The provider and model pages run in the background: their dialogs are the client's, and each answers as it is typed.
	// `/providers` (`/login`) and `/logout` open the Local Web providers section; `--cli` or no web keeps the terminal page.
	providers: (bridge, args) => {
		const { cli, rest } = splitCliFlag(args);
		const command = nativeCommand(bridge, "modelsettings");
		const options = command ? { runNative: (name: string, more: string) => runNativeByName(bridge, name, more) } : {};
		const terminal = () => openProviders(bridge, rest || undefined, options);
		return cli || rest
			? viaTerminal(bridge, "providers", terminal)
			: viaWeb(bridge, "providers", "providers", terminal);
	},
	models: (bridge, args) => {
		bridge.run(() => openModels(bridge, args));
		return { kind: "ran", command: "models" };
	},
	logout: (bridge, args) => {
		const { cli, rest } = splitCliFlag(args);
		const terminal = () => openLogout(bridge, rest || undefined);
		return cli || rest ? viaTerminal(bridge, "logout", terminal) : viaWeb(bridge, "logout", "providers", terminal);
	},
	share: (bridge) => share(bridge),
	bug: (bridge, args) => bug(bridge, args.trim() || undefined),
	debug: (bridge) => debug(bridge),
};

/** Every built-in has a row: a new built-in without one fails here, not as a prompt to the model. */
for (const command of BUILTIN_SLASH_COMMANDS)
	if (!TABLE[command.name]) throw new Error(`The terminal client has no disposition for /${command.name}`);

/** Runs built-in `name` (aliases already resolved) with `args`; `text` is the typed line. */
export function runBuiltin(bridge: Bridge, name: string, args: string, text: string): Promise<Outcome> {
	const row = TABLE[name];
	if (!row) return Promise.resolve({ kind: "refused", message: `/${name} is not a built-in command.` });
	return Promise.resolve(row(bridge, args, text));
}
