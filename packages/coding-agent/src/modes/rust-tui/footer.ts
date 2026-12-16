/**
 * The bridge's footer feed (`crates/octocode-tui/WIRE.md` §4.4): its own `FooterDataProvider` (branch, the statuses
 * features set, provider count) and the state `registerFooter` pushes through `SessionUI.setFooterState`, sent as one
 * `host.footer` frame on every change of either.
 */

import {
	TerminalFooterStateSchema,
	type TerminalFooterState,
	type TerminalHostFrame,
	U32_MAX,
	U64_MAX,
} from "@octocodeai/octocode-contracts";
import type { AgentSession } from "../../core/agent-session.ts";
import { FooterDataProvider, type StatusTone } from "../../core/footer-data-provider.ts";
import { compileLazily } from "../../utils/compile-lazily.ts";
import { footerDerived } from "../../octocode/ui/footer/derived.ts";

const footerValidator = compileLazily(TerminalFooterStateSchema);

type HostFooterFrame = Extract<TerminalHostFrame, { type: "host.footer" }>;

/** What the footer shows before the footer feature has published anything: no usage yet. */
const emptyState = (): TerminalFooterState => ({
	usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false },
});

/**
 * What the footer feature keeps in its store for the footer but the wire does not carry: the folder, home and
 * session name are `host.meta`'s, and the activity light and the busy flag are derived by the client.
 */
const HOST_OWNED = ["cwd", "home", "sessionName", "running", "activity", "activitySince"] as const;

/** The client reads these as Rust unsigned integers (`host.rs`): whole, non-negative and no larger than the type. */
const COUNT_LIMITS: Record<string, Record<string, number>> = {
	usage: { input: U64_MAX, cacheRead: U64_MAX, cacheWrite: U64_MAX, output: U64_MAX },
	context: { window: U64_MAX, compactAt: U64_MAX },
	planBilled: { replies: U64_MAX },
	outputs: { count: U32_MAX },
	sources: { web: U32_MAX, files: U32_MAX, mcp: U32_MAX },
	agents: { live: U32_MAX, done: U32_MAX, failed: U32_MAX, mergeReady: U32_MAX },
	changes: { added: U32_MAX, modified: U32_MAX, deleted: U32_MAX, plus: U64_MAX, minus: U64_MAX },
};

const whole = (value: number, max: number): number =>
	Number.isNaN(value) ? 0 : Math.min(max, Math.max(0, Math.trunc(value)));

/** Rounds and clamps every count of a footer state in place, so a fractional token total never fails the frame. */
function boundCounts(state: Record<string, unknown>): void {
	for (const [group, fields] of Object.entries(COUNT_LIMITS)) {
		const target = state[group];
		if (typeof target !== "object" || target === null) continue;
		const record = target as Record<string, unknown>;
		for (const [field, max] of Object.entries(fields))
			if (typeof record[field] === "number") record[field] = whole(record[field], max);
	}
	if (typeof state.compactions === "number") state.compactions = whole(state.compactions, U32_MAX);
}

/** The state with the values the client draws but does not compute (`footerDerived`): one composer, in TypeScript. */
function withDerived(state: TerminalFooterState): TerminalFooterState {
	const derived = footerDerived({ ...state, reported: new Set(state.reported) });
	return {
		...state,
		...(derived.contextAlarmAt === undefined ? {} : { contextAlarmAt: derived.contextAlarmAt }),
		...(derived.cachedPercent === undefined ? {} : { cachedPercent: derived.cachedPercent }),
		...(derived.sigma ? { sigma: derived.sigma } : {}),
		...(state.chip && derived.chip ? { chip: { ...state.chip, ...derived.chip } } : {}),
	};
}

export class BridgeFooter {
	readonly data: FooterDataProvider;
	private state: TerminalFooterState;
	private readonly stop: () => void;
	private readonly publish: (frame: HostFooterFrame) => void;
	private readonly onSessionName: (name: string | undefined) => void;
	/** Another session is bound and its feature has not published yet: its provider changes wait for that state. */
	private rebound = false;

	constructor(
		cwd: string,
		publish: (frame: HostFooterFrame) => void,
		onSessionName: (name: string | undefined) => void = () => {},
	) {
		this.data = new FooterDataProvider(cwd);
		this.state = emptyState();
		this.publish = publish;
		this.onSessionName = onSessionName;
		this.stop = this.data.subscribe(() => {
			if (!this.rebound) this.publish(this.frame());
		});
	}

	setStatus(key: string, text: string | undefined, tone?: StatusTone): void {
		this.data.setFeatureStatus(key, text, tone);
	}

	setState(state: object): void {
		// The feature hands over its store as JSON-ready data; a round trip drops `undefined` fields and copies it. A
		// non-finite number would become `null` there, so it is made finite first (Infinity to the largest count).
		const copy = JSON.parse(
			JSON.stringify(state, (_key, value: unknown) =>
				typeof value === "number" && !Number.isFinite(value) ? (value > 0 ? U64_MAX : 0) : value,
			),
		) as Record<string, unknown>;
		if (typeof copy.changes === "object" && copy.changes !== null)
			delete (copy.changes as Record<string, unknown>).only;
		boundCounts(copy);
		const name = typeof copy.sessionName === "string" ? copy.sessionName : undefined;
		for (const key of HOST_OWNED) delete copy[key];
		const validator = footerValidator();
		const [first] = validator.Check(copy) ? [] : validator.Errors(copy);
		if (first) throw new Error(`Invalid footer state at ${first.instancePath || "/"}: ${first.message}`);
		this.state = Object.freeze(withDerived(copy as TerminalFooterState)) as TerminalFooterState;
		this.rebound = false;
		this.onSessionName(name);
		this.publish(this.frame());
	}

	/** Another session is bound: its folder, its providers, and none of the old session's statuses or totals. */
	rebind(session: AgentSession, cwd: string): void {
		this.state = emptyState();
		// The client keeps showing the old footer until the new session's feature publishes its own: never an empty one.
		this.rebound = true;
		this.data.clearFeatureStatuses();
		this.data.setCwd(cwd);
		this.countProviders(session);
	}

	/** Unique providers with available models, as the footer counts them (`updateAvailableProviderCount`). */
	countProviders(session: AgentSession): void {
		const models =
			session.scopedModels.length > 0
				? session.scopedModels.map((scoped) => scoped.model)
				: session.modelRuntime.getAvailableSnapshot();
		this.data.setAvailableProviderCount(new Set(models.map((model) => model.provider)).size);
	}

	frame(): HostFooterFrame {
		const data = this.data.getState();
		const branch = data.branch === "detached" ? null : data.branch;
		return {
			type: "host.footer",
			branch,
			statuses: [...data.statuses].map(([key, entry]) => ({
				key,
				text: entry.text,
				...(entry.tone ? { tone: entry.tone } : {}),
			})),
			state: this.state,
		};
	}

	dispose(): void {
		this.stop();
		this.data.dispose();
	}
}
