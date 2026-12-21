import { readFileSync, statSync } from "node:fs";
import type { KeybindingsManager } from "@octocodeai/octocode-tui";
import { truncateToWidth, wrapTextWithAnsi } from "@octocodeai/octocode-tui";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import type { InventoryItem } from "../../core/extensibility/inventory-types.ts";
import type { Theme } from "../../theme/theme.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import { shortcutText } from "../shared/keys.ts";
import { mcpItemFootprint, mcpItemHealth } from "./mcp-items.ts";

/** Descriptions longer than this (chars) bloat the always-present skill listing in the system prompt. */
export const HEAVY_SKILL_DESCRIPTION_CHARS = 160;

export interface SkillItemFootprint {
	/** Character count of the skill's prompt-listed frontmatter description (0 if unreadable/missing). */
	descriptionChars: number;
	/** Approximate prompt-listing token cost (~4 chars/token) for the description. */
	approxTokens: number;
	/** True when the prompt-listed description exceeds `HEAVY_SKILL_DESCRIPTION_CHARS`. */
	heavy: boolean;
	/** True when this skill comes from the workspace/project (`project: true` or `scope === "project"`). */
	workspace: boolean;
	/** True when this is a workspace/project skill that is currently switched off (unloaded). */
	unloadedWorkspace: boolean;
}

const MAX_SKILL_DESC_CACHE = 256;
const skillDescCache = new Map<string, { mtimeMs: number; size: number; chars: number }>();

function readSkillDescriptionChars(filePath: string): number {
	try {
		const stat = statSync(filePath);
		if (!stat.isFile()) return 0;
		const cached = skillDescCache.get(filePath);
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.chars;
		const { frontmatter } = parseFrontmatter<{ description?: unknown }>(readFileSync(filePath, "utf8"));
		const chars = typeof frontmatter.description === "string" ? frontmatter.description.trim().length : 0;
		if (skillDescCache.size >= MAX_SKILL_DESC_CACHE) {
			const oldest = skillDescCache.keys().next().value;
			if (oldest !== undefined) skillDescCache.delete(oldest);
		}
		skillDescCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, chars });
		return chars;
	} catch {
		return 0;
	}
}

/**
 * Prompt-listing footprint and workspace availability facts for a skill `InventoryItem`.
 * Skill bodies load on demand when invoked, while frontmatter descriptions sit in the prompt listing.
 */
export function skillItemFootprint(
	item: Pick<InventoryItem, "kind" | "on" | "project" | "resource">,
): SkillItemFootprint {
	if (item.kind !== "skill") {
		return { descriptionChars: 0, approxTokens: 0, heavy: false, workspace: false, unloadedWorkspace: false };
	}
	const workspace = item.project === true || item.resource?.metadata.scope === "project";
	const unloadedWorkspace = workspace && !item.on;
	const descriptionChars = item.resource?.path ? readSkillDescriptionChars(item.resource.path) : 0;
	const approxTokens = descriptionChars > 0 ? Math.max(1, Math.ceil(descriptionChars / 4)) : 0;
	return {
		descriptionChars,
		approxTokens,
		heavy: descriptionChars > HEAVY_SKILL_DESCRIPTION_CHARS,
		workspace,
		unloadedWorkspace,
	};
}

/**
 * Diagnostic and tool-exposure preview lines for an MCP server item.
 * Surfaces sanitized error reasons, actionable recovery hints (`/mcp`), and prompt-footprint clarity
 * (`direct` always-in-prompt vs `deferred`/`onDemand` zero-prefix-cost).
 */
export function mcpPreviewLines(item: InventoryItem): string[] {
	if (item.kind !== "mcp") return [];
	const lines: string[] = [];
	const health = mcpItemHealth(item);
	if (health.failed) {
		if (health.error) lines.push(`Error: ${sanitizeTerminalText(health.error)} — run /mcp to inspect or restart`);
		else lines.push("Status: failed — run /mcp to inspect or restart");
	} else if (health.needsAuth) {
		lines.push(`Action: sign-in required — run /mcp login ${item.name ?? item.label}`);
	} else if (health.disconnected) {
		lines.push("Disconnected — reconnects on use or run /mcp");
	}
	const { toolCount, exposure } = mcpItemFootprint(item);
	const noun = toolCount === 1 ? "tool" : "tools";
	if (exposure === "direct") {
		lines.push(`Footprint: ${toolCount} direct ${noun} (always in prompt)`);
	} else if (exposure === "deferred") {
		lines.push(`Footprint: ${toolCount} deferred ${noun} (zero prefix cost; loaded on demand)`);
	} else if (exposure === "onDemand") {
		lines.push(`Footprint: ${toolCount} on-demand ${noun} (zero prefix cost)`);
	} else if (exposure === "hidden") {
		lines.push("Footprint: hidden (0 tools in prompt)");
	}
	return lines;
}

/**
 * Preview lines for a skill item: surfaces unloaded workspace skill hints and prompt-listing footprint
 * (frontmatter description chars/tokens vs on-demand body).
 */
export function skillPreviewLines(item: InventoryItem): string[] {
	if (item.kind !== "skill") return [];
	const lines: string[] = [];
	const footprint = skillItemFootprint(item);
	if (footprint.unloadedWorkspace) {
		lines.push("Workspace skill (off) — press Space to enable for this workspace");
	}
	if (footprint.descriptionChars > 0) {
		if (footprint.heavy) {
			lines.push(
				`Footprint: heavy description (${footprint.descriptionChars} chars, ~${footprint.approxTokens} tok in prompt listing; on-demand body)`,
			);
		} else {
			lines.push(
				`Footprint: ${footprint.descriptionChars} chars (~${footprint.approxTokens} tok) in prompt listing; on-demand body`,
			);
		}
	} else {
		lines.push("Footprint: on-demand body (loaded only when invoked)");
	}
	return lines;
}

/**
 * The page the list shows before an external source switches on: the scanned items it would bring, worst first.
 * Enter switches it on; Esc leaves everything as it was.
 */
export class SwitchOnPreview {
	readonly title: string;
	private readonly lines: readonly string[];
	private readonly theme: Theme;
	private readonly keys: KeybindingsManager;
	constructor(title: string, lines: readonly string[], theme: Theme, keys: KeybindingsManager) {
		this.title = title;
		this.lines = lines;
		this.theme = theme;
		this.keys = keys;
	}

	/** `confirm` switches on, `cancel` writes nothing; undefined: the key is not for this page. */
	handleInput(data: string): "confirm" | "cancel" | undefined {
		if (this.keys.matches(data, "tui.select.cancel")) return "cancel";
		return this.keys.matches(data, "tui.select.confirm") ? "confirm" : undefined;
	}

	render(width: number, height: number): string[] {
		const t = this.theme;
		const out: string[] = [` ${t.fg("accent", t.bold(this.title))}`];
		for (const line of this.lines)
			for (const wrapped of wrapTextWithAnsi(sanitizeTerminalText(line), width - 2)) out.push(` ${wrapped}`);
		const shown = out.slice(0, Math.max(1, height - 1));
		shown.push(
			t.fg("muted", ` Enter turn on · ${shortcutText("tui.select.cancel", this.keys)} cancel (nothing is written)`),
		);
		return shown.map((line) => truncateToWidth(line, width, "…"));
	}
}
