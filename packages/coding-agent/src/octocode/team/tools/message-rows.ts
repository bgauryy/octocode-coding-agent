import { GLYPH, SEPARATOR } from "@octocodeai/octocode-common/terminal-colors";
import type { ToolDisplay } from "@octocodeai/octocode-contracts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import { terminalEntityOfRole } from "../../shared/entity.ts";
import { formatClock } from "../../shared/format.ts";
import { USER_SENDER } from "../../shared/messages.ts";
import { clip, plural } from "../../shared/text.ts";
import { type Endpoint, mailKinds } from "@octocodeai/octocode-contracts/team";
import { endpointMarks, endpointName } from "../endpoint.ts";
import type { MailDetails } from "../model.ts";
import { fullMessageText } from "../spill.ts";

/**
 * Agent mail as the transcript draws it, outgoing and incoming alike: `sender → recipient`, the message number and its
 * kind (request, FYI, reply to #N, interrupt), then the whole body. A delivered message names its real recipient (the agent whose
 * transcript this is) with role and, when `endpoints` resolves them, worktree and tmux marks; an entry without a recipient
 * (a team notice, an old entry) names the sender only.
 */

/** Resolves an agent id to its endpoint at render time (live row, else the row it left); absent: ids and recorded roles only. */
export type EndpointResolver = (id: string) => Endpoint;

/** Arguments are model output and details another process's data: only strings and numbers are shown. */
const text = (value: unknown): string =>
	typeof value === "string" ? value : typeof value === "number" ? String(value) : "";

/** `to` as the header names it: one recipient, or the list of them. */
const recipientsText = (to: unknown): string => (Array.isArray(to) ? to.map(text).join(", ") : text(to));

/** The Send header's summary: `you → parent · request`, `you → sender of #17 · reply`, `you → eel · forward #17`. */
export function sendSummary(args: Record<string, unknown>): string {
	const named = args.to === undefined ? undefined : recipientsText(args.to);
	const to = named ?? (args.replyTo === undefined ? "" : `sender of #${text(args.replyTo)}`);
	if (!to && args.forward === undefined && args.message === undefined) return "";
	const kind =
		args.forward === undefined
			? mailKinds({ ...args, interrupt: args.interrupt === true || args.delivery === "interrupt" }, named !== undefined)
			: [`forward #${text(args.forward)}`];
	// A new message to a named agent wakes it by default, so only a choice that differs is shown: `no wake`, or a waking reply.
	if (args.wake === false || args.delivery === "next") kind.push("no wake");
	else if ((args.wake === true || args.delivery === "wake") && args.replyTo !== undefined) kind.push("wake");
	return [`you ${GLYPH.arrow} ${to || "?"}`, ...kind].join(SEPARATOR);
}

/** The result line: `#42 queued for kraken`; a recipient the header names already is not repeated. */
export function sendOutcome(args: Record<string, unknown>, details: Record<string, unknown>): string {
	const sent = Array.isArray(details.to) ? details.to.map(text) : [];
	const named = args.to === undefined ? undefined : recipientsText(args.to);
	const verb = details.forwarded === true ? "forwarded" : "queued";
	const [only] = sent;
	const recipients =
		sent.length > 1 ? ` for ${plural(sent.length, "agent")}` : only && only !== named ? ` for ${clip(only, 64)}` : "";
	const relayed = typeof details.relayed === "string" ? ` via ${clip(details.relayed, 64)}` : "";
	const departed =
		Array.isArray(details.departed) && details.departed.length
			? `${SEPARATOR}not sent to ${details.departed.map(text).join(", ")}`
			: "";
	return `#${text(details.id)} ${verb}${recipients}${relayed}${departed}`;
}

/** One delivered message: `✉ 🐙 ink(main) [worktree fix] → you(main)` with `#51 · request · 16:05:00`, then its whole body. */
function mailEntry(entry: Record<string, unknown>, resolve: EndpointResolver | undefined): ToolDisplay {
	const from = clip(text(entry.from) || "agent", 64);
	const recorded = asRecord(entry.sender).role;
	const isUser = from === USER_SENDER;
	const known: Endpoint = (!isUser && resolve?.(from)) || { id: from };
	// The resolver knows live and departed agents; a sender it cannot place keeps the role its message recorded.
	const sender: Endpoint = {
		...known,
		...(known.role === undefined && typeof recorded === "string" && !isUser ? { role: recorded } : {}),
	};
	const mark = sender.role !== undefined && !isUser ? `${terminalEntityOfRole(sender.role)} ` : "";
	const toId = text(entry.to) ? clip(text(entry.to), 64) : undefined;
	const recipient: Endpoint | undefined = toId ? (resolve?.(toId) ?? { id: toId }) : undefined;
	/** `ink(main) [worktree fix, tmux %2]`: the name, then where the agent works when that is known. */
	const shown = (end: Endpoint): string => {
		const marks = endpointMarks(end);
		return marks.length ? `${endpointName(end)} [${marks.join(", ")}]` : endpointName(end);
	};
	const by = typeof entry.forwardedBy === "string" ? clip(entry.forwardedBy, 64) : undefined;
	const meta = [
		typeof entry.id === "number" ? `#${entry.id}` : "",
		...mailKinds(entry),
		by ? `forwarded by ${by}` : "",
		formatClock(typeof entry.at === "number" ? entry.at : Date.now()),
	].filter(Boolean);
	const note = by && entry.note !== undefined ? `${by}: ${text(entry.note)}\n` : "";
	// The user reads every message whole (a spilled one from its saved file); the model's copy is separate.
	const body = `${note}${fullMessageText(text(entry.text))}`.trim();
	return {
		title: `${GLYPH.message} ${mark}${shown(sender)}${recipient ? ` ${GLYPH.arrow} ${shown(recipient)}` : ""}`,
		meta,
		blocks: body ? [{ type: "text", text: body }] : [],
	};
}

/** Delivered team mail: one card per message of the batch. */
export function mailDisplays(
	message: { content?: unknown; details?: unknown },
	endpoints?: EndpointResolver,
): ToolDisplay[] {
	const mail = (message.details as Partial<MailDetails> | undefined)?.messages;
	// Details are another process's data: anything but a batch shows the text the model got.
	const entries: unknown[] = Array.isArray(mail) ? mail : [{ from: "agent", text: text(message.content) }];
	return entries.map((entry) => mailEntry(asRecord(entry), endpoints));
}
