import fs from "node:fs";
import { clipText } from "@octocodeai/octocode-common/clip";
import { sharedClock } from "@octocodeai/octocode-common/clock";
import path from "node:path";
import type { AttachRecord, DaemonSession, DaemonUnavailableSession } from "@octocodeai/octocode-contracts/daemon";
import { sameProcessAsync } from "../shared/process.ts";
import { sessions } from "../../../../db/src/api.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { AttachClient } from "./attach-client.ts";
import { webDaemonPaths } from "./paths.ts";
import { readAttachRecord, recordProcessAlive, removeRecord } from "./records.ts";
import { byAttention, SessionWatch } from "./session-state.ts";

const POLL_MS = 1000;
const RETRY_MS = 3000;

interface Link {
	record: AttachRecord;
	client?: AttachClient;
	/** Follows the session's run state while the client is connected. */
	watch?: SessionWatch;
	connecting: boolean;
	retryAt: number;
	/** Why the last attach was refused, when the session itself said so (an older protocol, for one). */
	problem?: string;
}

/**
 * The live sessions the daemon can reach. A session is listed when its attach record names a process that still runs,
 * the agent database does not say that session ended, and the daemon holds an authenticated connection to it. A
 * dropped connection is a detach; the next poll attaches again while the record stays valid.
 */
export class SessionRegistry {
	private readonly links = new Map<string, Link>();
	private readonly env: NodeJS.ProcessEnv;
	private readonly changed: () => void;
	private stopTimer: (() => void) | undefined;
	private refreshing: Promise<void> | undefined;
	private stopped = false;
	/** While true no new session is attached: a draining daemon only serves what it already has. */
	paused = false;

	constructor(env: NodeJS.ProcessEnv, changed: () => void) {
		this.env = env;
		this.changed = changed;
	}

	start(): void {
		void this.refresh();
		this.stopTimer = sharedClock.subscribe(() => void this.refresh(), { everyMs: POLL_MS });
	}

	private async endedInDatabase(sessionId: string): Promise<boolean> {
		try {
			const row = sessions.pidOf(sharedAgentDb(this.env).db, sessionId);
			return row !== undefined && !(await sameProcessAsync(row.pid, row.pid_started));
		} catch {
			return false;
		}
	}

	refresh(): Promise<void> {
		if (this.stopped) return Promise.resolve();
		return (this.refreshing ??= this.scan().finally(() => {
			this.refreshing = undefined;
		}));
	}

	private async scan(): Promise<void> {
		const dir = webDaemonPaths(this.env).attachDir;
		let names: string[] = [];
		try {
			names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
		} catch {
			// No session has attached yet.
		}
		const seen = new Set<string>();
		for (const name of names) {
			const file = path.join(dir, name);
			const record = readAttachRecord(file);
			if (!record) continue;
			if (!(await recordProcessAlive(record))) {
				removeRecord(file, (text) => JSON.parse(text).token === record.token);
				continue;
			}
			if (this.stopped) return;
			if (await this.endedInDatabase(record.sessionId)) continue;
			if (this.stopped) return;
			seen.add(record.sessionId);
			this.attach(record);
		}
		for (const [id, link] of this.links) {
			if (seen.has(id)) continue;
			link.watch?.close();
			link.client?.close();
			this.links.delete(id);
			this.changed();
		}
	}

	private attach(record: AttachRecord): void {
		let link = this.links.get(record.sessionId);
		if (link && link.record.token !== record.token) {
			link.watch?.close();
			link.client?.close();
			this.links.delete(record.sessionId);
			link = undefined;
		}
		if (!link) {
			link = { record, connecting: false, retryAt: 0 };
			this.links.set(record.sessionId, link);
		}
		if (this.paused || link.connecting || link.client?.connected || Date.now() < link.retryAt) return;
		link.connecting = true;
		const current = link;
		AttachClient.connect(record).then(
			(client) => {
				current.connecting = false;
				if (this.stopped || this.links.get(record.sessionId) !== current) return client.close();
				current.client = client;
				current.problem = undefined;
				current.watch?.close();
				current.watch = new SessionWatch(
					client.application,
					record.sessionId,
					this.changed,
					undefined,
					client.hasCapability("session.watch") ? (listener) => client.watchSession(listener) : undefined,
				);
				client.onClose(() => {
					current.watch?.close();
					current.watch = undefined;
					current.retryAt = Date.now() + RETRY_MS;
					this.changed();
				});
				this.changed();
			},
			(error: unknown) => {
				current.connecting = false;
				current.retryAt = Date.now() + RETRY_MS;
				current.problem =
					(error as { code?: string }).code === "protocol"
						? "This session uses an older Octocode; restart it to connect it to the web workspace."
						: undefined;
			},
		);
	}

	/** An attached session's record and connection. */
	get(sessionId: string): { record: AttachRecord; client: AttachClient } | undefined {
		const link = this.links.get(sessionId);
		return link?.client?.connected ? { record: link.record, client: link.client } : undefined;
	}

	/**
	 * Tells every attached session of the repository `repoKey` that the daemon changed its board, so each repaints its
	 * footer counts. Fire and forget: a session that does not answer keeps its counts until its next run.
	 */
	boardChanged(repoKey: string): void {
		for (const link of this.links.values())
			if (link.client?.connected && link.record.repo.key === repoKey)
				void link.client.boardChanged().catch(() => undefined);
	}

	/** Tells every attached session that configuration changed, so each reloads settings and models live. */
	configChanged(): void {
		for (const link of this.links.values())
			if (link.client?.connected) void link.client.configChanged().catch(() => undefined);
	}

	/** Sessions with a live attach connection, by attention (`byAttention`): needs you, working, failed, idle; newest first. */
	list(): DaemonSession[] {
		return [...this.links.values()]
			.filter((link) => link.client?.connected)
			.map(({ record, watch }) => ({
				id: clipText(record.sessionId, 256),
				repoId: clipText(record.repo.key, 64),
				repoName: clipText(record.repo.name, 256),
				cwd: clipText(record.cwd, 4096),
				startedAt: record.startedAt,
				attached: true,
				...(watch?.state ? { busy: watch.state.busy, activity: { ...watch.state.activity } } : {}),
				...(watch?.state?.needsYou ? { needsYou: clipText(watch.state.needsYou, 300) } : {}),
			}))
			.filter((entry) => entry.id.length > 0 && entry.repoId.length > 0)
			.sort(byAttention);
	}

	/** Live sessions that refused the daemon with a reason worth showing ("restart this session"). */
	unavailable(): DaemonUnavailableSession[] {
		return [...this.links.values()]
			.filter((link) => !link.client?.connected && link.problem)
			.map(({ record, problem }) => ({
				id: clipText(record.sessionId, 256),
				repoName: clipText(record.repo.name, 256),
				cwd: clipText(record.cwd, 4096),
				message: clipText(problem!, 300),
			}))
			.filter((entry) => entry.id.length > 0)
			.slice(0, 50);
	}

	get attached(): number {
		return this.list().length;
	}

	close(): void {
		this.stopped = true;
		this.stopTimer?.();
		this.stopTimer = undefined;
		for (const link of this.links.values()) {
			link.watch?.close();
			link.client?.close();
		}
		this.links.clear();
	}
}
