/**
 * `submit` (`crates/octocode-tui/WIRE.md` §5.1): a typed line runs the Node editor's submit order
 * (`setupEditorSubmitHandler`) under the terminal's origin with the default source `interactive`, never as an RPC
 * prompt. Empty: the carried lines. `/`: a refusal, a built-in's slash-table row, or the session's own command path.
 * `!`/`!!`: user bash. While the startup inputs run, or during compaction: held. While streaming: queued. Otherwise: a
 * prompt on the terminal's connection, put back in the editor when Esc stops it before it reached the model.
 */

import type { TerminalClientFrameOf, TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { isCommandLine } from "../../core/agent-session/prompt-expansion.ts";
import { withInputOrigin } from "../../core/input-origin.ts";
import { getBuiltinCommand, parseSlashCommand } from "../../core/slash-commands.ts";
import { REFUSAL_SEND_HINT, slashRefusal } from "../interactive/interactive-mode/slash-refusal.ts";
import { formatKeyText } from "../../theme/hints.ts";
import type { Bridge } from "./bridge.ts";
import { commandList } from "./commands.ts";
import { type BridgeQueue, promptAccepted } from "./queue.ts";
import { uiRequest } from "./session-ui.ts";
import { runBuiltin } from "./slash-table.ts";

type Outcome = TerminalSubmitOutcome;
type SubmitFrame = TerminalClientFrameOf<"submit">;

/** What the client's frames change between them (`requests.ts`): the queue, startup, the prompt being watched. */
export interface SubmitState {
	readonly queue: BridgeQueue;
	/** Until the startup inputs have run, a typed line waits (`holdForStartup`). */
	starting: boolean;
	/** Esc presses that stopped a run (`app abort`), so a prompt that never reached the model goes back to the editor. */
	clientAborts: number;
	/** The last frame answered in arrival order (`requests.ts`); the next one waits for it. */
	turn: Promise<void>;
	/** The slash line refused last: the same line submitted again goes to the model as a literal message. */
	refused?: string;
	/** The queue id of the line typed while startup ran; it is sent when startup ends (`startupEnded`). */
	startupLine?: string;
	/** Stops watching the last idle prompt for an Esc before it reached the model. */
	unwatchPrompt?: () => void;
}

export const submitState = (queue: BridgeQueue): SubmitState => ({
	queue,
	starting: true,
	clientAborts: 0,
	turn: Promise.resolve(),
});

/** The interrupt key as the Node hints name it (`interruptKey`), from the keybindings the client was sent. */
const interruptKeyText = (bridge: Bridge): string =>
	formatKeyText(bridge.keybindings.getKeys("app.interrupt").join("/"));

/**
 * Whether a typed line waits for startup: only while no run is going. The Node UI holds a line until its own startup is
 * done (`handleStartupSubmit`) and queues one typed during a startup prompt's run into that run, as at any other time;
 * a line typed between two startup prompts waits for them all.
 */
const holdsForStartup = (bridge: Bridge, state: SubmitState): boolean => state.starting && !bridge.session.isStreaming;

/**
 * Enter while startup is idle (`handleStartupSubmit`): the line waits in the queue, where Esc takes it back to
 * the editor (the client restores queued lines and clears the queue); a second Enter replaces it.
 */
function holdForStartup(bridge: Bridge, state: SubmitState, text: string, mode: "steer" | "followUp"): Outcome {
	const { queue } = state;
	if (state.startupLine !== undefined && queue.isHeld(state.startupLine)) queue.edit(state.startupLine, text);
	else {
		queue.hold(text, mode);
		state.startupLine = queue
			.items()
			.filter((item) => item.mode === mode && queue.isHeld(item.id))
			.at(-1)?.id;
	}
	const cancelKey = interruptKeyText(bridge);
	bridge.status(`Sends when startup finishes${cancelKey ? ` · ${cancelKey} cancels` : ""}`);
	return { kind: "held" };
}

/**
 * Startup is done (`dispatchStartupSubmit`): the line held for it goes now, unless Esc took it back. One being edited in
 * the queue list goes when it is released there.
 */
export function startupEnded(bridge: Bridge, state: SubmitState): void {
	state.starting = false;
	const id = state.startupLine;
	state.startupLine = undefined;
	// A client that has gone takes nothing more: what it typed is not sent for it.
	if (bridge.closed || id === undefined || !state.queue.items().some((item) => item.id === id && !item.held)) return;
	state.queue.release(id);
}

/** Esc cleared the queue while startup ran (`cancelStartupSubmit`): the held line is back in the editor. */
export function startupLineCancelled(bridge: Bridge, state: SubmitState): void {
	if (state.startupLine === undefined || state.queue.isHeld(state.startupLine)) return;
	state.startupLine = undefined;
	bridge.status("Not sent: the prompt stays in the editor");
}

/**
 * A prompt sent while idle (`submitPrompt`): when Esc stops its run before the prompt reached the transcript (it was
 * still preparing: the compaction check, `before_agent_start`), nothing was recorded, so the text goes back to the
 * editor with a warning. Only the newest prompt is watched, and only until its invoke settled: a prompt an input
 * handler took, or one that failed to start, started no run, and a later run is not its to answer for. Returns the
 * function that ends the watch.
 */
function returnIfUnsent(bridge: Bridge, state: SubmitState, text: string): () => void {
	state.unwatchPrompt?.();
	const session = bridge.session;
	const aborts = state.clientAborts;
	let reached = false;
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_start" && event.message.role === "user") reached = true;
		if (event.type !== "agent_settled") return;
		stop();
		if (reached || !event.aborted || state.clientAborts === aborts || bridge.session !== session) return;
		// Ahead of whatever was typed since, as Node's `prependToEditorDraft` keeps that draft.
		bridge.send(uiRequest({ method: "set_editor_text", text, prepend: true }));
		bridge.notice("Cancelled before it reached the model: the prompt is back in the editor", "warning");
	});
	const stop = () => {
		unsubscribe();
		if (state.unwatchPrompt === stop) state.unwatchPrompt = undefined;
	};
	state.unwatchPrompt = stop;
	return stop;
}

/** Why `/name args` does not run, as the Node editor asks it (`slashRefusal`), over the commands the menu lists. */
const refusalOf = (bridge: Bridge, text: string, name: string, args: string): string | undefined =>
	slashRefusal(
		{ getSlashCommands: () => commandList(bridge.session, true), session: bridge.session },
		text,
		name,
		args,
	);

export function submit(bridge: Bridge, state: SubmitState, frame: SubmitFrame): Promise<Outcome> {
	return withInputOrigin("terminal", () => submitInOrder(bridge, state, frame));
}

async function submitInOrder(bridge: Bridge, state: SubmitState, frame: SubmitFrame): Promise<Outcome> {
	const text = frame.text.trim();
	const session = bridge.session;
	const mode = frame.intent === "followUp" ? "followUp" : "steer";
	if (!text) {
		// Enter in an empty editor sends the lines carried over a session switch; with none it only clears the editor
		// (`sent` would put an empty line in the client's history).
		if (!state.queue.hasCarried()) {
			if (holdsForStartup(bridge, state)) bridge.status("Startup is still in progress");
			return { kind: "editor", text: "" };
		}
		if (session.isCompacting)
			return {
				kind: "refused",
				message: "Compaction is running; press Enter again when it ends to send the queued messages",
			};
		await state.queue.sendCarried();
		return { kind: "sent" };
	}

	const parsed = text.startsWith("/") ? parseSlashCommand(text) : undefined;
	if (parsed) {
		const refusal = refusalOf(bridge, text, parsed.name, parsed.args);
		if (refusal) {
			if (state.refused !== text) {
				state.refused = text;
				return { kind: "refused", message: `${refusal} ${REFUSAL_SEND_HINT}` };
			}
			state.refused = undefined;
			// Held lines are sent later with command expansion, so a literal waits for compaction to end.
			if (session.isCompacting)
				return {
					kind: "refused",
					message: "Compaction is running: press Enter again after it finishes to send this as a message.",
				};
			await promptAccepted(bridge, text, {
				attachImagePaths: true,
				expandPromptTemplates: false,
				...(session.isStreaming ? { streamingBehavior: "steer" as const } : {}),
			});
			return { kind: "sent" };
		}
		state.refused = undefined;
		const builtin = getBuiltinCommand(parsed.name);
		if (builtin) {
			try {
				return await runBuiltin(bridge, builtin.name, parsed.args, text);
			} catch (error) {
				return { kind: "refused", message: errorMessage(error) };
			}
		}
	} else state.refused = undefined;

	if (text.startsWith("!")) {
		const excludeFromContext = text.startsWith("!!");
		const command = (excludeFromContext ? text.slice(2) : text.slice(1)).trim();
		if (command) {
			if (session.isBashRunning)
				return { kind: "refused", message: "A bash command is already running. Press Esc to cancel it first." };
			// Its output arrives on the stream; the editor clears at once.
			bridge.run(async () => {
				try {
					await bridge.port.invoke("runUserBash", command, { excludeFromContext });
				} catch (error) {
					bridge.notice(errorMessage(error), "error");
				}
			});
			return { kind: "ran", command: "!" };
		}
	}

	const commandLine = isCommandLine(session.featureHost, text);
	// A prompt typed while startup is idle would race the startup prompts; commands go their usual way.
	if (holdsForStartup(bridge, state) && !commandLine) return holdForStartup(bridge, state, text, mode);
	if (session.isCompacting) {
		// A feature command runs at once; other input waits for compaction to end.
		if (commandLine) {
			await promptAccepted(bridge, text, { attachImagePaths: true });
			return { kind: "ran", command: parsed?.name ?? text };
		}
		state.queue.hold(text, mode);
		return { kind: "held" };
	}

	if (session.isStreaming) {
		// A command line runs at once on this path, never as steering text.
		await promptAccepted(bridge, text, {
			attachImagePaths: true,
			streamingBehavior: mode,
		});
		return commandLine ? { kind: "ran", command: parsed?.name ?? text } : { kind: "queued", mode };
	}

	if (commandLine) {
		// A feature command may wait on the client (a picker, a dialog) before it is done, so the line is answered at
		// once; a failure before it is accepted becomes a notice.
		bridge.run(async () => {
			try {
				await promptAccepted(bridge, text, { attachImagePaths: true });
			} catch (error) {
				bridge.notice(errorMessage(error), "error");
			}
		});
		return { kind: "ran", command: parsed?.name ?? text };
	}

	// The one prompt route: the line is accepted once its run has started (or it was handled or queued), so a second
	// line typed meanwhile finds the run and steers it. Slash lines are no prompts (`submitPrompt` leaves them alone).
	const stop = text.startsWith("/") ? undefined : returnIfUnsent(bridge, state, text);
	try {
		await promptAccepted(bridge, text, { attachImagePaths: true }, stop);
	} catch (error) {
		// Refused: no run starts, so there is nothing to watch.
		stop?.();
		throw error;
	}
	return { kind: "sent" };
}
