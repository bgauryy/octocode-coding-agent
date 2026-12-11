const UUID_RE = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PREFIX_RE = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-/i;
const MAIN_ACTOR_RE = /^octocode-agent-main-([0-9a-f]{8})/i;

/**
 * Formats an audit actor id for display: resolves via `resolveActor` when available,
 * shortens raw or truncated session UUIDs and `octocode-agent-main-<hex>` ids to `#xxxxxxxx`,
 * and leaves friendly names (`peer`, `user`, handles) unchanged.
 */
export function formatActor(
	by: string | undefined,
	resolveActor?: (id: string) => string | undefined,
): string | undefined {
	if (!by) return undefined;
	const resolved = resolveActor?.(by)?.trim();
	if (resolved) return resolved;
	const uuid = UUID_RE.exec(by) ?? UUID_PREFIX_RE.exec(by);
	if (uuid) return `#${uuid[1].toLowerCase()}`;
	const main = MAIN_ACTOR_RE.exec(by);
	if (main) return `#${main[1].toLowerCase()}`;
	return by;
}
