import type http from "node:http";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { ConfigWriteError } from "./config-write.ts";
import { readJsonBody } from "../shared/json-body.ts";
import type { Reply, TokenAccess } from "./http-util.ts";
import type { RepoCatalog } from "./repos.ts";

type Repo = { root?: string } | undefined;

/** The page may change settings only with the launch capability; a published link reads them. */
export const canWrite = (access: TokenAccess) => access === "launch";

/** One launch-only panel: `GET` lists its rows for a workspace, `POST` applies one validated change and answers with the fresh list. */
export interface AdminPanel<Command extends { repoId?: string }> {
	list?: (repo: Repo) => Promise<unknown>;
	write?: (command: Command, repo: Repo) => Promise<unknown>;
	isCommand: (body: unknown) => body is Command;
	/** Fixed words for the replies: what cannot be listed or changed, an invalid body, a failed save. */
	/** A write must carry an `Origin` header (the server already refused a foreign one): a bare client cannot write. */
	requireOrigin?: boolean;
	words: { list: string; write: string; invalid: string; failed: string };
}

/**
 * `GET` and `POST` of `/api/admin/config/harness`, `/api/admin/config/security` and `/api/admin/config/tools`: rows carry ids with file paths or the
 * names of configured servers, so both methods are launch-capability only.
 */
export async function handlePanel<Command extends { repoId?: string }>(
	req: http.IncomingMessage,
	url: URL,
	access: TokenAccess,
	catalog: Pick<RepoCatalog, "resolve">,
	panel: AdminPanel<Command>,
	reply: Reply,
	onChanged?: () => void,
): Promise<void> {
	// The admin prefix already refused other tokens; this keeps it true if the prefix gate moves.
	if (!canWrite(access))
		return reply(403, { error: "This link cannot change settings. Use the page opened from the Octocode terminal." });
	if (req.method === "GET") {
		if (!panel.list) return reply(501, { error: panel.words.list });
		const repoParam = url.searchParams.get("repoId");
		const repo = repoParam ? catalog.resolve(repoParam) : undefined;
		if (repoParam && !repo) return reply(404, { error: "Unknown repository" });
		try {
			return reply(200, await panel.list(repo));
		} catch (error) {
			return reply(500, { error: redactSecrets(errorMessage(error)).slice(0, 500) });
		}
	}
	if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
	if (panel.requireOrigin && req.headers.origin === undefined)
		return reply(403, { error: "This change must come from the Octocode page." });
	if (!panel.write) return reply(501, { error: panel.words.write });
	const body = await readJsonBody(req, reply);
	if (body === undefined) return;
	if (!panel.isCommand(body)) return reply(400, { error: panel.words.invalid });
	const repo = body.repoId ? catalog.resolve(body.repoId) : undefined;
	if (body.repoId && !repo) return reply(404, { error: "Unknown repository" });
	try {
		const result = await panel.write(body, repo);
		onChanged?.();
		reply(200, result);
	} catch (error) {
		if (error instanceof ConfigWriteError) return reply(error.status, { error: error.message });
		reply(500, { error: panel.words.failed });
	}
}
