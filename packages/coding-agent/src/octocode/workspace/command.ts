import type { FeatureContext } from "../../core/features/index.ts";
import { say, type Subcommand, wordCompletions } from "../shared/commands.ts";
import { ITEM_REF } from "../shared/item-ref.ts";
import { plural } from "../shared/text.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { WarningEntry } from "@octocodeai/octocode-contracts";
import { formatWarnings } from "../../core/application/warnings-format.ts";

/** The pages `/web` opens, which this session's own server can also serve. */
export type WorkspaceView = "board" | "activity";
/** Settings sections that `/web settings [section]` can deep-link into. */
export const WEB_SETTINGS_SECTIONS = [
	"providers",
	"settings",
	"routes",
	"mcp",
	"harness",
	"runners",
	"security",
	"tools",
	"research",
	"sources",
] as const;
export type WebSettingsSection = (typeof WEB_SETTINGS_SECTIONS)[number];
/** The pages the user-level daemon opens (`view` in the launch URL). */
export type WebView = WorkspaceView | "warnings" | "settings";

/** The usage line: `stop` only where a daemon can be stopped. */
const usage = (stop: boolean) =>
	`Usage: /web [backlogs | item <id> | settings [section] | providers${stop ? " | stop" : ""}]`;

function isSettingsSection(value: string): value is WebSettingsSection {
	return (WEB_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/** `/web` arguments: the view to open and optional item or settings section. Undefined when the arguments are not valid. */
export function parseWebArgs(
	args: string,
): { view: WorkspaceView | "settings"; item?: string; section?: WebSettingsSection } | undefined {
	const [word, second, ...extra] = args.trim().split(/\s+/).filter(Boolean);
	if (word === undefined) return { view: "activity" };
	if (word === "backlogs" && second === undefined) return { view: "board" };
	if (word === "providers" && second === undefined) return { view: "settings", section: "providers" };
	if (word === "settings" || word === "config") {
		if (extra.length > 0) return undefined;
		if (second === undefined) return { view: "settings" };
		const section = second.toLowerCase();
		return isSettingsSection(section) ? { view: "settings", section } : undefined;
	}
	if (word !== "item" || extra.length || second === undefined) return undefined;
	const item = second.toUpperCase();
	return ITEM_REF.test(item) ? { view: "board", item } : undefined;
}

/**
 * What `/web` did with the daemon's page: opened it in a window or browser, or only gave its address; the daemon's pid,
 * and its idle limit in minutes (absent when the daemon reports none).
 */
export interface DaemonOpened {
	opened: boolean;
	pid: number;
	idleMinutes?: number;
}

/** The line after the daemon's page opened (or its address was given): how long it lives and where to see or stop it. */
function daemonText(result: DaemonOpened | undefined): string {
	const name = result ? `octocode-agent-web-${result.pid}` : "octocode-agent-web-<pid>";
	const lead = result && !result.opened ? "The web workspace is ready at the link above." : "Opened the web workspace.";
	const idle = result?.idleMinutes ? plural(result.idleMinutes, "minute") : "its idle time";
	return `${lead} It keeps running after this session closes and stops by itself after ${idle} with no browser tab and no attached session (/processes lists it as ${name}; /web stop ends it now).`;
}

/**
 * `/web`: the user-level daemon's page when `daemon` is given (every session), else this session's own server. When the
 * daemon cannot start or this session cannot attach, the session's own server opens instead, after a warning that says
 * why, so `/web` never fails silently. `/web stop` stops the daemon with `stop`.
 */
export function webCommand(
	/** This session's own server, the fallback: opens the page and resolves to its address. */
	open: (ctx: FeatureContext, view: WorkspaceView, item?: string) => Promise<string>,
	/** The user-level daemon: opens its page on this session; throws when it cannot. */
	daemon?: (
		ctx: FeatureContext,
		view: WorkspaceView | "settings",
		item?: string,
		section?: WebSettingsSection,
	) => Promise<DaemonOpened | undefined>,
	/** Stops the user-level daemon: the pid it stopped, or undefined when none runs. */
	stop?: () => Promise<number | undefined>,
): Subcommand {
	const firstWords = stop
		? (["backlogs", "item", "settings", "config", "providers", "stop"] as const)
		: (["backlogs", "item", "settings", "config", "providers"] as const);
	return {
		description: "Open the web workspace",
		argumentHint: stop ? "[backlogs|item <id>|settings [section]|stop]" : "[backlogs|item <id>|settings [section]]",
		argumentWords: firstWords,
		complete: (prefix) => {
			const trimmed = prefix.trimStart();
			const match = /^(settings|config)\s+(.*)$/i.exec(trimmed);
			if (match) {
				const head = (match[1] ?? "").toLowerCase();
				const part = (match[2] ?? "").toLowerCase();
				const hits = WEB_SETTINGS_SECTIONS.filter((section) => section.startsWith(part)).map((section) => ({
					value: `${head} ${section}`,
					label: section,
				}));
				return hits.length > 0 ? hits : null;
			}
			return wordCompletions(
				stop ? ["backlogs", "item", "settings", "providers", "stop"] : ["backlogs", "item", "settings", "providers"],
				prefix,
			);
		},
		async handler(args, ctx) {
			if (stop && args.trim() === "stop") {
				try {
					const pid = await stop();
					say(
						ctx,
						pid === undefined
							? "No web daemon is running."
							: `Stopped the web daemon (pid ${pid}): its pages and published links close within 30 seconds. Sessions keep running; /web starts it again.`,
					);
				} catch (error) {
					say(ctx, `Could not stop the web daemon: ${errorMessage(error)}`, "error");
				}
				return;
			}
			const parsed = parseWebArgs(args);
			if (!parsed) {
				say(ctx, usage(Boolean(stop)), "warning");
				return;
			}
			const { view, item, section } = parsed;
			const daemonArgs: [string?, WebSettingsSection?] | [] = section ? [item, section] : item ? [item] : [];
			const itemArg = item ? [item] : [];
			if (daemon) {
				try {
					say(ctx, daemonText(await daemon(ctx, view, ...daemonArgs)));
					return;
				} catch (error) {
					say(
						ctx,
						`The web daemon could not start (${errorMessage(error)}), so this session serves the page itself.`,
						"warning",
					);
				}
			}
			try {
				const fallbackView: WorkspaceView = view === "settings" ? "activity" : view;
				const url = await open(ctx, fallbackView, ...itemArg);
				say(
					ctx,
					`Opened the web workspace at ${url}\nKeep this session open for live updates; it stops when the session ends.`,
				);
			} catch (error) {
				say(ctx, "Could not open the web workspace: " + errorMessage(error), "error");
			}
		},
	};
}

/**
 * `/warnings`: opens the web workspace on the warnings page through the user-level daemon (`daemon`). Where no page
 * opens (the daemon cannot start, or only its address was given: SSH, headless) the list is printed in the terminal
 * too, from the same formatter. With nothing unresolved it says so and opens nothing; `/warnings text` only prints.
 */
export function warningsCommand(
	daemon: ((ctx: FeatureContext, view: WebView) => Promise<DaemonOpened | undefined>) | undefined,
	list: () => readonly WarningEntry[],
): Subcommand {
	return {
		description: "Show warnings and how to fix them",
		argumentHint: "[text]",
		complete: (prefix) => wordCompletions(["text"], prefix),
		async handler(args, ctx) {
			const word = args.trim();
			if (word !== "" && word !== "text") {
				say(ctx, "Usage: /warnings [text]", "warning");
				return;
			}
			const lines = formatWarnings(list());
			const printList = () => (lines.length === 0 ? say(ctx, "No warnings.") : say(ctx, lines.join("\n"), "warning"));
			if (word === "text" || !daemon || lines.length === 0) {
				printList();
				return;
			}
			try {
				const opened = await daemon(ctx, "warnings");
				if (opened?.opened === false) printList();
			} catch (error) {
				say(ctx, `The web workspace could not open (${errorMessage(error)}).`, "warning");
				printList();
			}
		},
	};
}
