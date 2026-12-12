import fs from "node:fs";
import { contentText, type Message } from "@octocodeai/octocode-ai";
import { convertToLlm } from "../../core/messages.ts";
import type { ReadonlySessionManager, ReadonlySessionProjection, SessionEntry } from "../../core/session-manager.ts";
import { createSessionHeader, generateId, getSessionFilePath } from "../../core/session-manager/entries.ts";
import { inheritedPromptEntry } from "../../core/session-manager/inherited-prompt.ts";
import { writeNewSessionFile } from "../../core/session-manager/storage.ts";
import { emptyUsage } from "../shared/util.ts";
import type { ChildSession } from "./process/session.ts";

/**
 * The conversation a `context: "fork"` child starts from: what the parent's model sees on its active branch at this
 * moment, in provider shape. Other branches never enter, nor do records the model never sees (display-only messages,
 * `!!` shell output, state entries). The parent's system messages (prompt and tool declarations) stay in the copy;
 * `writeForkedSession` decides whether the child keeps them. Tool calls without a result yet (this very call and its
 * parallel siblings) are removed, so the copy is a valid history.
 */
function freezeVisibleBranch(
	session: Pick<ReadonlySessionManager, "readSessionProjection">,
	forkAt: string | undefined,
): Message[] {
	const projection = session.readSessionProjection();
	const messages = forkAt === undefined ? projection.messages : messagesUpTo(projection.entries, forkAt);
	const visible = convertToLlm(messages);
	const answered = new Set<string>();
	for (const message of visible) if (message.role === "toolResult") answered.add(message.toolCallId);
	const kept = new Set<string>();
	const frozen: Message[] = [];
	for (const message of visible) {
		if (message.role === "toolResult") {
			if (!kept.has(message.toolCallId)) continue;
			const { usage: _toolUsage, ...rest } = message;
			frozen.push(rest);
		} else if (message.role === "assistant") {
			const content = message.content.filter((block) => block.type !== "toolCall" || answered.has(block.id));
			if (content.length === 0) continue;
			for (const block of content) if (block.type === "toolCall") kept.add(block.id);
			// The child's own turns are what it spends: the copied turns start its accounting at zero.
			frozen.push({ ...message, content, usage: emptyUsage() });
		} else frozen.push(message);
	}
	return frozen;
}

type Projected = Pick<ReadonlySessionProjection["entries"][number], "sourceEntry" | "messages">;

const PREVIEW_CHARS = 60;

const isUserTurn = (entry: Projected) =>
	entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "user";

function previewOf(entry: Projected): string {
	const message = entry.sourceEntry.type === "message" ? entry.sourceEntry.message : undefined;
	const content = message?.role === "user" ? message.content : "";
	const text = (
		typeof content === "string" ? content : content.map((block) => (block.type === "text" ? block.text : "")).join(" ")
	)
		.replace(/\s+/g, " ")
		.trim();
	return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

/**
 * The branch's messages through the end of the turn `forkAt` names: a session entry id on the branch, or the 1-based
 * number of a user message (negative counts from the last). The turn ends before the next user message, so the cut
 * never falls inside a tool exchange. An anchor that matches nothing is refused with the numbered choices.
 */
function messagesUpTo(entries: readonly Projected[], forkAt: string): Projected["messages"] {
	const users = entries.flatMap((entry, index) => (isUserTurn(entry) ? [index] : []));
	const choices = () =>
		users.length === 0
			? "the branch has no user messages"
			: `valid: ${users.map((index, n) => `${n + 1} "${previewOf(entries[index])}" (${entries[index].sourceEntry.id})`).join("; ")}; negative numbers count from the last`;
	// An entry id wins: ids are random hex, so one can be all digits and read like a message number.
	const found = entries.findIndex((entry) => entry.sourceEntry.id === forkAt);
	let at: number | undefined = found < 0 ? undefined : found;
	if (at === undefined && /^-?\d+$/.test(forkAt.trim())) {
		const number = Number(forkAt);
		const slot = number < 0 ? users.length + number : number - 1;
		at = slot >= 0 && slot < users.length ? users[slot] : undefined;
	}
	if (at === undefined)
		throw new Error(`forkAt ${JSON.stringify(forkAt)} matches no point on this branch; ${choices()}.`);
	const next = users.find((index) => index > at);
	return entries.slice(0, next ?? entries.length).flatMap((entry) => entry.messages);
}

/**
 * The frozen conversation of a call that asked for `context: "fork"`, else undefined. Only a new Octocode child can
 * start from one: a resumed child keeps its own conversation and a runner holds its own in its CLI.
 */
export function forkedContext(
	params: { context?: string; forkAt?: string | number; resume?: string; runner?: string },
	session: Pick<ReadonlySessionManager, "readSessionProjection">,
): Message[] | undefined {
	if (params.context !== "fork") {
		if (params.forkAt !== undefined) throw new Error('forkAt needs context: "fork".');
		return undefined;
	}
	if (params.resume || params.runner)
		throw new Error("context: fork starts a new Octocode child; resume and runner do not take it.");
	return freezeVisibleBranch(session, params.forkAt === undefined ? undefined : String(params.forkAt));
}

/** The branch's entries in one chain, each message stamped with its own time. */
function chain(messages: readonly Message[], now: number): SessionEntry[] {
	const ids = new Set<string>();
	let parentId: string | null = null;
	return messages.map((message) => {
		const id = generateId(ids);
		ids.add(id);
		const at = Number.isFinite(message.timestamp) ? message.timestamp : now;
		const entry: SessionEntry = { type: "message", id, parentId, timestamp: new Date(at).toISOString(), message };
		parentId = id;
		return entry;
	});
}

type ModelId = { provider: string; id: string };

/**
 * The `writeForkedSession` options of a fork whose parent runs on `parent`: it keeps the parent's prompt when the run
 * is on the same model (`run.model`, else the parent's when no other model routes it), the only one holding that cache.
 */
export function forkPromptOptions(
	parent: ModelId | undefined,
	run: { model?: ModelId; route: { model?: string } },
): { inheritPrompt: boolean } {
	const child = run.model ?? (run.route.model ? undefined : parent);
	return { inheritPrompt: !!parent && !!child && parent.provider === child.provider && parent.id === child.id };
}

/**
 * Whether the copy's system messages can lead the child's context as they are: the copy opens with the parent's prompt
 * and every system message carries only sections and tool state, which the child's own prompt patches. A forced prompt
 * (plain text) cannot be patched away, so such a copy drops them.
 */
function inheritablePrompt(messages: readonly Message[]): boolean {
	return (
		messages[0]?.role === "system" &&
		messages.every((message) => message.role !== "system" || contentText(message.content).length === 0)
	);
}

/**
 * Saves `messages` as the child's own session before it starts: a new id and file in its session folder, which the
 * child opens by that id as it would a resumed conversation. Returns the file; an existing one is an error, never
 * overwritten.
 *
 * With `inheritPrompt` (a child on the parent's model), the parent's system messages stay verbatim, so the child's
 * requests open with the parent's cached tools, prompt and history; a marker closes the copy, and the child declares its
 * own prompt as an update after it and refuses the inherited tools its selection leaves out
 * (`core/session-manager/inherited-prompt.ts`). Otherwise the child gets only the conversation and its own prompt.
 */
export function writeForkedSession(
	session: ChildSession,
	cwd: string,
	parentSessionId: string,
	messages: readonly Message[],
	now = Date.now(),
	options: { inheritPrompt?: boolean } = {},
): string {
	fs.mkdirSync(session.dir, { recursive: true, mode: 0o700 });
	const timestamp = new Date(now).toISOString();
	const file = getSessionFilePath(session.dir, timestamp, session.id);
	const inherit = options.inheritPrompt === true && inheritablePrompt(messages);
	const entries = chain(inherit ? messages : messages.filter((message) => message.role !== "system"), now);
	if (inherit) {
		const ids = new Set(entries.map((entry) => entry.id));
		entries.push(inheritedPromptEntry(generateId(ids), entries.at(-1)?.id ?? null, new Date(now).toISOString()));
	}
	writeNewSessionFile(file, [
		{ ...createSessionHeader(session.id, timestamp, cwd, undefined), parentSessionId },
		...entries,
	]);
	return file;
}
