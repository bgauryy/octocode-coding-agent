/**
 * Model family and version read from a model id, whatever gateway, region or date decoration surrounds it:
 * `claude-opus-4-7`, `anthropic/claude-opus-4.7`, `global.anthropic.claude-opus-4-7-v1:0` and
 * `claude-opus-4-7@20260101` all name Claude Opus 4.7. Rules compare versions, so a later release is covered
 * without a new id being listed.
 */

export interface ModelVersion {
	major: number;
	minor: number;
}

/** `major.minor` order: negative below `other`, zero equal, positive above. */
function compareVersions(version: ModelVersion, other: ModelVersion): number {
	return version.major - other.major || version.minor - other.minor;
}

/** Whether `version` is exactly `major.minor`, so a rule covers that release's variants (`-highspeed`, `-Fast`) only. */
export const versionIs = (version: ModelVersion | undefined, major: number, minor = 0): boolean =>
	version !== undefined && compareVersions(version, { major, minor }) === 0;

/** Whether `version` is at least `major.minor`. */
export const versionAtLeast = (version: ModelVersion | undefined, major: number, minor = 0): boolean =>
	version !== undefined && compareVersions(version, { major, minor }) >= 0;

// A minor is one or two digits not followed by another digit, so a date stamp (`-20250514`) is no minor.
const CLAUDE_TIERS = /(?<![a-z0-9])(opus|sonnet|haiku|fable|mythos)[-.](\d{1,2})(?!\d)(?:[-._](\d{1,2})(?!\d))?/;
const GPT = /(?<![a-z0-9])gpt-(\d+)(?:\.(\d{1,2})(?!\d))?/;

/** The Claude tier and version a current-style id (`claude-<tier>-<major>-<minor>`) names, else undefined. */
export function claudeModel(
	id: string,
): ({ tier: "opus" | "sonnet" | "haiku" | "fable" | "mythos" } & ModelVersion) | undefined {
	const match = CLAUDE_TIERS.exec(id.toLowerCase());
	if (!match) return undefined;
	return { tier: match[1] as "opus", major: Number(match[2]), minor: Number(match[3] ?? 0) };
}

/**
 * Anthropic returns HTTP 400 on non-default `temperature`/`top_p`/`top_k` for Claude 4.7+ and Claude Mythos Preview.
 * https://platform.claude.com/docs/en/about-claude/model-deprecations#api-parameter-deprecations
 */
export function rejectsAnthropicTemperature(modelId: string): boolean {
	if (modelId.toLowerCase().includes("mythos-preview")) return true;
	return versionAtLeast(claudeModel(modelId), 4, 7);
}

/** The GPT version an id names (`gpt-5.4-mini` is 5.4, `gpt-6-sol` is 6.0), else undefined. */
export function gptVersion(id: string): ModelVersion | undefined {
	const match = GPT.exec(id.toLowerCase());
	return match ? { major: Number(match[1]), minor: Number(match[2] ?? 0) } : undefined;
}

/** The version after a family name (`glm-5.2`, `z-ai/glm-5p2`, `deepseek-v4.1`, `kimi-k3.1-pro`), else undefined. */
function familyVersion(id: string, family: RegExp): ModelVersion | undefined {
	const match = new RegExp(`(?<![a-z0-9])${family.source}(\\d+)(?:[.p](\\d{1,2})(?!\\d))?`).exec(id.toLowerCase());
	return match ? { major: Number(match[1]), minor: Number(match[2] ?? 0) } : undefined;
}

/** Z.ai GLM version (`glm-5.2-highspeed` is 5.2). */
export const glmVersion = (id: string): ModelVersion | undefined => familyVersion(id, /glm-/);
/** DeepSeek generation (`deepseek-v4.1-flash` is 4.1). */
export const deepseekVersion = (id: string): ModelVersion | undefined => familyVersion(id, /deepseek[-.]v/);
/** xAI Grok version (`grok-4.3`, `xai.grok-4.6` are 4.3 and 4.6). */
export const grokVersion = (id: string): ModelVersion | undefined => familyVersion(id, /grok-/);
/** Moonshot Kimi generation (`kimi-k2.7-code` is 2.7). */
export const kimiVersion = (id: string): ModelVersion | undefined => familyVersion(id, /kimi-k/);

/**
 * Whether the id carries `token` as a whole name part, with an optional `p<n>` revision: `deepseek-v4` is in
 * `deepseek-v4-flash` and `deepseek-v4.1-flash`, `kimi-k3` in `kimi-k3p1-pro`, neither in `deepseek-v40`.
 */
export function hasModelToken(id: string, token: string): boolean {
	const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![a-z0-9])${escaped}(?:p\\d+)?(?![a-z0-9])`).test(id.toLowerCase());
}
