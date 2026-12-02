/**
 * The slash table: every built-in (`BUILTIN_SLASH_COMMANDS`, with the aliases resolved by `parseSlashCommand`) has one
 * disposition. Native rows run their native handler, client rows answer with the view or
 * outcome the client performs, host rows run here, and excluded rows say they are not available. No built-in reaches
 * the model as a prompt.
 */

import type { TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { cacheWarmingReport } from "../../core/cache-warmer/report.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import { splitConfigWords, runConfigWords } from "../../configuration/command.ts";
import { formatSessionReport } from "../../octocode/shared/session-report.ts";
import { findCommand } from "../interactive/interactive-mode/command-menu.ts";
import { statusReportLine } from "../interactive/interactive-mode/footer-status-report.ts";
import { formatResumeCommand } from "../interactive/interactive-mode/helpers.ts";
import { handleModelCommand, handleThinkingCommand } from "../interactive/interactive-mode/model-controls.ts";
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
import { changelog, excluded, importSession } from "./surfaces.ts";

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

/** A built-in with a native handler (`/permissions`, `/resume`): it runs in the background, as typed in the Node UI. */
const native =
	(name: string): Row =>
	(bridge, args) => {
		const command = nativeCommand(bridge, name);
		if (!command) return { kind: "refused", message: `/${name} requires native features.` };
		bridge.run(() => runNative(bridge, command, args));
		return { kind: "ran", command: name };
	};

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

/** The submit's answer after the Node model controls ran: the picker they asked for, or nothing more to do. */
const afterControls = (name: string, opened: OpenedPicker): Outcome =>
	opened.view === "model"
		? open("model", opened.query)
		: opened.view === "thinking"
			? open("thinking")
			: { kind: "ran", command: name };

const only =
	(row: Row, words: readonly string[], name: string): Row =>
	(bridge, args, text) => {
		const first = args.trim().split(/\s+/, 1)[0] ?? "";
		return !first || words.includes(first) ? row(bridge, args, text) : excluded(bridge, `${name} ${first}`);
	};

const TABLE: Record<string, Row> = {
	...Object.fromEntries(
		[
			"permissions",
			"agents",
			"messages",
			"cron",
			"monitor",
			"loop",
			"realm",
			"plan",
			"usage",
			"modelsettings",
			"resume",
		].map((name) => [name, native(name)]),
	),
	status,
	btw: (bridge, args) => btw(bridge, args.trim()),
	context: (bridge, args) => context(bridge, args.trim()),
	diff: (bridge, args) => diff(bridge, args.trim()),
	help: (bridge, args) => {
		const query = args.trim();
		const named = query ? findCommand(menuCommandsOf(bridge.session), query) : undefined;
		return named ? usage(named) : open("commands", query.replace(/^\//, ""));
	},
	settings: async (bridge, args) => {
		const words = splitConfigWords(args);
		if (words.length === 0) return open("settings");
		const outcome = await runConfigWords(sessionCatalog(bridge), words, "/settings", { listRows: 40 });
		bridge.settingsChanged();
		return outcome.ok
			? { kind: "report", title: "/settings", markdown: outcome.lines.join("\n") }
			: { kind: "refused", message: outcome.lines.join("\n") };
	},
	/**
	 * `/model [ref]`: the Node UI's command (`handleModelCommand`): a short or full id, a catalog refresh before a term
	 * nothing matches, a confirmation for an id its provider does not list, the Bedrock and cache-switch notices, and
	 * the picker searching an unmatched term. Saving a default stays in the Node UI.
	 */
	model: async (bridge, args) => {
		const ref = args.trim();
		if (!ref) return open("model");
		if (/--(?:set-)?default$/.test(ref)) return excluded(bridge, "model --set-default");
		const opened: OpenedPicker = {};
		await handleModelCommand(modelControls(bridge, opened), ref);
		// A term no cached model matched refreshed the catalogs: `/model ` completes from the models listed now.
		bridge.commands.refresh(bridge.session);
		return afterControls("model", opened);
	},
	/**
	 * `/effort [level]`: the Node UI's command (`handleThinkingCommand`): a level the model offers (clamped to what it
	 * runs), the reasoning a provider manages itself, an unknown level, and the saved default beside the picker.
	 */
	effort: async (bridge, args) => {
		const opened: OpenedPicker = {};
		await handleThinkingCommand(modelControls(bridge, opened), args.trim() || undefined);
		return afterControls("effort", opened);
	},
	tree: () => open("tree"),
	fork: only(() => open("fork"), [], "fork"),
	queue: () => open("queue"),
	keys: () => open("hotkeys"),
	find: () => open("search"),
	links: only(() => open("links"), [], "links"),
	copy: only(() => ({ kind: "copy" }), ["message"], "copy"),
	mouse: (_bridge, args) => {
		const word = args.trim();
		if (word === "on") return { kind: "mouse", capture: true };
		if (word === "off") return { kind: "mouse", capture: false };
		return word ? { kind: "refused", message: "Usage: /mouse [on|off]" } : { kind: "mouse" };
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
	// Sign-in, provider and model pages, sharing, bug reports and the debug report are Node screens.
	...Object.fromEntries(
		["models", "providers", "logout", "share", "bug", "debug"].map((name) => [
			name,
			((bridge) => excluded(bridge, name)) satisfies Row,
		]),
	),
};

/** Every built-in has a row: a new built-in without one fails here, not as a prompt to the model. */
for (const command of BUILTIN_SLASH_COMMANDS)
	if (!TABLE[command.name]) throw new Error(`The terminal client has no disposition for /${command.name}`);

/** Runs built-in `name` (aliases already resolved) with `args`; `text` is the typed line. */
export function runBuiltin(bridge: Bridge, name: string, args: string, text: string): Promise<Outcome> {
	const row = TABLE[name];
	if (!row) return Promise.resolve(excluded(bridge, name));
	return Promise.resolve(row(bridge, args, text));
}
