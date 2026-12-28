import { renderPrompt } from "../../core/prompt-template.ts";
import type { FeatureContext } from "../../core/features/index.ts";
import { notify } from "../shared/commands.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { CheckIn, type CheckInConfig } from "../monitor/attention/check-in.ts";
import type { Attention } from "../monitor/ledger.ts";
import { type Handoff, Inbox } from "./inbox.ts";
import { type Mail, mailIds } from "./mail.ts";
import type { Message, RecipientKind } from "./model.ts";
import { EXTERNAL_SENDER } from "../shared/messages.ts";
import { outside } from "./routing.ts";
import type { TeamStore } from "./store.ts";
import { WakePace } from "./wake-pace.ts";

/** Consecutive failed ticks (about 30s) before the agent hears that the team database is unavailable. */
const FAILED_TICKS_NOTICE = 30;
/** An idle agent handed a waking message that the model has not been called with after this long was not started by Octocode (no model, or no sign-in). */
const WAKE_STUCK_MS = 10_000;

/** Whether stored message `id` went to more than one recipient when sent (a forward adds recipients later and is not counted). */
function broadcast(db: TeamStore, id: number): boolean {
	const stored = db.refs.read(id);
	return typeof stored === "object" && stored.deliveries.filter((each) => !each.forwardedBy).length > 1;
}

/** What delivery needs from the agent's membership (`Team`), read when used so it always sees the current session. */
interface DeliveryHost {
	/** This agent's id, undefined while it has not joined. */
	id(): string | undefined;
	parentId(): string | undefined;
	ctx(): FeatureContext | undefined;
	/** A subagent with no person to talk to (`Team.headless`). */
	headless(): boolean;
	/** Writes the heartbeat if one is due (a status change, or the interval passed); whether it did. */
	heartbeat(db: TeamStore): boolean;
	/** Settles the relay requests children left for this agent's process (`Relays.take`). */
	relays(db: TeamStore): void;
	/** Whether a subagent of this session has not filed its report yet: its report may still answer what it was asked (`Mail.reportDeadLetters`). */
	reporting(id: string): boolean;
	/** Whether agent `id` is a subagent of this session and has filed its report: the next step a dead-letter notice names (without it, a peer's). */
	recipientKind?(id: string): RecipientKind;
	/** The check-in's setting, read when a step ends. */
	checkIn(): CheckInConfig;
	/** Records a check-in in the monitor ledger. */
	attention?(attention: Attention, delivered: boolean): void;
}

/** Most hand-overs one leave makes: owed non-waking mail goes first, then the waking mail behind it. */
const LEAVE_PASSES = 4;

/**
 * The receive side of the team, run on every tick: hands waiting mail to Octocode through the `Inbox`, records it once the
 * model is called with it, reports a wake Octocode never started, and counts failed ticks. It owns the inbox and the wake and
 * failure state; the membership, the heartbeat and the sending stay with `Team`.
 */
export class Delivery {
	private readonly inbox = new Inbox();
	private readonly checkIn: CheckIn;
	/** The database of the check-in being run (`sendCheckIn`), which the check-in reads the last exchange from. */
	private checkInDb: TeamStore | undefined;
	private failedTicks = 0;
	/** When an idle agent was handed a waking message that has not reached the model yet; undefined when none is outstanding. */
	private wakeHandedAt: number | undefined;
	/** The user was told about the current stuck wake. */
	private wakeReported = false;
	/**
	 * The database stamp taken before the last full pass. A tick that finds it unmoved has nothing new to read, so it runs
	 * no query; a pass that wrote (a heartbeat, an acknowledgement) moved it, so the next tick reads once more, which also
	 * catches another process's write that landed during that pass.
	 */
	private passStamp: string | undefined;
	/** A wake behind an unseen batch becomes eligible when this recipient goes idle, even without a write. */
	private wasIdle = false;
	/**
	 * Work the stamp cannot show: a batch was handed over, refused or rejected (the inbox offers the rest, or the same batch,
	 * on the next tick), or the database refused to record what the model saw. The next tick runs a full pass.
	 */
	private pending = false;

	private readonly host: DeliveryHost;
	private readonly mail: Mail;
	/** How often peers may start this agent's turns while it is idle (`wake-pace.ts`); `Team` shares it with the coordination graph's wakes. */
	private readonly pace: WakePace;
	constructor(host: DeliveryHost, mail: Mail, pace = new WakePace()) {
		this.host = host;
		this.mail = mail;
		this.pace = pace;
		this.checkIn = new CheckIn({
			lastExchange: (me, parent) => this.checkInDb?.refs.lastExchange(me, parent) ?? 0,
			notice: (text) => mail.notice(text),
			record: (attention, delivered) => host.attention?.(attention, delivered),
		});
	}

	/**
	 * Two-phase delivery: hand what is waiting to Octocode (the inbox records it once the model sees it), then the heartbeat.
	 * `stepEnded`: called at the end of a step that ran tools, with the next request about to be made. A tick that finds the
	 * database unchanged since the last pass, with nothing left over from it, runs no query (`quiet`).
	 */
	deliver(db: TeamStore | undefined, stepEnded = false): void {
		const me = this.host.id();
		if (!me || !db) return;
		this.checkIn.begin();
		try {
			const stamp = db.stamp();
			const idle = this.host.ctx()?.isIdle() === true;
			const checkWakes = idle && !this.wasIdle && this.inbox.awaitingContext;
			if (stepEnded || checkWakes || this.failedTicks > 0 || this.pending || stamp !== this.passStamp)
				this.pass(db, stamp);
			else this.quiet(db, stamp);
			this.wasIdle = idle;
			this.failedTicks = 0;
		} catch (error) {
			// A locked or closed database is retried on the next tick; say so once if it lasts long enough for leases to lapse.
			if (++this.failedTicks === FAILED_TICKS_NOTICE)
				this.mail.notice(renderPrompt("notices/mail/team-db-unavailable.md", { error: errorMessage(error) }));
		}
		if (stepEnded) this.sendCheckIn(db, me);
	}

	/** Every step of delivery against the database; `stamp` was read before it. `beaten`: this tick's heartbeat is written. */
	private pass(db: TeamStore, stamp: string, beaten = false): void {
		const moved = stamp !== this.passStamp;
		this.pending = false;
		// A pass that throws leaves no stamp: the next tick reads again.
		this.passStamp = undefined;
		db.quick(() => this.deliverNow(db, beaten, moved));
		this.passStamp = stamp;
	}

	/**
	 * A tick with nothing new in the database: no other process wrote, so there is no mail, relay or member change to read.
	 * Only what needs no read runs. A heartbeat that comes due still writes (`Activity.heartbeat` touches the database only
	 * then), and a full pass follows it: retiring dead members and dead letters ride the heartbeat.
	 */
	private quiet(db: TeamStore, stamp: string): void {
		if (this.host.heartbeat(db)) {
			this.pass(db, stamp, true);
			return;
		}
		if (!this.host.headless() && this.host.ctx()?.isIdle()) this.mail.settled();
		this.checkWake();
	}

	/** Fails open: a busy database or an unreadable setting costs this ping, and the next step tries again. */
	private sendCheckIn(db: TeamStore, me: string): void {
		this.checkInDb = db;
		try {
			db.quick(() => this.checkIn.due(me, this.host.parentId(), this.host.checkIn()));
		} catch {
			// Nothing depends on a ping.
		} finally {
			this.checkInDb = undefined;
		}
	}

	/** Octocode is about to call the model with `messages`: the team mail among them is now delivered. */
	seen(
		db: TeamStore | undefined,
		messages: ReadonlyArray<{ role?: string; customType?: string; details?: unknown }>,
	): void {
		// The model is called now, so a question from the coordinator that ended a wait is in front of it.
		this.mail.modelCalled();
		const me = this.inbox.awaitingContext ? this.host.id() : undefined;
		if (!me || !db) return;
		// Context includes the whole conversation. Stop at the newest batch
		// containing every outstanding id, ignoring duplicates and prior turns.
		const found = new Set<number>();
		for (let i = messages.length - 1; i >= 0 && found.size < this.inbox.awaitingCount; i--) {
			for (const id of mailIds(messages[i], me)) {
				if (this.inbox.isUnseen(id)) found.add(id);
			}
		}
		if (!found.size) return;
		const ids = [...found];
		// The model has these messages now, even if database acknowledgement must wait for the next tick.
		for (const id of ids) this.mail.forgetForUser(id, me);
		try {
			db.quick(() => this.inbox.seen(db, me, ids));
		} catch {
			// Busy database: the inbox keeps the ids and records them on the next tick.
			this.pending = true;
		}
	}

	/** The agent left: records what the model saw if it can, and forgets the rest (`id` is the id it left under). */
	reset(db: TeamStore | undefined, id: string | undefined): void {
		this.inbox.reset(db, id);
		this.checkIn.reset();
		this.wakeHandedAt = undefined;
		this.wakeReported = false;
		this.pace.reset();
		this.wasIdle = false;
		this.passStamp = undefined;
		this.pending = false;
	}

	/**
	 * Before a headless subagent leaves on settlement: if mail arrived during its final turn (when `turn_end` ran no
	 * tools and the ticker had not fired yet), hand it over now so the subagent continues instead of dead-lettering it.
	 * Urgent waking mail goes first; if none woke it, unread non-waking mail (`delivery: "next"`) still waiting in the
	 * store is drained and promoted to wake so it is not lost as a dead letter on departure.
	 */
	deliverBeforeLeave(db: TeamStore | undefined): boolean {
		const id = this.host.id();
		if (!id || !db) return false;
		let woke = false;
		const offer = this.handoff(db, id);
		db.quick(() => {
			this.host.relays(db);
			// Mail the inbox owes again (`retry`) is handed over first and may not wake: pass again for the waking mail behind it.
			for (let pass = 0; pass < LEAVE_PASSES && !woke; pass++) {
				const waiting = db.pendingUrgentList(id, 0, true).some((message) => !this.inbox.isUnseen(message.id));
				if (!waiting) break;
				this.inbox.deliver(
					db,
					id,
					(batch, onRejected) => {
						const handed = offer(batch, onRejected);
						if (handed === true && batch.some((message) => message.wake)) woke = true;
						return handed;
					},
					true,
				);
			}
			// Guard against the settling-child race where `delivery: "next"` (`wake: false`) mail landed during the final turn.
			for (let pass = 0; pass < LEAVE_PASSES && !woke; pass++) {
				const waiting = db.pending(id, 0).some((message) => !this.inbox.isUnseen(message.id));
				if (!waiting) break;
				let progressed = false;
				this.inbox.deliver(
					db,
					id,
					(batch, onRejected) => {
						const wakingBatch = batch.map((message) => (message.wake ? message : { ...message, wake: true }));
						const handed = offer(wakingBatch, onRejected);
						if (handed === true && wakingBatch.length > 0) {
							progressed = true;
							woke = true;
						}
						return handed;
					},
					true,
				);
				if (!progressed) break;
			}
		});
		return woke;
	}

	/** `moved`: the database changed since the last pass, so a recipient may have left with this agent's mail unread. */
	private deliverNow(db: TeamStore, beaten: boolean, moved: boolean): void {
		const id = this.host.id();
		if (!id) return;
		const ctx = this.host.ctx();
		const headlessIdle = this.host.headless() && ctx?.isIdle();
		// A settlement send can fail while Octocode changes state. An interactive session stays alive to retry held mail.
		if (!this.host.headless() && ctx?.isIdle()) this.mail.settled();
		// Relays are settled by this process, not its model (resume, deliver or refuse): a held idle subagent still settles its own
		// children's, or they would wait until it leaves and become dead letters.
		this.host.relays(db);
		// An idle subagent without a UI has had its last turn: its mail waits, and becomes dead letters when it leaves.
		if (!headlessIdle) {
			this.inbox.deliver(db, id, this.handoff(db, id), ctx?.isIdle() ?? false);
		}
		this.checkWake();
		const beat = beaten || this.host.heartbeat(db);
		// Members whose process is gone are retired at every heartbeat, not only at the minute's prune, so the senders of
		// their unread mail hear within a heartbeat (this agent in this same tick).
		if (beat) db.sweep(Date.now(), true);
		// Whoever retires a recipient (it left, or a sweep found it gone) writes its dead letters: the sender hears at its
		// first pass after that write.
		if (beat || moved) {
			this.mail.reportDeadLetters(
				db,
				id,
				(recipient) => this.host.reporting(recipient),
				this.host.recipientKind?.bind(this.host),
			);
		}
		this.mail.pruneForUser(db);
	}

	/**
	 * Hands a batch to Octocode; notes when it should wake an idle agent, to tell whether Octocode started that turn (`checkWake`).
	 * An idle agent whose batch is woken only by peers' messages waits while `WakePace` does not allow another peer-started turn:
	 * refusing keeps the mail in the inbox, which offers it again on the next tick together with whatever arrived meanwhile.
	 */
	private handOver(batch: Message[], onRejected: () => void, pacedWake: (message: Message) => boolean): Handoff {
		// Handed or refused, the inbox has more to do on the next tick (the rest of a backlog, or this batch again).
		this.pending = true;
		const ctx = this.host.ctx();
		const idle = ctx?.isIdle() === true;
		const waking = batch.filter((message) => message.wake);
		const paced = idle ? waking.filter(pacedWake) : [];
		const pacedSenders = [...new Set(paced.map((message) => message.from))];
		if (paced.length > 0 && paced.length === waking.length && !this.pace.allows(pacedSenders)) return "paced";
		// Octocode can refuse the handoff after accepting the call (no model, a turn it cannot start): that turn never ran.
		let counted: number | undefined;
		let refused = false;
		const rejected = () => {
			if (refused) return;
			refused = true;
			// The send promise can fail after the model already ran. Only refund a turn it never saw.
			if (counted !== undefined && waking.every((message) => this.inbox.isUnseen(message.id))) this.pace.undo(counted);
			onRejected();
			this.pending = true;
		};
		const handed = this.mail.deliver(batch, this.host.parentId(), ctx, rejected);
		if (handed && !refused && idle && waking.length > 0) {
			this.wakeHandedAt ??= Date.now();
			if (paced.length > 0) counted = this.pace.record(pacedSenders);
		}
		return handed;
	}

	/** One synchronous pass can offer a batch and several urgent messages. Share its roster only for that pass. */
	private handoff(db: TeamStore, me: string) {
		let children: Set<string> | undefined;
		const pacedWake = (message: Message): boolean => {
			if (message.interrupt) return false;
			if (outside(message.from)) return message.from === EXTERNAL_SENDER && broadcast(db, message.id);
			if (message.from === this.host.parentId()) return false;
			// A direct child's blocking question bypasses pacing, including a live child with a stale heartbeat.
			if (message.replyRequired) {
				if (!children) {
					const now = Date.now();
					children = new Set(
						[...db.list(now), ...db.list(now, true)]
							.filter((member) => member.parentId === me)
							.map((member) => member.id),
					);
				}
				if (children.has(message.from)) return false;
			}
			return message.replyTo === undefined || !db.refs.answersQuestion(message.id, message.replyTo, message.from, me);
		};
		return (batch: Message[], onRejected: () => void) => this.handOver(batch, onRejected, pacedWake);
	}

	/**
	 * Octocode swallows a refused turn start (no model selected, no sign-in): the message then stays handed but unseen until the
	 * agent leaves, when it becomes a dead letter. An idle agent that still has not reached the model with a waking message
	 * after `WAKE_STUCK_MS` is reported to its user once, so the cause (`/model`, `/providers`) is not a silent wait.
	 */
	private checkWake(): void {
		if (this.wakeHandedAt === undefined) return;
		const ctx = this.host.ctx();
		if (!this.inbox.awaitingContext || !ctx || !ctx.isIdle()) {
			// The model saw it, or a turn is running: nothing is stuck.
			this.wakeHandedAt = undefined;
			this.wakeReported = false;
			return;
		}
		if (this.wakeReported || Date.now() - this.wakeHandedAt < WAKE_STUCK_MS) return;
		this.wakeReported = true;
		if (ctx.hasUI)
			notify(
				ctx.ui,
				"A team message should have started a turn, but Octocode did not run one (select a model with /model and sign in with /providers). The message stays queued; its sender is told it went unread if this session ends first.",
				"warning",
			);
	}
}
