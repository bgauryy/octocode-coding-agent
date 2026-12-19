import type { FeatureContext } from "../../../core/features/index.ts";
import type { MessageEnvelope } from "../../shared/messages.ts";
import type { Mail } from "../mail.ts";
import type { DeliveryStatus, Message } from "../model.ts";
import type { TeamStore } from "../store.ts";
import type { Vouches } from "./vouches.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";

/** What a resume carries besides the text: the stored message, so the resumed run reads it framed (`messageText`) with its id. */
export interface ResumeRequest {
	message: Message;
}

/**
 * Resumes finished subagent `to` (set by the subagents domain): `from` asks for it (the parent or the user of this
 * session; for a relay, the parent process). Its receipt, or undefined when `to` does not linger.
 */
export type Resumer = (
	to: string,
	text: string,
	from: string,
	signal?: AbortSignal,
	request?: ResumeRequest,
) => Promise<string | undefined>;

export type MessageHook = (message: MessageEnvelope, ctx: FeatureContext, signal?: AbortSignal) => Promise<void>;

/** Who got a message and its id (`resumed`: a resumed subagent's receipt; `relayed`: the parent that relays it; `delivery`: how each recipient meets it), or an error text. */
export type SendResult =
	| {
			sent: string[];
			id: number;
			departed?: string[];
			/** A broadcast's children that were still starting (or writing their report): named, not reached. */
			starting?: string[];
			/** A `replyTo` that named no message: the text went out as a new message. */
			unlinkedReply?: number;
			resumed?: string;
			relayed?: string;
			delivery?: Record<string, DeliveryStatus>;
	  }
	| { error: string };

/** What sending reads of the team (`Team`, `session.ts`): the current values each time, so a change while a hook runs is seen. */
export interface SendHost {
	me(): Member | undefined;
	ctx(): FeatureContext | undefined;
	/** The open database, compared with the one the send started on. */
	db(): TeamStore | undefined;
	store(): TeamStore;
	parentId(): string | undefined;
	/** Subagents this session started that have finished: id → where their report went. */
	readonly finished: ReadonlyMap<string, string>;
	/** Whether subagent `id` of this session has yet to report. */
	reporting(id: string): boolean;
	/** The subagents of this session that have yet to report (a superset of `reporting`'s ids); for a broadcast's receipt. */
	starting?(): readonly string[];
	resumer(): Resumer | undefined;
	messageHook(): MessageHook | undefined;
	signed(id: number, recipient: string, text: string): string | undefined;
	signedByParent: Vouches["signedByParent"];
	readonly mail: Pick<Mail, "createdForUser">;
	runner?(id: string): { active: boolean; mail: boolean } | undefined;
}
