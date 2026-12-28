/**
 * The queue the client shows and manages (`crates/octocode-tui/WIRE.md` §4.6): the session's steering and follow-up
 * queues, and the input the bridge holds itself: lines typed while compaction runs (sent when it ends) and lines carried
 * over a session switch (sent on Enter in an empty editor). Every change of any of them goes out as `host.queue`, whole, with the ids the queue list's operations take: it is the
 * only queue the client reads.
 * The queue list's operations reach a held line by its `held-N` id.
 * Compaction-queue lines are held in the host; session ids go to the session.
 */

import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { AgentSession, QueuedInput, ReleasedQueuedInput } from "../../core/agent-session.ts";
import type { PromptOptions } from "../../core/agent-session/types.ts";
import { getApplicationPort } from "../../core/application/index.ts";
import { withInputOrigin } from "../../core/input-origin.ts";

type QueueMode = "steer" | "followUp";
interface Held {
	id: string;
	text: string;
	mode: QueueMode;
	carried: boolean;
	/** Taken out of delivery while the person edits it in the queue list. */
	editing?: true;
}
const MODES = ["steer", "followUp"] as const;

/** What `releaseQueuedInput` answers the client: a released message is never handed back to it to send. */
type ClientRelease = { outcome: "queued" | "sent" | "removed" | "missing" };

interface QueueHost {
	readonly session: AgentSession;
	send(frame: TerminalHostFrame): void;
	notice(message: string, level: "info" | "warning" | "error"): void;
	run(work: () => Promise<void>): void;
}

/**
 * Prompts through the session as the person at the terminal and resolves once the input is accepted (started, queued
 * or handled); the run goes on after that, and a failure from then on becomes a notice.
 */
export function promptAccepted(
	host: QueueHost,
	text: string,
	options: Omit<PromptOptions, "preflightResult">,
	/** Called once the prompt's run has settled (or it failed), whether or not it was accepted before. */
	onSettled?: () => void,
	/** Hears how the line was taken, before the returned promise resolves. */
	onTaken?: PromptOptions["preflightResult"],
): Promise<void> {
	const port = getApplicationPort(host.session);
	return withInputOrigin(
		"terminal",
		() =>
			new Promise<void>((resolve, reject) => {
				let accepted = false;
				const accept = () => {
					if (accepted) return;
					accepted = true;
					resolve();
				};
				// Both outcomes are handled here; the run goes on after the line is accepted.
				void port
					.invoke("prompt", text, {
						...options,
						preflightResult: (disposition, commandFailure) => {
							onTaken?.(disposition, commandFailure);
							accept();
						},
					})
					.then(
						() => {
							accept();
							onSettled?.();
						},
						(error: unknown) => {
							onSettled?.();
							if (accepted) host.notice(errorMessage(error), "error");
							else reject(error instanceof Error ? error : new Error(String(error)));
						},
					);
			}),
	);
}

export class BridgeQueue {
	private held: Held[] = [];
	private nextId = 0;
	private unsubscribe: (() => void) | undefined;
	private readonly host: QueueHost;

	constructor(host: QueueHost) {
		this.host = host;
	}

	/**
	 * Follows the bound session: its queue changes and compaction go out as `host.queue`, and lines typed during its
	 * compaction go out when the compaction ends.
	 */
	follow(session: AgentSession): void {
		this.unsubscribe?.();
		this.unsubscribe = session.subscribe(
			(event) => {
				if (event.type === "queue_update" || event.type === "compaction_start") this.publish();
				else if (event.type === "compaction_end") {
					this.publish();
					this.host.run(() => this.deliver(false));
				}
			},
			{ deltas: false },
		);
	}

	dispose(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}

	publish(): void {
		const carried = new Set(this.held.filter((message) => message.carried).map((message) => message.id));
		this.host.send({
			type: "host.queue",
			items: this.items().map((item) => ({
				...item,
				carried: carried.has(item.id),
			})),
			compacting: this.host.session.isCompacting,
		});
	}

	private add(text: string, mode: QueueMode, carried: boolean): Held {
		return { id: `held-${++this.nextId}`, text, mode, carried };
	}

	/**
	 * Another session is about to be bound: what was held, and the outgoing session's own queues (`queued`, taken from it
	 * before it is invalidated), wait for the person there (`carried`), in order and by kind.
	 */
	carry(queued: { steering: readonly string[]; followUp: readonly string[] } = { steering: [], followUp: [] }): void {
		const of = (mode: QueueMode, texts: readonly string[]): Held[] => [
			...texts.map((text) => this.add(text, mode, true)),
			...this.held.filter((message) => message.mode === mode).map((message) => ({ ...message, carried: true })),
		];
		this.held = [...of("steer", queued.steering), ...of("followUp", queued.followUp)];
		this.publish();
	}

	/** A line typed during compaction: sent when it ends. */
	hold(text: string, mode: QueueMode): void {
		this.held.push(this.add(text, mode, false));
		this.publish();
	}

	hasCarried(): boolean {
		return this.held.some((message) => message.carried && !message.editing);
	}

	/** Sends the lines carried over a session switch (Enter in an empty editor). */
	sendCarried(): Promise<void> {
		return this.deliver(true);
	}

	// --- The queue list (`rpc` and `invoke` on held ids) ----------------------------------------------------------

	isHeld(id: string): boolean {
		return this.held.some((message) => message.id === id);
	}

	/** The whole queue (`host.queue`): the session's messages, each kind followed by the held lines of that kind. */
	items(): QueuedInput[] {
		const session = this.host.session.getQueuedInputs();
		return MODES.flatMap((mode) => [
			...session.filter((item) => item.mode === mode),
			...this.held
				.filter((message) => message.mode === mode)
				.map((message): QueuedInput => ({
					id: message.id,
					mode,
					text: message.text,
					imageCount: 0,
					source: "interactive",
					...(message.editing ? { held: true as const } : {}),
				})),
		]);
	}

	/** `clear_queue`: the session's queues, then the held lines by kind; all of them leave. */
	clear(): { steering: string[]; followUp: string[] } {
		const session = this.host.session.clearQueue();
		const held = this.held;
		this.held = [];
		this.publish();
		return {
			steering: [...session.steering, ...held.filter((message) => message.mode === "steer").map(({ text }) => text)],
			followUp: [...session.followUp, ...held.filter((message) => message.mode === "followUp").map(({ text }) => text)],
		};
	}

	remove(id: string): boolean {
		const before = this.held.length;
		this.held = this.held.filter((message) => message.id !== id);
		const removed = this.held.length !== before;
		if (removed) this.publish();
		return removed;
	}

	/** Swaps a held line with its neighbour of the same kind; false at either end. */
	move(id: string, direction: "up" | "down"): boolean {
		const from = this.held.findIndex((message) => message.id === id);
		if (from === -1) return false;
		const step = direction === "up" ? -1 : 1;
		let to = from + step;
		while (this.held[to] && this.held[to]?.mode !== this.held[from]?.mode) to += step;
		const [a, b] = [this.held[from], this.held[to]];
		if (!a || !b) return false;
		this.held[from] = b;
		this.held[to] = a;
		this.publish();
		return true;
	}

	/** `setQueuedInputMode`: a held line moves to the other kind, last among it; false when it is gone. */
	setMode(id: string, mode: QueueMode): boolean {
		const message = this.held.find((candidate) => candidate.id === id);
		if (!message) return false;
		this.held = [...this.held.filter((candidate) => candidate !== message), { ...message, mode }];
		this.publish();
		return true;
	}

	/**
	 * `setQueuedInputMode` on any listed message (`toggleQueueItemMode`): a held line moves itself, a session message
	 * goes through the session. Last among its new kind; false when it is no longer queued.
	 */
	setItemMode(id: string, mode: QueueMode): boolean {
		if (this.isHeld(id)) return this.setMode(id, mode);
		return getApplicationPort(this.host.session).invoke("setQueuedInputMode", id, mode);
	}

	/** New text for a held line; blank text removes it. */
	edit(id: string, text: string): "replaced" | "removed" | "missing" {
		const message = this.held.find((candidate) => candidate.id === id);
		if (!message) return "missing";
		if (!text.trim()) return this.remove(id) ? "removed" : "missing";
		message.text = text;
		this.publish();
		return "replaced";
	}

	/** `holdQueuedInput`: a held line kept out of delivery while it is edited; undefined when it is gone. */
	holdForEdit(id: string): QueuedInput | undefined {
		const message = this.held.find((candidate) => candidate.id === id && !candidate.editing);
		if (!message) return undefined;
		message.editing = true;
		this.publish();
		return this.items().find((item) => item.id === id);
	}

	/**
	 * `releaseQueuedInput` on a held line: back in its place with `text` (blank removes it). A compaction line whose
	 * compaction has ended is sent now, as it would have been (`releaseHeldQueueItem`).
	 */
	release(id: string, text?: string): ClientRelease {
		const message = this.held.find((candidate) => candidate.id === id);
		if (!message) return { outcome: "missing" };
		delete message.editing;
		if (text !== undefined && !text.trim()) return { outcome: this.remove(id) ? "removed" : "missing" };
		if (text !== undefined) message.text = text;
		if (message.carried || this.host.session.isCompacting) {
			this.publish();
			return { outcome: "queued" };
		}
		this.held = this.held.filter((candidate) => candidate !== message);
		this.publish();
		this.sendNow(message.text, message.mode, { attachImagePaths: true });
		return { outcome: "sent" };
	}

	/**
	 * A session message released with no run to wait for (`idle`): it is sent now with its kind, images and source, as
	 * a queue release sends it; during compaction a text-only one waits with the held lines.
	 */
	sendReleased(released: ReleasedQueuedInput): ClientRelease {
		if (released.outcome !== "idle") return { outcome: released.outcome };
		if (this.host.session.isCompacting && released.images.length === 0) {
			this.hold(released.text, released.mode);
			return { outcome: "queued" };
		}
		this.sendNow(released.text, released.mode, {
			...(released.images.length > 0 ? { images: released.images } : {}),
			source: released.source,
			expandPromptTemplates: false,
		});
		return { outcome: "sent" };
	}

	private sendNow(text: string, mode: QueueMode, options: Omit<PromptOptions, "preflightResult">): void {
		this.host.run(async () => {
			try {
				await promptAccepted(this.host, text, { ...options, streamingBehavior: mode });
			} catch (error) {
				this.host.notice(`Message was not sent: ${errorMessage(error)}`, "error");
			}
		});
	}

	/** Sends the held lines of one kind as terminal input, in order; a line that fails is kept with an error notice. */
	private async deliver(carried: boolean): Promise<void> {
		const messages = this.held.filter((message) => message.carried === carried && !message.editing);
		if (messages.length === 0) return;
		this.held = this.held.filter((message) => message.carried !== carried || message.editing);
		let sent = 0;
		try {
			for (const message of messages) {
				// Accepted is enough: the next line queues behind the run this one started.
				await promptAccepted(this.host, message.text, { streamingBehavior: message.mode, attachImagePaths: true });
				sent++;
			}
		} catch (error) {
			const pending = messages.slice(sent);
			this.held = [...pending, ...this.held];
			this.host.notice(
				`Could not send ${pending.length} queued message${pending.length === 1 ? "" : "s"}; kept: ${errorMessage(error)}`,
				"error",
			);
		} finally {
			this.publish();
		}
	}
}
