import { sessionCommand } from "../workspace/terminal-commands.ts";
import {
	APPLICATION_PROTOCOL_VERSION,
	type ApplicationConnection,
	type ApplicationFrame,
} from "@octocodeai/octocode-contracts";
import type {
	AttachEvent,
	AttachRecord,
	AttachRequest,
	AttachResponse,
	AttachToolStates,
} from "@octocodeai/octocode-contracts/daemon";
import { parseAnchor } from "@octocodeai/octocode-contracts/evidence";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { isEncodedApplicationFrame } from "../../core/application/service/frames.ts";
import { readEvidence } from "../archive/evidence.ts";
import type { RevisedWorkspace } from "../workspace/revision.ts";
import { hasSessionStateSource, watchAttachSession } from "./attach-watch.ts";

const MAX_STREAMS = 32;

export interface AttachSource {
	sessionId: string;
	cwd: string;
	repo: AttachRecord["repo"];
	/** The session's workspace connection (application port, snapshot, commands and change subscription). */
	workspace: RevisedWorkspace;
	/** What this session declares of each tool, for the Tools panel of its page; absent: the session cannot say. */
	tools?: () => AttachToolStates;
	/** Repaints what the session shows of its board (the footer counts) after the daemon changed the board. */
	boardChanged?: () => void;
	/** Reloads settings, provider visibility, context budget and model facts after the daemon changed configuration. */
	configChanged?: () => Promise<void> | void;
}

/** Everything a request needs from the daemon's connection, so the handler stays a plain function of the session. */
export interface AttachPeer {
	streams: Map<string, ApplicationConnection>;
	unsubscribe?: () => void;
	unsubscribeProfiler?: () => void;
	unsubscribeWatch?: () => void;
	/** Writes one line; false when an unsolicited event would pass the event cap (nothing is written then). */
	send(message: AttachResponse | AttachEvent): boolean;
}

export function attachCapabilities(source: AttachSource): string[] {
	return [
		...(source.workspace.application
			? ["application", ...(hasSessionStateSource(source.workspace.application) ? ["session.watch"] : [])]
			: []),
		"workspace",
		...(source.workspace.profiler ? ["profiler"] : []),
		...(source.tools ? ["tools"] : []),
	];
}

export function attachFailure(id: string, code: string, message: string): AttachResponse {
	return { id, ok: false, error: { code, message: redactSecrets(message).slice(0, 2000) } };
}

function startStream(source: AttachSource, peer: AttachPeer, streamId: string, cursor: unknown): void {
	const application = source.workspace.application;
	if (!application) throw new Error("Application controls are unavailable in this session.");
	if (peer.streams.has(streamId) || peer.streams.size >= MAX_STREAMS) throw new Error("Too many open streams.");
	const connection = application.connect({ sessionId: source.sessionId, cursor: cursor as never });
	peer.streams.set(streamId, connection);
	// The answer goes out first; frames follow after it.
	const forward = async () => {
		// The last cursor a frame carried: a resync names where the stream stood, not an empty position.
		let last: ApplicationFrame["cursor"] | undefined;
		try {
			for await (const frame of connection) {
				if (peer.streams.get(streamId) !== connection) break;
				last = (frame as { cursor?: ApplicationFrame["cursor"] }).cursor ?? last;
				const redacted = isEncodedApplicationFrame(frame);
				if (peer.send({ event: "application.frame", streamId, frame, ...(redacted ? { redacted: true } : {}) }))
					continue;
				// A frame over the event cap is never sent: the stream resynchronizes instead, and no other stream is touched.
				const cursorFallback = last ?? { sessionId: source.sessionId, epoch: "", sequence: 0 };
				peer.send({
					event: "application.frame",
					streamId,
					redacted: true,
					frame: {
						protocolVersion: APPLICATION_PROTOCOL_VERSION,
						cursor: cursorFallback,
						at: Date.now(),
						type: "resync",
						reason: "overflow",
					},
				});
				break;
			}
		} catch {
			// The stream ends; the daemon's tab reconnects and resynchronizes.
		} finally {
			if (peer.streams.get(streamId) === connection) {
				peer.streams.delete(streamId);
				connection.close();
				peer.send({ event: "application.end", streamId });
			}
		}
	};
	setImmediate(() => void forward());
}

export async function answerAttachRequest(
	source: AttachSource,
	peer: AttachPeer,
	request: AttachRequest,
): Promise<unknown> {
	const { workspace } = source;
	switch (request.method) {
		case "attach.hello":
			return undefined;
		case "application.connect":
			return startStream(source, peer, request.params.streamId, request.params.cursor);
		case "application.disconnect": {
			const connection = peer.streams.get(request.params.streamId);
			peer.streams.delete(request.params.streamId);
			connection?.close();
			return undefined;
		}
		case "application.execute":
			if (!workspace.application) throw new Error("Application controls are unavailable in this session.");
			return workspace.application.execute(request.params.command);
		case "application.readAsset":
			return workspace.application?.readAsset?.(request.params.id, source.sessionId);
		case "application.history":
			if (!workspace.application?.history) throw new Error("History is unavailable in this session.");
			return workspace.application.history({ ...request.params, sessionId: source.sessionId });
		case "application.warnings":
			if (!workspace.application?.readWarnings) throw new Error("Warnings are unavailable in this session.");
			return workspace.application.readWarnings(source.sessionId);
		case "application.evidence": {
			const anchor = parseAnchor(request.params.anchor);
			if (!anchor) throw new Error("Not a source anchor.");
			return readEvidence(source.cwd, anchor, { cursor: request.params.cursor });
		}
		case "workspace.snapshot":
			return workspace.snapshot();
		case "workspace.revision":
			return workspace.revision?.() ?? null;
		case "workspace.subscribe":
			peer.unsubscribe ??= workspace.subscribe(() => peer.send({ event: "workspace.changed" }));
			return undefined;
		case "profiler.agents":
			if (!workspace.profiler) throw new Error("The profiler is unavailable in this session.");
			return workspace.profiler.agents();
		case "profiler.requests":
			if (!workspace.profiler) throw new Error("The profiler is unavailable in this session.");
			return workspace.profiler.requests(request.params.agentId, request.params.after, request.params.detail) ?? null;
		case "profiler.timeline":
		case "profiler.insights":
		case "profiler.trace": {
			if (!workspace.profiler) throw new Error("The profiler is unavailable in this session.");
			if (request.method === "profiler.insights") return workspace.profiler.insights();
			if (request.method === "profiler.trace") return workspace.profiler.trace();
			return workspace.profiler.timeline(request.params.since);
		}
		case "profiler.messages":
			if (!workspace.profiler) throw new Error("The profiler is unavailable in this session.");
			return workspace.profiler.messages(request.params.limit, request.params.before);
		case "profiler.transcript":
			if (!workspace.profiler) throw new Error("The profiler is unavailable in this session.");
			return (
				workspace.profiler.transcript(request.params.agentId, request.params.entry, request.params.sessionId) ?? null
			);
		case "profiler.subscribe":
			peer.unsubscribeProfiler ??= workspace.profiler?.subscribe((data) =>
				peer.send({ event: "profiler.update", data }),
			);
			return undefined;
		case "profiler.unsubscribe":
			peer.unsubscribeProfiler?.();
			peer.unsubscribeProfiler = undefined;
			return undefined;
		case "workspace.execute":
			return workspace.execute(request.params.command);
		case "session.commands":
			return sessionCommand(source.sessionId, request.params);
		case "session.tools":
			if (!source.tools) throw new Error("Tool states are unavailable in this session.");
			return source.tools();
		case "session.watch":
			if (!hasSessionStateSource(workspace.application))
				throw new Error("Lightweight session watch is unavailable in this session.");
			peer.unsubscribeWatch ??= watchAttachSession(workspace.application.stateSource, (state) =>
				peer.send({ event: "session.state", state }),
			);
			return undefined;
		case "session.unwatch":
			peer.unsubscribeWatch?.();
			peer.unsubscribeWatch = undefined;
			return undefined;
		case "backlog.changed":
			source.boardChanged?.();
			return undefined;
		case "config.changed":
			await source.configChanged?.();
			return undefined;
	}
}
