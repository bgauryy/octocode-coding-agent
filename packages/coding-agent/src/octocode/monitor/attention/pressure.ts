import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import {
	type Db,
	type PressureAction,
	type PressureEpisode,
	isBusy,
	pressureEpisodes,
	withoutWaiting,
} from "../../../../../db/src/api.ts";
import {
	PRESSURE_MODE_DEFAULT,
	type PressureMode,
	type PRESSURE_RULES,
} from "../../../core/settings-schema/monitor.ts";
import type { Settings } from "../../../core/settings-schema.ts";
import { clip } from "../../shared/text.ts";
import type { MonitorLedger } from "../ledger.ts";

export type { PressureMode };
export type PressureRuleId = (typeof PRESSURE_RULES)[number];

/**
 * Pressure rules: a reading compared with a range, one bounded reflex, and a guard against repeating it. A reading at or
 * above `enter` opens an episode; one at or below `exit` closes it (default `0.8 × enter`, so a reading that hovers at the
 * edge does not flap). An episode fires once, a new one inside `cooldownMs` of the last fire stays silent, and a key fires
 * once per session: the next time it is out of range in the same session is one escalation, then silence. A session tells
 * at most `PRESSURE_NOTICES_PER_SESSION` pressure notices. Episodes live in the workspace database, keyed (workspace, rule,
 * key), so sessions reading the same data fire once. Each rule has a mode (`monitor.pressures.<rule>`): `off` evaluates
 * nothing, `shadow` records and publishes an alert that wakes nothing and acts on nothing, `on` acts.
 */
export interface PressureRule {
	id: PressureRuleId;
	enter: number;
	exit: number;
	/** Minimum time between two fires of one key (shared by every session of the workspace). */
	cooldownMs: number;
	/** Whether a second out-of-range stretch of a key in one session is told once more. */
	escalates: boolean;
	/** The key is per session: two sessions out of range on the same key are two readings. */
	perSession: boolean;
	/** The short and long windows the rule's sensor measures over (milliseconds); none for an event-count rule. */
	windows?: { shortMs: number; longMs: number };
}

const PRESSURE_COOLDOWN_MS = 10 * 60_000;
export const PRESSURE_NOTICES_PER_SESSION = 3;

/** A rule from its entry threshold; `exit` defaults to `0.8 × enter`, the cooldown to ten minutes. */
export function pressureRule(
	rule: Pick<PressureRule, "id" | "enter" | "windows"> &
		Partial<Pick<PressureRule, "exit" | "cooldownMs" | "escalates" | "perSession">>,
): PressureRule {
	return {
		id: rule.id,
		enter: rule.enter,
		exit: rule.exit ?? Math.round(0.8 * rule.enter * 1e6) / 1e6,
		cooldownMs: rule.cooldownMs ?? PRESSURE_COOLDOWN_MS,
		escalates: rule.escalates ?? true,
		perSession: rule.perSession ?? false,
		...(rule.windows ? { windows: rule.windows } : {}),
	};
}

/** `monitor.pressures.<rule>`; anything but a known mode reads as the default (shadow). */
export function pressureModeOf(settings: Pick<Settings, "monitor"> | undefined, id: PressureRuleId): PressureMode {
	const mode: unknown = settings?.monitor?.pressures?.[id];
	return mode === "off" || mode === "shadow" || mode === "on" ? mode : PRESSURE_MODE_DEFAULT;
}

/** What a reading decided: tell (`fire`) or tell once more (`escalate`), in the rule's `mode`. */
export interface PressureOutcome {
	action: "fire" | "escalate";
	mode: "shadow" | "on";
}

export interface PressureSessionOptions {
	workspaceId: string;
	sessionId: string;
	/** The workspace database; read at each use. */
	db: () => Db;
	mode: (id: PressureRuleId) => PressureMode;
	ledger: Pick<MonitorLedger, "record">;
	now?: () => number;
}

/** Characters of a recorded sample. */
const SAMPLE_CHARS = 200;

interface KeyState {
	fired: boolean;
	escalated: boolean;
	open: boolean;
}

/** One session's view of the pressure rules: the notice cap, the per-key memory and the shared episodes. */
export class PressureSession {
	private readonly options: PressureSessionOptions;
	private readonly keys = new Map<string, KeyState>();
	private notices = 0;
	private busy = 0;
	private readonly now: () => number;

	constructor(options: PressureSessionOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
	}

	mode(id: PressureRuleId): PressureMode {
		return this.options.mode(id);
	}

	/** The workspace's episodes of `id`, newest first. */
	episodes(id: PressureRuleId): PressureEpisode[] {
		return pressureEpisodes.list(this.options.db(), this.options.workspaceId, id);
	}

	/** Readings refused because another connection held the write lock: the caller asks again with its next reading. */
	get busyReads(): number {
		return this.busy;
	}

	/** Pressure notices this session told, shadow ones included: shadow measures what `on` would do. */
	get told(): number {
		return this.notices;
	}

	/**
	 * Judges one reading of `key`. Nothing is read or written in `off`. Back inside the range, an open episode closes (no
	 * cap applies). Out of range, a key past its fire and escalation, or a session at the cap, is silent without touching
	 * the database. Returns what to tell, or undefined; the caller acts on it and then calls `publish`.
	 */
	evaluate(rule: PressureRule, key: string, value: number, sample = ""): PressureOutcome | undefined {
		const mode = this.mode(rule.id);
		if (mode === "off") return undefined;
		// Per mode: what a shadow reading recorded does not use up the key once the rule acts.
		const scoped = `${rule.id}\0${key}\0${mode}`;
		const state = this.keys.get(scoped) ?? { fired: false, escalated: false, open: false };
		const outside = value >= rule.enter;
		if (
			outside &&
			(this.notices >= PRESSURE_NOTICES_PER_SESSION || (state.fired && (state.escalated || !rule.escalates)))
		)
			return undefined;
		if (!outside && !state.open && value > rule.exit) return undefined;
		const db = this.options.db();
		let action: PressureAction;
		try {
			action = withoutWaiting(db, () =>
				pressureEpisodes.claim(db, {
					workspaceId: this.options.workspaceId,
					rule: rule.id,
					key: rule.perSession ? `${this.options.sessionId}:${key}` : key,
					value,
					enter: rule.enter,
					exit: rule.exit,
					now: this.now(),
					cooldownMs: rule.cooldownMs,
					// This session's own second stretch is the escalation; the episode's persistence only escalates a key not yet fired here.
					escalates: rule.escalates && !state.fired,
					acted: mode === "on",
					sample: redactSecrets(clip(sample, SAMPLE_CHARS)),
				}),
			);
		} catch (error) {
			// Another connection holds the write lock: it is deciding this reading, so this session stays silent.
			if (isBusy(error)) {
				this.busy++;
				return undefined;
			}
			throw error;
		}
		if (action === "close") {
			state.open = false;
			this.keys.set(scoped, state);
			return undefined;
		}
		if (action === "none") return undefined;
		state.open = true;
		this.notices++;
		// A key that already fired in this session tells once more, however the episode got there.
		const escalate = action === "escalate" || state.fired;
		if (escalate) state.escalated = true;
		else state.fired = true;
		this.keys.set(scoped, state);
		return { action: escalate ? "escalate" : "fire", mode };
	}

	/** Records the outcome in the monitor ledger (the `MonitorAlert` hook and `/monitor`): an alert that wakes nothing. */
	publish(rule: PressureRule, outcome: PressureOutcome, key: string, value: number, sample = ""): void {
		this.options.ledger.record(
			{
				rule: rule.id,
				value,
				threshold: rule.enter,
				subject: key,
				at: this.now(),
				alertKind: "pressure",
				wakes: false,
				mode: outcome.mode,
				sample: redactSecrets(clip(sample, SAMPLE_CHARS)),
			},
			true,
		);
	}
}
