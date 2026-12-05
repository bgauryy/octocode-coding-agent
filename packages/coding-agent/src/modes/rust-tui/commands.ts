/**
 * `host.commands` (`crates/octocode-tui/WIRE.md` §4.5): every command the `/` menu lists, as the Node menu lists them
 * (`menuCommands`): built-ins, feature, prompt-template and skill commands, aliases on their target's row, in
 * `SLASH_MENU_ORDER` with skills last, each with the argument values the Node menu completes (the session's models, the
 * model's thinking levels, the features' completions) and, on skill rows, the words that point to the skill. The client
 * completes and ranks; the host runs.
 */

import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { SlashCommand } from "@octocodeai/octocode-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { getPromptCommands } from "../../core/prompt-templates.ts";
import { getSkillCommands } from "../../core/skill-commands.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import { buildSkillVocabulary } from "../../octocode/ui/skill-words.ts";
import {
	getAutocompleteSourceTag,
	getSlashCommands,
	type SlashCommandSource,
} from "../interactive/interactive-mode/autocomplete.ts";
import { MENU_ALIASES, menuAliasesOf as aliasesOf, menuRank } from "../interactive/interactive-mode/command-menu.ts";

type HostCommands = Extract<TerminalHostFrame, { type: "host.commands" }>;
type HostCommand = HostCommands["commands"][number];

/**
 * The Node menu's commands with their completers (`getSlashCommands`), skills included, for a session the Node UI does
 * not draw: only the session is read, and the sign-in completer of `/providers` lists none: its page offers the choices.
 */
export function menuCommandsOf(session: AgentSession): SlashCommand[] {
	const host: SlashCommandSource = {
		session,
		settingsManager: session.settingsManager,
		skillCommands: new Map<string, string>(),
		getLoginProviderOptions: () => [],
	};
	return getSlashCommands(host, true);
}

/**
 * Built-ins whose arguments the Node menu completes from live data; `/help` completes from the menu the client already
 * has, and `/providers` opens its page, which offers the providers.
 */
const LIVE_ARGUMENTS: ReadonlySet<string> = new Set(["model", "effort", "resume", "agents", "permissions", "plan"]);

/** The completers already reported as failing, by session: the menu is built again on every model change. */
const failedCompleters = new WeakMap<AgentSession, Set<string>>();

/**
 * The values `command`'s completer offers for an empty argument; none from one that answers later (a promise) or fails.
 * The Node menu runs a feature's completer only while its own command is typed, so a failing one costs that command its
 * completions and nothing else; here every completer runs for the whole menu, which must not fail with it. A completer
 * is the feature's own code, so whatever it throws is its failure: reported once as that feature's error, never ours.
 */
function completedValues(
	session: AgentSession,
	name: string,
	command: Pick<SlashCommand, "getArgumentCompletions"> | undefined,
): string[] {
	let items: ReturnType<NonNullable<SlashCommand["getArgumentCompletions"]>> | undefined;
	try {
		items = command?.getArgumentCompletions?.("");
	} catch (error) {
		const reported = failedCompleters.get(session) ?? new Set<string>();
		failedCompleters.set(session, reported);
		// Before the features are bound nobody hears a feature error: it is said by the first menu built after.
		if (!reported.has(name) && session.featureHost.hasErrorListeners()) {
			reported.add(name);
			session.featureHost.emitError({ source: `/${name}`, event: "argument_completions", error: errorMessage(error) });
		}
		return [];
	}
	return Array.isArray(items) ? items.map((item) => item.value) : [];
}

/** At most this many trigger words go on a skill row (the contract's bound). */
const MAX_TRIGGERS = 64;

/**
 * The words that point the prompt at skill `name`, as the prompt editor's vocabulary keeps them (`buildSkillVocabulary`):
 * its name parts and its declared plain-word triggers, without the generic and short words the vocabulary drops.
 */
function skillTriggers(name: string, declared: readonly string[] = []): string[] {
	const vocabulary = buildSkillVocabulary([{ name, triggers: declared }]);
	const words = new Set([...name.split(/[-_:]+/u), ...declared]);
	return [...words].filter((word) => word.length <= 64 && vocabulary.skillsFor(word).length > 0).slice(0, MAX_TRIGGERS);
}

/** Whether this session runs the native features (the built-ins that need them are listed only then). */
const hasNativeFeatures = (session: AgentSession): boolean =>
	session.resourceLoader.getFeatures().features.some((feature) => feature.sourceInfo.owner === "native");

/**
 * Every command a typed `/name` can run, built-ins first. `includeSkills` lists the skill commands even when the
 * setting hides them from the menu: an unknown-command hint may still name one.
 */
export function commandList(session: AgentSession, includeSkills: boolean): HostCommand[] {
	const native = hasNativeFeatures(session);
	const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
	const registered = session.featureHost.getRegisteredCommands();
	const menu = new Map(menuCommandsOf(session).map((command) => [command.name, command]));
	const builtins: HostCommand[] = BUILTIN_SLASH_COMMANDS.filter((command) => native || !command.requiresNative).map(
		(command) => {
			const live = LIVE_ARGUMENTS.has(command.name)
				? completedValues(session, command.name, menu.get(command.name))
				: [];
			return {
				name: command.name,
				aliases: aliasesOf(command.name),
				description: command.description,
				...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
				argumentValues: live.length > 0 ? live : [...(command.argumentValues ?? [])],
				...(command.argumentKind ? { argumentKind: command.argumentKind } : {}),
				source: "builtin",
			};
		},
	);
	const tagged = (sourceInfo: Parameters<typeof getAutocompleteSourceTag>[0]) => {
		const tag = getAutocompleteSourceTag(sourceInfo);
		return tag ? { sourceTag: tag } : {};
	};
	const templates: HostCommand[] = getPromptCommands(session.promptTemplates, registered).map(({ name, template }) => ({
		name,
		aliases: aliasesOf(name),
		description: template.description ?? "",
		...(template.argumentHint ? { argumentHint: template.argumentHint } : {}),
		argumentValues: [],
		source: "prompt",
		...tagged(template.sourceInfo),
	}));
	const features: HostCommand[] = registered
		.filter((command) => !builtinNames.has(command.invocationName))
		.map((command) => ({
			name: command.invocationName,
			aliases: aliasesOf(command.invocationName),
			description: command.description ?? "",
			...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
			argumentValues: completedValues(session, command.invocationName, command),
			source: "extension",
			...tagged(command.sourceInfo),
		}));
	const skills: HostCommand[] = includeSkills
		? getSkillCommands(session.resourceLoader.getSkills().skills, [...registered, ...session.promptTemplates]).map(
				({ name, skill }) => {
					const triggers = skillTriggers(skill.name, skill.triggers);
					return {
						name,
						aliases: [],
						description: skill.description,
						argumentValues: [],
						source: "skill",
						...tagged(skill.sourceInfo),
						...(triggers.length > 0 ? { triggers } : {}),
					};
				},
			)
		: [];
	return [...builtins, ...templates, ...features, ...skills];
}

/** The menu: aliases are no rows, `SLASH_MENU_ORDER` first, the rest in registration order, skills last. */
export function hostCommands(session: AgentSession): HostCommands {
	const rank = (command: HostCommand): number => menuRank(command.name, command.source === "skill");
	const commands = commandList(session, session.settingsManager.getEnableSkillCommands())
		.filter((command) => command.source === "skill" || !MENU_ALIASES.has(command.name))
		.sort((a, b) => rank(a) - rank(b));
	return { type: "host.commands", commands };
}

/**
 * `host.commands` for the bound session: sent whole after the handshake, a reload and a rebind, and again when a model
 * change or a thinking-level change moved its argument values (the session's models and the model's thinking levels).
 */
export class HostCommandsFeed {
	private readonly send: (frame: HostCommands) => void;
	/** The frame sent last, serialized. */
	private last = "";
	private unsubscribe: (() => void) | undefined;

	constructor(send: (frame: HostCommands) => void) {
		this.send = send;
	}

	sendNow(session: AgentSession): void {
		const frame = hostCommands(session);
		this.last = JSON.stringify(frame);
		this.send(frame);
	}

	/** `host.commands` again when anything in it moved (a model catalog refresh lists other models). */
	refresh(session: AgentSession): void {
		const frame = hostCommands(session);
		const serialized = JSON.stringify(frame);
		if (serialized === this.last) return;
		this.last = serialized;
		this.send(frame);
	}

	/** Follows `session`'s model and thinking-level changes from now on. */
	follow(session: AgentSession): void {
		this.unsubscribe?.();
		this.unsubscribe = session.subscribe((event) => {
			if (
				event.type === "thinking_level_changed" ||
				(event.type === "entry_appended" && event.entry.type === "model_change")
			)
				this.refresh(session);
		});
	}

	dispose(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}
}
