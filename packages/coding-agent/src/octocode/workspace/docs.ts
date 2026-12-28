import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { Value } from "typebox/value";
import {
	DOCS_ROUTES,
	isRepoDocPath,
	REPO_DOC_PREFIX,
	DocFileSchema,
	DocsIndexSchema,
	type DocFile,
	type DocsIndex,
	type DocSummary,
} from "@octocodeai/octocode-contracts/docs";
import { loadWebview } from "../../utils/webview.ts";
import { redactValue } from "../../core/session-manager/codec.ts";
import { AGENT_FOLDERS } from "../../storage/agent-layout.ts";
import { workspaceAgentDir } from "../shared/home.ts";
import { docKind, MAX_DOC_BYTES, summarize } from "./doc-summary.ts";
import { ListStamp, notModified } from "./list-etag.ts";
import { isSymlink } from "./reports.ts";
import { readRepoDocFile, readRepoDocsIndex, stampRepoDocs } from "./repo-docs.ts";

/**
 * Never listed as authored documents: Octocode's state and checkouts inside `.octocode/agent/`, and the repository
 * documents' own prefix. Only the top-level folder is excluded.
 */
const EXCLUDED_TOP = new Set<string>([
	AGENT_FOLDERS.marker,
	AGENT_FOLDERS.sessions,
	AGENT_FOLDERS.sessionData,
	AGENT_FOLDERS.worktrees,
	REPO_DOC_PREFIX.slice(0, -1),
]);
/** Scratch folders: listed only when the request opts in. */
const SCRATCH_TOPS = new Set<string>([AGENT_FOLDERS.tmp, AGENT_FOLDERS.temp]);
const SKIPPED_FOLDERS = new Set(["view", "node_modules"]);
const MAX_DOCS = 1000;
const MAX_FILES_SEEN = 5000;
const MAX_DEPTH = 8;

export { docKind };

function skipped(top: string, includeTmp: boolean): boolean {
	return EXCLUDED_TOP.has(top) || (SCRATCH_TOPS.has(top) && !includeTmp);
}

interface DocsVisitor {
	/** A listable Markdown file within the size bound. */
	file(file: string, relative: string, stat: fs.Stats): void;
	/** A folder the walk read. */
	folder?(stat: fs.Stats): void;
}

/** Walks the listable Markdown under `.octocode/agent/`; true when the file bound cut the walk short. Skip symbolic links. */
function walkDocs(root: string, includeTmp: boolean, visit: DocsVisitor): boolean {
	let seen = 0;
	let capped = false;
	const walk = (directory: string, relativeDir: string, depth: number): void => {
		if (isSymlink(directory)) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(directory, { withFileTypes: true });
			visit.folder?.(fs.statSync(directory));
		} catch {
			return;
		}
		for (const entry of entries) {
			if (capped) return;
			if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
			const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
			const top = relative.split("/")[0];
			const file = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				if (depth < MAX_DEPTH && !skipped(top, includeTmp) && !SKIPPED_FOLDERS.has(entry.name))
					walk(file, relative, depth + 1);
				continue;
			}
			if (!entry.isFile() || !/\.md$/i.test(entry.name) || relative.length > 300 || skipped(top, includeTmp)) continue;
			if (++seen > MAX_FILES_SEEN) {
				capped = true;
				return;
			}
			let stat: fs.Stats;
			try {
				stat = fs.statSync(file);
			} catch {
				continue;
			}
			if (stat.size <= MAX_DOC_BYTES) visit.file(file, relative, stat);
		}
	};
	walk(workspaceAgentDir(root), "", 0);
	return capped;
}

/** The Markdown under `.octocode/agent/` (reports, the backlog export, `MEMORY.md`) and optional scratch, newest first. Skip symbolic links. */
export function readDocsIndex(root: string, includeTmp = false): DocsIndex {
	const docs: DocSummary[] = [];
	const capped = walkDocs(root, includeTmp, {
		file(file, relative, stat) {
			const doc = summarize(file, relative, stat.size, stat.mtime);
			if (doc) docs.push(doc);
		},
	});
	docs.sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : a.path.localeCompare(b.path)));
	const index: DocsIndex = {
		docs: docs.slice(0, MAX_DOCS),
		truncated: capped || docs.length > MAX_DOCS,
		tmp: includeTmp,
	};
	if (!Value.Check(DocsIndexSchema, index)) throw new Error("Generated docs index violates the contracts schema");
	return index;
}

/**
 * One document. The path must be a relative `.md` path with plain segments; every segment below its permitted base must exist
 * as a regular entry, never a symbolic link, and the resolved file must stay inside the real `.octocode/agent/`, so a request
 * never turns into an arbitrary host file read.
 */
export function readDocFile(root: string, relativePath: string, includeTmp = false): DocFile | undefined {
	if (relativePath.length > 300 || relativePath.includes("\0") || relativePath.includes("\\")) return undefined;
	const segments = relativePath.split("/");
	if (segments.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) return undefined;
	if (!/\.md$/i.test(relativePath) || skipped(segments[0], includeTmp)) return undefined;
	if (segments.slice(0, -1).some((part) => SKIPPED_FOLDERS.has(part)) || segments.length - 1 > MAX_DEPTH)
		return undefined;
	try {
		const base = workspaceAgentDir(root);
		if (isSymlink(base)) return undefined;
		const realBase = fs.realpathSync(base);
		let current = realBase;
		for (const part of segments) {
			current = path.join(current, part);
			if (isSymlink(current)) return undefined;
		}
		const real = fs.realpathSync(current);
		if (!real.startsWith(realBase + path.sep)) return undefined;
		const stat = fs.statSync(real);
		if (!stat.isFile() || stat.size > MAX_DOC_BYTES) return undefined;
		const payload: DocFile = { path: relativePath, markdown: fs.readFileSync(real, "utf8") };
		return Value.Check(DocFileSchema, payload) ? payload : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The Docs list's weak ETag, from `stat` alone: what `docsIndexWithRepo` would list changes only when a counted file,
 * a walked folder, the scratch opt-in or the trust answer does.
 */
async function docsListEtag(root: string, includeTmp: boolean, trusted: boolean): Promise<string> {
	const stamp = new ListStamp();
	walkDocs(root, includeTmp, {
		file: (_file, _relative, stat) => stamp.file(stat),
		folder: (stat) => stamp.folder(stat),
	});
	if (trusted) await stampRepoDocs(root, stamp);
	return stamp.etag(includeTmp ? "tmp" : "", trusted ? "repo" : "");
}

type Reply = (status: number, body: unknown, headers?: Record<string, string>) => void;

/** The authored index plus, for a trusted project, its git-tracked Markdown. An untrusted project runs no git and is reported as hidden. */
async function docsIndexWithRepo(root: string, includeTmp: boolean, trusted: boolean): Promise<DocsIndex> {
	const index = readDocsIndex(root, includeTmp);
	if (!trusted) return { ...index, repoDocsHidden: true };
	const repoDocs = await readRepoDocsIndex(root);
	const room = Math.max(0, MAX_DOCS - index.docs.length);
	const merged: DocsIndex = {
		...index,
		docs: [...index.docs, ...repoDocs.slice(0, room)],
		truncated: index.truncated || repoDocs.length > room,
	};
	if (!Value.Check(DocsIndexSchema, merged)) throw new Error("Generated docs index violates the contracts schema");
	return merged;
}

/** Whether a project's repository documents may be shown; the host supplies it (workspace does not know about folder trust). */
export type RepoDocsTrusted = (root: string) => boolean;

/** The answer when no host supplies a trust check: repository documents stay hidden. */
export const repoDocsNeverTrusted: RepoDocsTrusted = () => false;

/**
 * The docs library's read-only routes, called only after the loopback host, origin and bearer capability have been
 * checked. Returns true when the request was answered.
 */
export async function handleDocsRequest(
	req: IncomingMessage,
	url: URL,
	repoRoot: string | undefined,
	reply: Reply,
	trusted: RepoDocsTrusted,
): Promise<boolean> {
	const route = Object.values(DOCS_ROUTES).find((value) => value === url.pathname);
	if (!route) return false;
	if (req.method !== "GET") {
		reply(405, { error: "Docs are read-only." });
		return true;
	}
	if (route === DOCS_ROUTES.mermaid) {
		const { mermaidScript } = await loadWebview();
		reply(200, { script: await mermaidScript() });
		return true;
	}
	const includeTmp = url.searchParams.get("tmp") === "1";
	if (route === DOCS_ROUTES.index) {
		if (!repoRoot) {
			reply(200, { docs: [], truncated: false, tmp: false });
			return true;
		}
		// The tag is taken before the listing, so a change in between yields a stale tag (one more full answer), never a stale list.
		const repoTrusted = trusted(repoRoot);
		const etag = await docsListEtag(repoRoot, includeTmp, repoTrusted);
		if (notModified(req, etag)) {
			reply(304, undefined, { etag });
			return true;
		}
		reply(200, redactValue(await docsIndexWithRepo(repoRoot, includeTmp, repoTrusted)), { etag });
		return true;
	}
	const requested = url.searchParams.get("path") ?? "";
	if (repoRoot && isRepoDocPath(requested)) {
		if (!trusted(repoRoot)) {
			reply(403, {
				error: "Repository documents are shown only in a trusted project. Run `octocode trust add` in a terminal.",
			});
			return true;
		}
		const repoDoc = await readRepoDocFile(repoRoot, requested);
		reply(repoDoc ? 200 : 404, repoDoc ? redactValue(repoDoc) : { error: "Document not found in this workspace" });
		return true;
	}
	const doc = repoRoot ? readDocFile(repoRoot, requested, includeTmp) : undefined;
	reply(doc ? 200 : 404, doc ? redactValue(doc) : { error: "Document not found in this workspace" });
	return true;
}
