import fs from "node:fs";
import { clip, firstLine } from "@octocodeai/octocode-common/clip";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import type { FeatureContext } from "../../../core/features/index.ts";
import { routeThinking } from "../../render/route-thinking.ts";
import { formatAgo, formatTokens } from "../../shared/format.ts";
import { findTranscriptFile, inspectSessionTail, type SessionInspection } from "../session-tail.ts";
import { runnerMember } from "../runner-kind.ts";
import type { Team } from "../session.ts";
import type { MemberDetails } from "../store/details.ts";
import { activityText } from "./activity.ts";
import { safe } from "./compact.ts";

export interface PanelTelemetry {
	/** Backlog item + transcript folder keyed by member id. */
	details?: ReadonlyMap<string, MemberDetails>;
	/** Latest `Thinking:` snippet observed while working, keyed by member id. */
	thoughts?: ReadonlyMap<string, string>;
	/** Tail inspection of session transcripts (populated for expanded/inspected agents). */
	inspections?: ReadonlyMap<string, SessionInspection>;
	/** Known model context windows keyed by member id, for `ctx %`. */
	contextWindows?: ReadonlyMap<string, number>;
}

const EFFORT_SHORT: Record<string, string> = {
	off: "off",
	minimal: "min",
	low: "low",
	medium: "med",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const VENDOR_ALIASES: Record<string, string> = {
	google: "gemini",
	"gemini-custom": "gemini",
	"gemini-cli": "gemini",
	"google-gemini-cli": "gemini",
	"google-antigravity": "gemini",
	"google-vertex": "vertex",
	"anthropic-custom": "anthropic",
	"openai-custom": "openai",
	"openai-codex": "codex",
	"amazon-bedrock": "bedrock",
	"github-copilot": "copilot",
};

export const RAW_THINKING = /^Thinking(?::\s*(.*))?$/i;

function shortEffort(level: string | undefined): string | undefined {
	if (!level) return undefined;
	return EFFORT_SHORT[level] ?? level;
}

function normalizeVendor(provider: string): string {
	const mapped = VENDOR_ALIASES[provider];
	if (mapped) return mapped;
	return provider.endsWith("-custom") ? provider.slice(0, -"-custom".length) : provider;
}

function inferVendor(modelId: string): string | undefined {
	if (/^(?:claude-|opus\b|sonnet\b|haiku\b)/i.test(modelId)) return "anthropic";
	if (/^gemini-/i.test(modelId)) return "gemini";
	if (/^(?:gpt-|o[134](?:$|-))/i.test(modelId)) return "openai";
	if (/^codex(?:-|$)/i.test(modelId)) return "codex";
	return undefined;
}

function compactModelId(vendor: string | undefined, modelId: string): string {
	let clean = modelId.replace(/-202\d{5}$/, "");
	if (vendor === "anthropic" && clean.startsWith("claude-")) {
		clean = clean.slice("claude-".length);
	} else if (vendor === "gemini") {
		if (clean.startsWith("gemini-4-")) clean = clean.slice("gemini-4-".length);
		else if (clean.startsWith("gemini-")) clean = clean.slice("gemini-".length);
	}
	return clean || modelId;
}

function runnerKind(role: string): string | undefined {
	const match = /^runner\s+(\S+)$/.exec(role.trim());
	return match?.[1];
}

/**
 * Compact vendor/runner + model + effort badge: e.g. `gemini/carbon:med`, `anthropic/sonnet-5-5:med`, `codex-cli`,
 * `claude-code/sonnet`.
 */
export function formatModelBadge(
	member: Pick<Member, "model" | "role"> & Partial<Pick<Member, "mailbox">>,
): string | undefined {
	const raw = member.model?.trim();
	const level = raw ? routeThinking(raw) : undefined;
	const base = raw && level ? raw.slice(0, raw.length - level.length - 1) : raw;
	const effort = level ? `:${shortEffort(level)}` : "";
	const runner = runnerKind(member.role) ?? (runnerMember(member as Member) && base ? base.split("/")[0] : undefined);
	if (runner) {
		const runnerLabel = runner === "codex" ? "codex-cli" : runner;
		if (!base || base === runner) return `${runnerLabel}${effort}`;
		const sub = base.startsWith(`${runner}/`) ? base.slice(runner.length + 1) : base;
		return `${runnerLabel}/${sub}${effort}`;
	}
	if (!base) return undefined;
	const slash = base.indexOf("/");
	const provider = slash >= 0 ? base.slice(0, slash) : undefined;
	const modelPart = slash >= 0 ? base.slice(slash + 1) : base;
	const vendor = provider ? normalizeVendor(provider) : inferVendor(modelPart);
	const shortModel = compactModelId(vendor, modelPart);
	return vendor ? `${vendor}/${shortModel}${effort}` : `${shortModel}${effort}`;
}

/** Role + compact vendor/model:effort badge for subagent row headers. */
export function formatRoleBadge(member: Pick<Member, "role" | "model"> & Partial<Pick<Member, "mailbox">>): string {
	const modelBadge = formatModelBadge(member);
	if (runnerKind(member.role)) return modelBadge ? `runner · ${modelBadge}` : member.role;
	const role = member.role.trim();
	if (!modelBadge) return role;
	return role ? `${role} · ${modelBadge}` : modelBadge;
}

/** Task title prefixed with `B<seq>` when an item is linked and not already named in `goal`. */
export function formatTaskTitle(member: Pick<Member, "goal">, item?: MemberDetails["item"]): string | undefined {
	const goal = member.goal ? firstLine(member.goal).trim() : "";
	const ref = item ? `B${item.seq}` : undefined;
	if (goal) {
		if (ref && !new RegExp(`\\b${ref}\\b`).test(goal)) return `${ref} · ${goal}`;
		return goal;
	}
	if (item) {
		const itemTitle = firstLine(item.title).trim();
		return itemTitle ? `${ref} · ${itemTitle}` : ref;
	}
	return undefined;
}

/**
 * Formats a working subagent's live activity + latest `∴` thinking snippet. Places active tool/command activity FIRST so
 * narrow-width right-truncation never drops the action while still surfacing live reasoning alongside it.
 */
export function formatLiveDoing(
	member: Pick<Member, "activity" | "cwd" | "checkout" | "waitingOn" | "waiting">,
	latestThought?: string,
): string | undefined {
	const rawActivity = member.activity?.trim();
	const waiting = (member.waitingOn ?? member.waiting)?.replace(/\s+/g, " ").trim();
	if (!rawActivity) {
		if (waiting) return latestThought ? `waiting: ${waiting} · ∴ ${clip(latestThought, 64)}` : `waiting: ${waiting}`;
		return latestThought ? `∴ ${clip(latestThought, 80)}` : undefined;
	}
	const thoughtMatch = RAW_THINKING.exec(rawActivity);
	if (thoughtMatch) {
		const gist = thoughtMatch[1]?.replace(/\s+/g, " ").trim() || latestThought;
		return gist ? `∴ ${clip(gist, 90)}` : "∴ thinking";
	}
	const cleaned = activityText(rawActivity, [member.cwd, member.checkout]);
	if (!cleaned) return latestThought ? `∴ ${clip(latestThought, 80)}` : undefined;
	if (latestThought) return `${clip(cleaned, 64)} · ∴ ${clip(latestThought, 56)}`;
	return clip(cleaned, 96);
}

export function formatContextShare(contextTokens?: number, contextWindow?: number): string | undefined {
	if (!contextTokens || contextTokens <= 0) return undefined;
	if (contextWindow && contextWindow > 0) {
		const pct = Math.min(100, Math.max(1, Math.round((contextTokens / contextWindow) * 100)));
		return `ctx ${pct}% (${formatTokens(contextTokens)}/${formatTokens(contextWindow)})`;
	}
	return `ctx ${formatTokens(contextTokens)}`;
}

/** Messages involving `agentId` (`from === agentId` or `to` includes `agentId`), newest first. */
export function agentTraffic(traffic: readonly Traffic[], agentId: string, limit = 4): Traffic[] {
	const matched: Traffic[] = [];
	for (const msg of traffic) {
		if (msg.from === agentId || msg.to.includes(agentId)) {
			matched.push(msg);
			if (matched.length >= limit) break;
		}
	}
	return matched;
}

export function formatTrafficLine(msg: Traffic, now: number, perspectiveId?: string, maxSnippet = 68): string {
	const age = formatAgo(Math.max(0, now - msg.at));
	const snippet = clip(firstLine(msg.text).trim(), maxSnippet);
	const route =
		perspectiveId && msg.from === perspectiveId
			? `→ ${msg.to.join(", ")}`
			: perspectiveId && msg.to.includes(perspectiveId)
				? `← ${msg.from}`
				: `${msg.from} → ${msg.to.join(", ")}`;
	return safe(`✉ #${msg.id} ${route} (${msg.state}, ${age}): "${snippet}"`, 160);
}

/** Lazily caches `MemberDetails` and expanded-agent session tail inspections so ticks avoid redundant disk/DB work. */
export class PanelTelemetryCache {
	private readonly detailsCache = new Map<string, { sessionKey: string; value: MemberDetails | undefined }>();
	private readonly inspectionCache = new Map<string, { stamp: string; value: SessionInspection }>();

	snapshot(
		team: Team,
		ctx: FeatureContext | undefined,
		members: readonly Member[],
		expanded: ReadonlySet<string>,
		thoughts: ReadonlyMap<string, string>,
	): PanelTelemetry {
		const details = new Map<string, MemberDetails>();
		const missing: Member[] = [];
		for (const m of members) {
			if (!m.parentId) continue;
			const sessionKey = m.sessionId ?? "";
			const hit = this.detailsCache.get(m.id);
			if (hit && hit.sessionKey === sessionKey) {
				if (hit.value) details.set(m.id, hit.value);
			} else {
				missing.push(m);
			}
		}
		if (missing.length > 0 && team.audit?.details) {
			try {
				const fetched = team.audit.details(missing);
				for (const m of missing) {
					const val = fetched.get(m.id);
					this.detailsCache.set(m.id, { sessionKey: m.sessionId ?? "", value: val });
					if (val) details.set(m.id, val);
				}
			} catch {
				// Ignore transient DB lock during paint.
			}
		}

		const inspections = new Map<string, SessionInspection>();
		const contextWindows = new Map<string, number>();
		const allModels = ctx?.modelRegistry?.getAll?.();

		for (const m of members) {
			if (!expanded.has(m.id)) continue;
			if (m.model && allModels) {
				const raw = m.model.trim();
				const level = routeThinking(raw);
				const base = level ? raw.slice(0, raw.length - level.length - 1) : raw;
				const slash = base.indexOf("/");
				const resolved =
					slash >= 0
						? allModels.find((item) => item.provider === base.slice(0, slash) && item.id === base.slice(slash + 1))
						: allModels.find((item) => item.id === base);
				if (resolved?.contextWindow) contextWindows.set(m.id, resolved.contextWindow);
			}
			const det = details.get(m.id);
			const file = findTranscriptFile(det?.transcripts, m.sessionId);
			if (!file) continue;
			try {
				const stat = fs.statSync(file);
				const stamp = `${file}:${stat.size}:${stat.mtimeMs}`;
				const cached = this.inspectionCache.get(m.id);
				if (cached && cached.stamp === stamp) {
					inspections.set(m.id, cached.value);
				} else {
					const inspected = inspectSessionTail(file, { callLimit: 3, thoughtLimit: 2 });
					this.inspectionCache.set(m.id, { stamp, value: inspected });
					inspections.set(m.id, inspected);
				}
			} catch {
				// Transcript file removed or not yet flushed.
			}
		}

		return { details, thoughts, inspections, contextWindows };
	}

	clear(): void {
		this.detailsCache.clear();
		this.inspectionCache.clear();
	}
}
