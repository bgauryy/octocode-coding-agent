/**
 * Answers the client's frames (`crates/octocode-tui/WIRE.md` §5): every frame with an `id` gets exactly one `response`,
 * its data typed by `TerminalResponseDataSchemas`. Frames are answered concurrently, so a `submit` that opens a dialog
 * can wait for the `ui.response` a later frame carries; only the frames that decide by what is running or queued
 * (`takesTurn`) are answered one at a time, in the order they arrived. The transport has already refused frames outside
 * the contract, so `app`, `rpc` and `invoke` arrive only with their allowlisted commands; each is checked again here.
 */

import type { TSchema } from "typebox";
import { Errors } from "typebox/value";
import { animationClock } from "@octocodeai/octocode-tui";
import { compileLazily } from "../../utils/compile-lazily.ts";
import { renderHistoryMessages } from "./message-render.ts";
import {
	TERMINAL_INVOKE_OPERATIONS,
	TerminalResponseDataSchemas,
	type TerminalClientFrame,
	type TerminalClientFrameOf,
	type TerminalRequestType,
	type TerminalResponseData,
	type TerminalStopActiveWorkAnswer,
} from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { withInputOrigin } from "../../core/input-origin.ts";
import { cycleModel, cycleThinkingLevel } from "../../core/slash/model.ts";
import type { Bridge } from "./bridge.ts";
import { openForClient } from "./open.ts";
import type { BridgeQueue } from "./queue.ts";
import { runRpc } from "./rpc.ts";
import { listSettings, listThemes, setSetting, setTheme } from "./settings.ts";
import { modelControls } from "./slash-host.ts";
import { startupLineCancelled, submit, type SubmitState } from "./submit.ts";

type Answer<T extends TerminalRequestType> = (
	bridge: Bridge,
	frame: TerminalClientFrameOf<T>,
	state: SubmitState,
) => TerminalResponseData<T> | Promise<TerminalResponseData<T>>;

const APP_ACTIONS: ReadonlySet<string> = new Set(["abort", "setModel", "setThinking"]);
const INVOKE_OPERATIONS: ReadonlySet<string> = new Set(TERMINAL_INVOKE_OPERATIONS);

/**
 * The queue list's RPC commands on the whole queue, the bridge's held lines included (`queue.ts`): a held line's id
 * is the bridge's, any other goes to the session. Undefined for every other command.
 */
function queueRpc(queue: BridgeQueue, command: TerminalClientFrameOf<"rpc">["command"]): unknown {
	switch (command.type) {
		case "clear_queue":
			return queue.clear();
		case "remove_queued":
			return queue.isHeld(command.queueId) ? { removed: queue.remove(command.queueId) } : undefined;
		case "move_queued":
			return queue.isHeld(command.queueId) ? { moved: queue.move(command.queueId, command.direction) } : undefined;
		default:
			return undefined;
	}
}

/**
 * `holdQueuedInput`, `releaseQueuedInput` and `setQueuedInputMode` on a held line, and a released session line the
 * client must not send.
 */
function queueInvoke(bridge: Bridge, queue: BridgeQueue, frame: TerminalClientFrameOf<"invoke">): unknown {
	const [id, text] = frame.args as [string, string?];
	if (frame.op === "setQueuedInputMode") return queue.setItemMode(id, text === "steer" ? "steer" : "followUp");
	if (frame.op === "holdQueuedInput") {
		if (queue.isHeld(id)) return queue.holdForEdit(id) ?? null;
		return undefined;
	}
	if (frame.op !== "releaseQueuedInput") return undefined;
	if (queue.isHeld(id)) return queue.release(id, text);
	const released = withInputOrigin("terminal", () => bridge.port.invoke("releaseQueuedInput", id, text));
	// With no run to wait for, the message is sent here; the client never sends it.
	return queue.sendReleased(released);
}

type Direction = "forward" | "backward";

/**
 * The model and thinking-level keys (`cycleModel`, `cycleThinkingLevel`): the host's own steps, which say what
 * changed (`Switched to …`, `Thinking level: …`) or why nothing did (`Only one model available`). The reply is the
 * model and thinking level the session has now.
 */
async function cycled(bridge: Bridge, command: "cycle_model" | "cycle_thinking_level", direction: Direction) {
	const host = modelControls(bridge);
	if (command === "cycle_thinking_level") cycleThinkingLevel(host);
	else await cycleModel(host, direction);
	const { model, thinkingLevel } = bridge.session;
	return { ...(model ? { model: `${model.provider}/${model.id}` } : {}), thinkingLevel };
}

/**
 * Esc while a prompt still prepares (no run id yet), as an `app abort`: the queues are taken in the same tick (the
 * client's `clear_queue` waits for its turn, so the stop must not overtake it and drop their text), then the stop, and
 * the answer gives the withdrawn texts back as the `abort` command's receipt does. A prompt the stop took before the
 * model saw it goes back to the editor (`submit.ts`).
 */
async function stopActiveWork(bridge: Bridge, state: SubmitState): Promise<TerminalStopActiveWorkAnswer> {
	state.clientAborts++;
	const { steering, followUp } = state.queue.clear();
	await withInputOrigin("terminal", () => bridge.port.invoke("stopActiveWork"));
	return { withdrawn: [...steering, ...followUp] };
}

/** A default saved from `/model` or `/effort`: the settings and badges refresh, and a project value that wins is named. */
function savedDefault(
	bridge: Bridge,
	command: { action: "setModel" | "setThinking"; scope?: "global" | "project" | "model"; level?: string },
): void {
	bridge.settingsChanged();
	const project = bridge.session.settingsManager.getProjectSettings();
	if (command.action === "setThinking") {
		const scopeLabel = command.scope === "model" ? " (this model)" : command.scope === "project" ? " (project)" : "";
		bridge.status(`Default thinking level${scopeLabel}: ${command.level}`);
		if (
			command.scope !== "project" &&
			command.scope !== "model" &&
			project.defaultThinkingLevel !== undefined &&
			project.defaultThinkingLevel !== command.level
		)
			bridge.notice(
				`This project's defaultThinkingLevel (${project.defaultThinkingLevel}) takes precedence here; change it with /effort --set-default --local.`,
				"warning",
			);
		return;
	}
	const scopeLabel = command.scope === "project" ? " (this project)" : "";
	const saved =
		command.action === "setModel" &&
		"provider" in command &&
		"modelId" in command &&
		typeof command.provider === "string" &&
		typeof command.modelId === "string"
			? `: ${command.provider}/${command.modelId}`
			: "";
	bridge.status(`Default model saved${scopeLabel}${saved}`);
	if (command.scope !== "project" && (project.defaultModel !== undefined || project.defaultProvider !== undefined))
		bridge.notice(
			`This project's default model (${project.defaultProvider ?? "?"}/${project.defaultModel ?? "?"}) takes precedence here; change it with /model --set-default --local.`,
			"warning",
		);
}

const ANSWERS: { [T in TerminalRequestType]: Answer<T> } = {
	submit: (bridge, frame, state) => submit(bridge, state, frame),
	app: (bridge, frame, state) => {
		if (!APP_ACTIONS.has(frame.command.action)) throw new Error(`${frame.command.action} goes through submit`);
		if (frame.command.id !== frame.id) throw new Error("The command id must equal the frame id");
		// Esc stopping a run: a prompt it stopped before the model saw it goes back to the editor (`submit.ts`).
		if (frame.command.action === "abort") state.clientAborts++;
		const executed = bridge.connection.execute(frame.command);
		const command = frame.command;
		if ((command.action === "setModel" || command.action === "setThinking") && command.persist)
			return Promise.resolve(executed).then((receipt) => {
				if (receipt.status === "accepted") savedDefault(bridge, command);
				return receipt;
			});
		if (command.action === "setModel")
			return Promise.resolve(executed).then((receipt) => {
				if (receipt.status === "accepted") {
					const active = bridge.session?.model;
					const switched =
						active && active.provider === command.provider && active.id === command.modelId
							? `${active.provider}/${active.id}`
							: undefined;
					if (switched) bridge.status(`Switched to ${switched}`);
				}
				return receipt;
			});
		return executed;
	},
	rpc: (bridge, frame, state) => {
		const queued = queueRpc(state.queue, frame.command);
		if (queued !== undefined) {
			if (frame.command.type === "clear_queue") startupLineCancelled(bridge, state);
			return queued;
		}
		if (frame.command.type === "cycle_thinking_level")
			return withInputOrigin("terminal", () => cycled(bridge, "cycle_thinking_level", "forward"));
		// A fork's rebind starts the new session for `fork`.
		const run = () => runRpc(bridge.runtime, () => bridge.session, frame.id, frame.command);
		return frame.command.type === "fork" ? bridge.expect("fork", run) : run();
	},
	invoke: async (bridge, frame, state) => {
		if (!INVOKE_OPERATIONS.has(frame.op)) throw new Error(`${frame.op} is not available to the terminal client`);
		const queued = queueInvoke(bridge, state.queue, frame);
		if (queued !== undefined) return queued;
		if (frame.op === "stopActiveWork") return stopActiveWork(bridge, state);
		if (frame.op === "cycleModel")
			return withInputOrigin("terminal", () =>
				cycled(bridge, "cycle_model", (frame.args as [Direction?])[0] ?? "forward"),
			);
		const invoke = bridge.port.invoke.bind(bridge.port) as (op: string, ...args: unknown[]) => unknown;
		const result = await withInputOrigin("terminal", () => invoke(frame.op, ...frame.args));
		return result === undefined ? null : JSON.parse(JSON.stringify(result));
	},
	history: async (bridge, frame) =>
		renderHistoryMessages(
			bridge.port.history({
				...(frame.before !== undefined ? { before: frame.before } : {}),
				...(frame.activityBefore !== undefined ? { activityBefore: frame.activityBefore } : {}),
				...(frame.limit !== undefined ? { limit: frame.limit } : {}),
				sessionId: bridge.session.sessionId,
			}),
			(type) => bridge.session.featureHost.getMessageRenderer(type),
		),
	"asset.read": (bridge, frame) => {
		const payload = bridge.port.readAsset(frame.assetId, bridge.session.sessionId);
		if (!payload) throw new Error(`Asset ${frame.assetId} is not available`);
		return payload;
	},
	"sessions.list": (bridge, frame) => bridge.pickers.list(frame),
	"sessions.remove": (bridge, frame) => bridge.pickers.remove(frame),
	"sessions.rename": (bridge, frame) => bridge.pickers.rename(frame),
	"settings.list": (bridge, frame) => listSettings(bridge, frame.scope),
	"settings.set": (bridge, frame) => setSetting(bridge, frame.key, frame.value, frame.scope),
	"themes.list": (bridge) => listThemes(bridge),
	"theme.set": (bridge, frame) => setTheme(bridge, frame.name, frame.preview === true, frame.auto),
	open: (bridge, frame) =>
		openForClient(
			{
				sent: bridge.sent,
				notices: {
					settingsManager: bridge.session.settingsManager,
					showStatus: (message) => bridge.status(message),
					showWarning: (message) => bridge.notice(message, "warning"),
					showError: (message) => bridge.notice(message, "error"),
				},
				scanSession: () =>
					bridge.sent.recordValue(
						{ messages: bridge.session.messages, entries: bridge.session.sessionManager.getEntries() },
						bridge.runtime.cwd,
					),
			},
			frame.target,
		),
	"permission.cycle": async (bridge) => ({
		changed: (await bridge.ui.emit({ type: "permission.cycle" })).includes(true),
	}),
};

type Request = Extract<TerminalClientFrame, { type: TerminalRequestType }>;

function isRequest(frame: TerminalClientFrame): frame is Request {
	return Object.hasOwn(ANSWERS, frame.type);
}

const QUEUE_RPC: ReadonlySet<string> = new Set(["clear_queue", "remove_queued", "move_queued"]);
const QUEUE_INVOKE: ReadonlySet<string> = new Set(["holdQueuedInput", "releaseQueuedInput", "setQueuedInputMode"]);

/**
 * Frames that decide by whether a run is going or by what is queued, and change it: a typed line and the queue list's
 * edits. Two of them answered at once would both see the state before either changed it (two lines typed back to back
 * would each start a prompt as if idle), so each waits for the one before. The picker sends a setting write and its refresh back
 * to back. Keep both in order with submissions so the picker and the next request see the saved value.
 * Esc and dialog answers must still get through while a typed line waits.
 */
function takesTurn(frame: Request): boolean {
	if (frame.type === "submit" || frame.type === "settings.set" || frame.type === "settings.list") return true;
	if (frame.type === "rpc") return QUEUE_RPC.has(frame.command.type);
	return frame.type === "invoke" && QUEUE_INVOKE.has(frame.op);
}

const RESPONSE_VALIDATORS: Partial<Record<string, ReturnType<typeof compileLazily>>> = Object.fromEntries(
	Object.entries(TerminalResponseDataSchemas as Record<string, TSchema>).map(([key, schema]) => [
		key,
		compileLazily(schema),
	]),
);

/** What a request answers with is checked against its schema before it leaves: a drifted reply is an error reply. */
function checkResponseData(type: string, data: unknown): void {
	const check = RESPONSE_VALIDATORS[type];
	if (!check || check().Check(data)) return;
	const schema = (TerminalResponseDataSchemas as Partial<Record<string, TSchema>>)[type];
	if (!schema) return;
	const [first] = Errors(schema, data);
	if (first) throw new Error(`Invalid ${type} response at ${first.instancePath || "/"}: ${first.message}`);
}

async function respond(bridge: Bridge, frame: Request, state: SubmitState): Promise<void> {
	const answer = ANSWERS[frame.type] as Answer<typeof frame.type>;
	try {
		const data = await answer(bridge, frame, state);
		checkResponseData(frame.type, data);
		bridge.send({ type: "response", id: frame.id, ok: true, data });
	} catch (error) {
		bridge.send({ type: "response", id: frame.id, ok: false, error: errorMessage(error).split("\n")[0] ?? "" });
	}
}

/** Answers one client frame; never throws (a failure becomes the frame's `ok:false` response or a fault notice). */
export async function answerFrame(bridge: Bridge, frame: TerminalClientFrame, state: SubmitState): Promise<void> {
	if (isRequest(frame)) {
		if (!takesTurn(frame)) return respond(bridge, frame, state);
		const turn = state.turn.then(() => respond(bridge, frame, state));
		// A failure is this frame's (it is returned below, to the caller's fault report); the next frame still gets its turn.
		state.turn = turn.then(
			() => {},
			() => {},
		);
		return turn;
	}
	try {
		await notification(bridge, frame);
	} catch (error) {
		bridge.fault(error);
	}
}

/** The frames without an `id`: no response frame. */
async function notification(bridge: Bridge, frame: Exclude<TerminalClientFrame, Request>) {
	switch (frame.type) {
		case "ui.response": {
			const { response } = frame;
			bridge.holds.delete(response.id);
			bridge.pendingDialogs.resolve(response.id, response);
			break;
		}
		case "ui.hold":
			bridge.holds.get(frame.id)?.();
			break;
		case "focus":
			animationClock.setFocused(frame.focused);
			await bridge.ui.emit({ type: "focus", focused: frame.focused });
			break;
		case "keypress-activity":
			await bridge.ui.emit({ type: "keypress" });
			break;
		case "terminal.appearance":
			// A new `host.meta` when the theme the appearance and colours resolve to differs.
			bridge.theme.report(frame.appearance, frame.colors);
			bridge.refreshTheme();
			break;
		case "resync":
			await bridge.resync();
			break;
		case "terminal.size":
			bridge.setSize(frame.columns, frame.rows);
			await bridge.ui.extension.handle(frame);
			break;
		case "panel.key":
		case "panel.size":
		case "widget.click":
		case "input.key":
		case "editor.change":
		case "editor.complete":
			await bridge.ui.extension.handle(frame);
			break;
		case "hello":
			// Only the first frame is a greeting; a second one changes nothing.
			break;
	}
}
