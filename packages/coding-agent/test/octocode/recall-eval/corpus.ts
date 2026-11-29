import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getFileStamp } from "@octocodeai/octocode-common/paths";
import { closeSharedAgentDb, compactions, sessions, transcripts } from "../../../../db/src/api.ts";
import { registerBacklog } from "../../../src/octocode/backlog/index.ts";
import { writeSessionRecord } from "../../../src/octocode/history/archive/record.ts";
import { type Segment, writeSegment } from "../../../src/octocode/history/archive.ts";
import { registerMemory } from "../../../src/octocode/memory/register.ts";
import { memoryStore } from "../../../src/octocode/memory/store.ts";
import { Subcommands } from "../../../src/octocode/shared/commands.ts";
import { setCurrentSession } from "../../../src/octocode/shared/home.ts";
import { registerArchiveTool } from "../../../src/octocode/native/tools/archive/tool.ts";
import { sharedAgentDb } from "../../../src/storage/database.ts";
import { registeredWorkspace } from "../../../src/storage/workspace-database.ts";
import { backlogToolName } from "../backlog-fixture.ts";
import { fakeCtx, fakeHost, fakePermission } from "../fake-host.ts";
import { BACKLOG, MEMORIES, SEGMENTS, SUMMARIES, TRANSCRIPTS } from "./corpus-data.ts";
import { DISTRACTOR_BACKLOG, DISTRACTOR_MEMORIES, DISTRACTOR_SEGMENTS } from "./distractors.ts";

/** Ids the stores gave each keyed record, so gold labels (keys) map to what a store returns. */
export interface Corpus {
	cwd: string;
	/** Session id of each archive segment key. */
	sessionOf: Map<string, string>;
	/** Archive id of each key: session id for segments and transcripts, `compaction:<sid>:<entry>` for summaries. */
	archiveId: Map<string, string>;
	memoryId: Map<string, string>;
	backlogId: Map<string, string>;
	/** Run a tool of the host (what an agent calls) in the corpus' repository. */
	tool(name: string, params: Record<string, unknown>): Promise<{ text: string; details: unknown }>;
	dispose(): void;
}

const READY = { reason: "recall eval" };

/** Session ids carry no words of the corpus: a gold fact must not be findable through a record's name. */
const ids = {
	n: 0,
	next(_key: string): string {
		return `sess${String(++this.n).padStart(3, "0")}`;
	},
};
let entry = 0;

/** Builds the corpus into temporary directories and databases through the real write paths. */
export async function buildCorpus(): Promise<Corpus> {
	ids.n = 0;
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-recall-eval-")));
	const saved = {
		home: process.env.OCTOCODE_HOME,
		db: process.env.OCTOCODE_AGENT_DB,
		auto: process.env.OCTOCODE_MEMORY_AUTO,
	};
	process.env.OCTOCODE_HOME = path.join(root, "home");
	process.env.OCTOCODE_AGENT_DB = path.join(root, "home", "octocode.db");
	process.env.OCTOCODE_MEMORY_AUTO = "";
	const cwd = path.join(root, "repo");
	fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
	const workspace = registeredWorkspace(cwd).id;
	const corpus: Corpus = {
		cwd,
		sessionOf: new Map(),
		archiveId: new Map(),
		memoryId: new Map(),
		backlogId: new Map(),
		tool: async () => {
			throw new Error("tools are registered below");
		},
		dispose() {
			setCurrentSession(undefined);
			closeSharedAgentDb();
			for (const [name, value] of [
				["OCTOCODE_HOME", saved.home],
				["OCTOCODE_AGENT_DB", saved.db],
				["OCTOCODE_MEMORY_AUTO", saved.auto],
			] as const) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			fs.rmSync(root, { recursive: true, force: true });
		},
	};

	// Archive segments: the detail file, the session record and the library, as compaction writes them.
	for (const spec of [...SEGMENTS, ...DISTRACTOR_SEGMENTS]) {
		const id = ids.next(spec.key);
		setCurrentSession(id);
		const filler = Array.from({ length: 30 }, (_, n) => `### user\nfiller message ${n} about nothing in particular`);
		const segment: Omit<Segment, "n"> = {
			session: id,
			entry: `c-${id}`,
			tokensBefore: 1_000,
			method: "standalone",
			tldr: spec.tldr,
			topics: spec.topics,
			readFiles: spec.readFiles ?? [],
			modifiedFiles: spec.modifiedFiles,
			messages: 1,
		};
		writeSegment(segment, [...filler, ...spec.passages.map((text) => `### assistant\n${text}`)].join("\n\n"));
		writeSessionRecord({
			session: id,
			repository: workspace,
			workspace: cwd,
			goal: { role: "user", text: `goal of ${id}` },
			ending: [],
			toolCalls: 0,
		});
		corpus.sessionOf.set(spec.key, id);
		corpus.archiveId.set(spec.key, id);
	}
	setCurrentSession("me");

	// Transcripts: a mirrored session whose only trace of the fact is a failing tool result.
	const agent = sharedAgentDb();
	for (const spec of TRANSCRIPTS) {
		const id = ids.next(spec.key);
		const callId = `toolu_${id}`;
		const stamp = (n: number) => `2026-10-2${n}T10:00:00.000Z`;
		const entries = [
			{
				type: "message",
				id: `a${entry++}`,
				timestamp: stamp(1),
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: callId, name: spec.call.name, arguments: spec.call.args }],
				},
			},
			{
				type: "message",
				id: `e${entry++}`,
				timestamp: stamp(2),
				message: {
					role: "toolResult",
					toolCallId: callId,
					toolName: spec.call.name,
					content: [{ type: "text", text: spec.error }],
					isError: true,
				},
			},
		];
		const file = path.join(root, "home", "sessions", `${id}.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, entries.map((line) => JSON.stringify(line)).join("\n") + "\n");
		sessions.bind(agent.db, id, workspace);
		agent.mirror.transaction(() => {
			transcripts.save(
				agent.mirror.db,
				id,
				file,
				JSON.stringify({ type: "session", id, cwd }),
				getFileStamp(file),
				entries.map((line) => ({ id: line.id, parentId: null, type: line.type, json: JSON.stringify(line) })),
				0,
			);
		});
		setCurrentSession(id);
		writeSessionRecord({
			session: id,
			repository: workspace,
			workspace: cwd,
			transcript: file,
			goal: { role: "user", text: `goal of ${id}` },
			ending: [],
			toolCalls: 1,
		});
		setCurrentSession("me");
		corpus.archiveId.set(spec.key, id);
	}

	// Compaction summaries that are only database rows.
	for (const spec of SUMMARIES) {
		const id = ids.next(spec.key);
		sessions.bind(agent.db, id, workspace);
		compactions.save(agent.mirror.db, {
			workspace,
			sessionId: id,
			entryId: `c-${id}`,
			summary: spec.text,
			committedAt: Date.now(),
			originVerified: true,
			metadata: {},
			detailFile: null,
			detailState: "missing",
		});
		corpus.archiveId.set(spec.key, `compaction:${id}:c-${id}`);
	}

	// Memories through the store.
	const store = memoryStore(cwd);
	for (const spec of [...MEMORIES, ...DISTRACTOR_MEMORIES]) {
		const { memory } = store.set({
			title: spec.title,
			body: spec.body,
			...(spec.keywords ? { keywords: spec.keywords } : {}),
			...(spec.kind ? { kind: spec.kind } : {}),
			author: "user",
		});
		corpus.memoryId.set(spec.key, `M${memory.id}`);
	}

	// Backlog through the tools.
	const fake = fakeHost();
	registerBacklog(fake.api, { commands: new Subcommands(), isSubagent: false });
	registerArchiveTool(fake.api);
	registerMemory(fake.api, { commands: new Subcommands(), isSubagent: false, permission: fakePermission() });
	const ctx = fakeCtx({ cwd });
	corpus.tool = async (name, params) => {
		const tool = fake.tools.get(name);
		const out = await tool.execute("recall-eval", params, undefined, undefined, ctx);
		return { text: out.content[0].text as string, details: out.details };
	};
	const backlog = (params: Record<string, unknown>) => corpus.tool(backlogToolName(params.op), { ...READY, ...params });
	for (const spec of [...BACKLOG, ...DISTRACTOR_BACKLOG]) {
		const added = await backlog({
			op: "add",
			items: [
				{
					title: spec.title,
					goal: spec.goal,
					why: spec.why,
					type: spec.type ?? "feature",
					state: "todo",
					...(spec.tags ? { tags: spec.tags } : {}),
					...(spec.paths ? { paths: spec.paths } : {}),
					...(spec.evidence ? { evidence: spec.evidence } : {}),
				},
			],
		});
		const id = /\bB\d+\b/.exec(added.text)?.[0];
		if (!id) throw new Error(`backlog add returned no id: ${added.text}`);
		corpus.backlogId.set(spec.key, id);
		if (spec.note) await backlog({ op: "note", id, note: spec.note });
		if (spec.finished) {
			await backlog({ op: "claim", id });
			await backlog({
				op: "done",
				id,
				completion: {
					summary: `Finished ${spec.title}`,
					verification: "passed: focused tests",
					...(spec.doneFiles ? { files: spec.doneFiles } : {}),
				},
			});
		}
	}
	return corpus;
}
