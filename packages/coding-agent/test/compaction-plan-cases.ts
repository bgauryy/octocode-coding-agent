/**
 * Case matrices of the context decisions (`context-room`, `compaction-trigger` with and without pacing, `compaction-cut`):
 * `compaction-plan-fixtures.test.ts` turns each into facts and pins the plan the Rust decision returns.
 * The cut cases are seeded random sessions: every entry kind, omitted and replaced messages, context edits that
 * replace or omit, compactions, and budgets from nothing to more than the session holds.
 */
import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { CompactionPacingFacts } from "@octocodeai/octocode-ai";
import type { ProjectedSessionEntry, SessionEntry } from "../src/core/session-manager.ts";
import { type PacingEvent, type PacingState, pacingFacts } from "../src/octocode/compaction/pacing-state.ts";

const REPLY_ROOM_TOKENS = 8192 + 4096;

export interface RoomCase {
	name: string;
	facts: { contextWindow: number; reserveTokens: number; maxInputTokens?: number };
}

export function contextRoomCases(): RoomCase[] {
	const cases: RoomCase[] = [];
	for (const contextWindow of [0, 1, 8_000, 128_000, 200_000, 1_000_000])
		for (const reserveTokens of [0, 16_384, 200_001])
			for (const maxInputTokens of [undefined, 0, 50_000, 2_000_000])
				cases.push({
					name: `window=${contextWindow} reserve=${reserveTokens} maxInput=${maxInputTokens}`,
					facts: { contextWindow, reserveTokens, ...(maxInputTokens === undefined ? {} : { maxInputTokens }) },
				});
	return cases;
}

export interface TriggerCase {
	name: string;
	facts: {
		enabled: boolean;
		contextWindow: number;
		reserveTokens: number;
		maxInputTokens?: number;
		triggerTokens?: number;
		maxOutputTokens?: number;
		replyRoomTokens: number;
		contextTokens: number;
	};
}

export function compactionTriggerCases(): TriggerCase[] {
	const cases: TriggerCase[] = [];
	for (const enabled of [true, false])
		for (const contextWindow of [0, -1, 32_000, 200_000, 1_000_000])
			for (const reserveTokens of [4_000, 16_384, 40_000])
				for (const maxInputTokens of [undefined, 100_000])
					for (const triggerTokens of [undefined, 50_000])
						for (const maxOutputTokens of [undefined, 0, 2_000, 64_000])
							for (const share of [0, 0.5, 0.85, 0.9, 0.95, 1.2]) {
								const contextTokens = Math.round(Math.max(contextWindow, 0) * share) + 1;
								cases.push({
									name: `enabled=${enabled} window=${contextWindow} reserve=${reserveTokens} maxInput=${maxInputTokens} trigger=${triggerTokens} maxOut=${maxOutputTokens} tokens=${contextTokens}`,
									facts: {
										enabled,
										contextWindow,
										reserveTokens,
										...(maxInputTokens === undefined ? {} : { maxInputTokens }),
										...(triggerTokens === undefined ? {} : { triggerTokens }),
										...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
										replyRoomTokens: REPLY_ROOM_TOKENS,
										contextTokens,
									},
								});
							}
	return cases;
}

export interface PacingCase {
	name: string;
	state: PacingState;
	event?: PacingEvent;
	measure: { contextWindow: number; reserveTokens: number; triggerTokens?: number; contextTokens?: number };
}

const PACING_EVENTS: (PacingEvent | undefined)[] = [
	undefined,
	{ kind: "compacted", manual: false, item: false },
	{ kind: "compacted", manual: true, item: false },
	{ kind: "compacted", manual: false, item: true },
	{ kind: "compacted", manual: true, item: true },
	{ kind: "recovery-measured", automatic: true },
	{ kind: "recovery-measured", automatic: false },
];

/** Measurements around the recovery band: 0.8 of a 180 000 threshold (200 000 window) is 144 000, of 50 000 is 40 000. */
const PACING_MEASURES: PacingCase["measure"][] = [
	{ contextWindow: 0, reserveTokens: 16_384, contextTokens: 1_000 },
	{ contextWindow: 200_000, reserveTokens: 16_384 },
	{ contextWindow: 200_000, reserveTokens: 16_384, contextTokens: 144_000 },
	{ contextWindow: 200_000, reserveTokens: 16_384, contextTokens: 144_001 },
	{ contextWindow: 200_000, reserveTokens: 16_384, triggerTokens: 50_000, contextTokens: 40_000 },
	{ contextWindow: 200_000, reserveTokens: 16_384, triggerTokens: 50_000, contextTokens: 40_001 },
];

/** Every pacing state the breaker can reach (turns since the last compaction, refill streak, poor recovery) x event x measurement. */
export function compactionPacingCases(): PacingCase[] {
	const states: PacingState[] = [{ streak: 0, poorRecovery: false }];
	for (const turnsSinceCompaction of [0, 1, 2, 3, 4, 6])
		for (const streak of [0, 1, 2, 3, 4])
			for (const poorRecovery of [false, true]) states.push({ turnsSinceCompaction, streak, poorRecovery });
	const cases: PacingCase[] = [];
	for (const state of states)
		for (const event of PACING_EVENTS)
			for (const measure of PACING_MEASURES)
				cases.push({
					name: `pacing since=${state.turnsSinceCompaction} streak=${state.streak} poor=${state.poorRecovery} event=${event ? JSON.stringify(event) : "none"} window=${measure.contextWindow} trigger=${measure.triggerTokens} tokens=${measure.contextTokens}`,
					state,
					...(event === undefined ? {} : { event }),
					measure,
				});
	return cases;
}

/** The trigger facts a pacing case sends (`compactionTrigger` with the pacing facts of `pacing-state.ts`). */
export function pacingTriggerFacts(c: PacingCase): TriggerCase["facts"] & { pacing: CompactionPacingFacts } {
	const { contextWindow, reserveTokens, triggerTokens, contextTokens } = c.measure;
	return {
		enabled: true,
		contextWindow,
		reserveTokens,
		...(triggerTokens === undefined ? {} : { triggerTokens }),
		replyRoomTokens: REPLY_ROOM_TOKENS,
		contextTokens: contextTokens ?? 0,
		pacing: pacingFacts(c.state, contextTokens !== undefined, c.event),
	};
}

export interface CutCase {
	name: string;
	entries: ProjectedSessionEntry[];
	start: number;
	end: number;
	keep: number;
	recentTokens: number[];
}

/** A small deterministic PRNG (mulberry32), so the matrix is the same on every run. */
function prng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const ROLES = ["user", "assistant", "assistant", "toolResult", "toolResult", "system", "bashExecution"] as const;

function message(role: (typeof ROLES)[number], at: number): AgentMessage {
	switch (role) {
		case "user":
			return { role, content: "ask", timestamp: at };
		case "assistant":
			return { role, content: [{ type: "text", text: "answer" }], timestamp: at } as unknown as AgentMessage;
		case "toolResult":
			return {
				role,
				toolCallId: `call-${at}`,
				toolName: "read",
				content: [{ type: "text", text: "result" }],
				isError: false,
				timestamp: at,
			};
		case "system":
			return { role, content: "update", timestamp: at };
		case "bashExecution":
			return { role, command: "ls", output: "", exitCode: 0, timestamp: at } as unknown as AgentMessage;
	}
}

function session(random: () => number, length: number): { entries: ProjectedSessionEntry[]; recent: number[] } {
	const entries: ProjectedSessionEntry[] = [];
	const recent: number[] = [];
	const base = { parentId: null, timestamp: "2026-01-01T00:00:00.000Z" };
	for (let i = 0; i < length; i++) {
		const id = `e${i}`;
		const pick = random();
		let entry: ProjectedSessionEntry;
		if (pick < 0.06) {
			const source = { ...base, id, type: "compaction", summary: "s", firstKeptEntryId: "e0", tokensBefore: 10 };
			entry = {
				sourceEntry: source as unknown as SessionEntry,
				messages: [{ role: "compactionSummary", summary: "s", tokensBefore: 10, timestamp: i }],
			};
		} else if (pick < 0.14 && i > 0) {
			const targetId = `e${Math.floor(random() * i)}`;
			const replacement = random() < 0.5 ? null : { content: "edited" };
			const source = { ...base, id, type: "context_edit", targetId, replacement };
			entry = { sourceEntry: source as unknown as SessionEntry, messages: [] };
		} else if (pick < 0.19) {
			const source = { ...base, id, type: "model_change", provider: "p", modelId: "m" };
			entry = { sourceEntry: source as unknown as SessionEntry, messages: [] };
		} else if (pick < 0.25) {
			const source = { ...base, id, type: "custom_message", customType: "note", content: "n", display: false };
			const shown = random() < 0.8;
			entry = {
				sourceEntry: source as unknown as SessionEntry,
				messages: shown ? [{ role: "custom", customType: "note", content: "n", timestamp: i } as AgentMessage] : [],
			};
		} else {
			const role = ROLES[Math.floor(random() * ROLES.length)] ?? "user";
			const own = message(role, i);
			const source = { ...base, id, type: "message", message: own };
			const shown = random();
			entry = { sourceEntry: source as unknown as SessionEntry, messages: shown < 0.18 ? [] : [own] };
		}
		entries.push(entry);
		const size = random();
		recent.push(entry.messages.length === 0 ? 0 : size < 0.1 ? 0 : Math.floor(size * (size < 0.95 ? 400 : 5_000)));
	}
	return { entries, recent };
}

export function compactionCutCases(): CutCase[] {
	const cases: CutCase[] = [];
	for (let seed = 1; seed <= 400; seed++) {
		const random = prng(seed);
		const length = 1 + Math.floor(random() * 40);
		const { entries, recent } = session(random, length);
		const start = random() < 0.6 ? 0 : Math.floor(random() * length);
		const end = random() < 0.7 ? length : start + 1 + Math.floor(random() * (length - start));
		for (const keep of [0, 1, 300, 1_500, 100_000])
			cases.push({ name: `seed=${seed} keep=${keep}`, entries, start, end, keep, recentTokens: recent });
	}
	return cases;
}
