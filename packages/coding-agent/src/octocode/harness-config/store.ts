import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, sha256 } from "@octocodeai/octocode-common/atomic-file";
import { lockSyncWithRetry } from "@octocodeai/octocode-common/file-write-lock";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { stripBom } from "@octocodeai/octocode-common/text";
import { CONFIG_DIR_NAME } from "../../config.ts";
import { type HarnessScopeDocument, parseHarnessScopeDocument } from "../shared/harness-document.ts";

/** The two files a document can live in; `run` is memory and never written. */
export type HarnessScope = "global" | "project";

const HARNESS_FILE = "harness.json";
/** The revision of a scope whose file does not exist yet. */
const ABSENT = "absent";

export interface HarnessLocation {
	cwd: string;
	agentDir: string;
}

/** Workspace: `<cwd>/.octocode/harness.json`; global: `harness.json` beside the user's settings. */
export function harnessPath(location: HarnessLocation, scope: HarnessScope): string {
	return scope === "project"
		? path.join(location.cwd, CONFIG_DIR_NAME, HARNESS_FILE)
		: path.join(location.agentDir, HARNESS_FILE);
}

/** What one scope's file holds now: its revision (hash of the bytes), and the document or why it is unusable. */
export interface ScopeRead {
	path: string;
	revision: string;
	document: HarnessScopeDocument;
	/** Set when the file exists but is not a valid document: it is kept as it is and refuses writes. */
	problem?: string;
}

export function readScope(file: string): ScopeRead {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { path: file, revision: ABSENT, document: { version: 1 } };
		throw error;
	}
	const revision = sha256(raw);
	try {
		return { path: file, revision, document: parseHarnessScopeDocument(JSON.parse(stripBom(raw)), file) };
	} catch (error) {
		return {
			path: file,
			revision,
			document: { version: 1 },
			problem: errorMessage(error),
		};
	}
}

export type Mutation = (draft: HarnessScopeDocument) => void;

interface Candidate {
	read: ScopeRead;
	after: HarnessScopeDocument;
	text: string;
	hash: string;
}

export type Planned = { ok: true; candidate: Candidate } | { ok: false; reason: string };

/** Build and validate the whole candidate document from what the file holds now; nothing is written. */
export function plan(file: string, mutate: Mutation): Planned {
	const read = readScope(file);
	if (read.problem)
		return { ok: false, reason: `${file} is malformed and is kept as it is; fix or remove it first. ${read.problem}` };
	const draft = structuredClone(read.document);
	try {
		mutate(draft);
		const after = parseHarnessScopeDocument(draft, file);
		const text = `${JSON.stringify(after, null, 2)}\n`;
		return { ok: true, candidate: { read, after, text, hash: sha256(text) } };
	} catch (error) {
		return { ok: false, reason: errorMessage(error) };
	}
}

export type Written = { ok: true; revision: string } | { ok: false; reason: string };

/**
 * Take the file's lock, re-read, refuse when it no longer matches the previewed `baseRevision`, validate the candidate
 * and replace the file by a rename. Without a base revision the change applies to what is under the lock.
 */
export function write(file: string, mutate: Mutation, baseRevision?: string): Written {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const release = lockSyncWithRetry(file);
	try {
		const planned = plan(file, mutate);
		if (!planned.ok) return planned;
		const { candidate } = planned;
		if (baseRevision !== undefined && baseRevision !== candidate.read.revision)
			return {
				ok: false,
				reason: `${file} changed since the preview (base ${baseRevision}, now ${candidate.read.revision}). Preview the change again.`,
			};
		atomicWriteFileSync(file, candidate.text);
		return { ok: true, revision: candidate.hash };
	} finally {
		release();
	}
}
