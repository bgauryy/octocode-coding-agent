import {
	APPLICATION_PROTOCOL_VERSION,
	type ApplicationCommand,
	type ApplicationFrame,
	type ApplicationReceipt,
	type ProfileUpdate,
	type Snapshot,
	WORKSPACE_ROUTES,
	type WorkspaceSnapshot,
} from "@octocodeai/octocode-contracts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { bearer } from "./access.ts";
import { isProfileUpdate } from "./profiler-guards.ts";
import { ApplicationStream } from "@octocodeai/octocode-projections";
import { requestJson } from "./request.ts";
import { pageScope, scopedRoute } from "./scope.ts";

interface Observer {
	ready(boardAt?: number): void;
	application(stream: ApplicationStream, frame: ApplicationFrame): void;
	workspace(snapshot: WorkspaceSnapshot): void;
	profiler(update: ProfileUpdate): void;
	backlogs(snapshot: Snapshot): void;
	status(message: string): void;
}

/**
 * Connections in a row that may close before their first frame while the status still reads as connecting; after
 * that the page says the session keeps dropping it (an error) rather than showing a skeleton that never finishes.
 */
const SILENT_CLOSE_LIMIT = 3;
/**
 * Attempts in a row that never opened (nothing listens at the address) before the page stops: a restarted daemon or an
 * ended session serves elsewhere with a new token, so this tab can never connect again and must be reopened.
 */
const UNREACHABLE_LIMIT = 6;

/** Transport lifecycle belongs to the view: closing a connection never sends abort. */
export class BrowserConnection {
	readonly stream = new ApplicationStream();
	private socket: WebSocket | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private closed = false;
	private applicationReady = false;
	/** Connections in a row that closed before delivering a frame. */
	private silentCloses = 0;
	/** Connections in a row that closed without ever opening. */
	private unreachable = 0;
	private delay = 500;
	private readonly token: string;
	private readonly observer: Observer;
	/** The scope's routes, read once: a reconnect after the address moved to another workspace stays on this one. */
	private readonly liveRoute = scopedRoute(WORKSPACE_ROUTES.live);
	private readonly applicationRoute = scopedRoute(WORKSPACE_ROUTES.application);
	/** The workspace whose boards this connection shows: the page's workspace scope, else the first board's. */
	private workspaceId: string | undefined;
	constructor(token: string, observer: Observer) {
		this.token = token;
		this.observer = observer;
		const scope = pageScope();
		this.workspaceId = scope?.kind === "repo" ? scope.id : undefined;
	}

	/** False for a board of another workspace: a late message must never paint this page with another board. */
	private ownBoard(snapshot: Snapshot): boolean {
		const id: unknown = snapshot.workspaceId;
		if (typeof id !== "string") return true;
		this.workspaceId ??= id;
		return id === this.workspaceId;
	}
	/** This socket confirmed its application stream; a board alone cannot resume session controls. */
	get connected(): boolean {
		return !this.closed && this.applicationReady && this.socket?.readyState === WebSocket.OPEN;
	}

	open(): void {
		if (
			this.closed ||
			(this.socket && (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN))
		)
			return;
		clearTimeout(this.timer);
		this.applicationReady = false;
		const socket = new WebSocket(location.origin.replace(/^http/, "ws") + this.liveRoute);
		this.socket = socket;
		let retiring = false;
		let opened = false;
		const retire = (code?: number) => {
			if (socket !== this.socket || this.closed) return;
			retiring = true;
			this.applicationReady = false;
			socket.close(code);
		};
		// Includes a resync reply, which retires the socket after the server has answered.
		let answered = false;
		const received = (source: "application" | "workspace" | "profiler" | "board", boardAt?: number) => {
			const changed = !answered || (source === "application" && !this.applicationReady);
			answered = true;
			if (source === "application") this.applicationReady = true;
			this.delay = 500;
			// A board or profiler update cannot confirm the cached run on a new socket.
			if (this.stream.snapshot && !this.applicationReady) return;
			if (changed || boardAt !== undefined) this.observer.ready(boardAt);
		};
		socket.onopen = () => {
			if (socket !== this.socket || this.closed || retiring) return;
			opened = true;
			socket.send(
				JSON.stringify({
					token: this.token,
					protocolVersion: APPLICATION_PROTOCOL_VERSION,
					cursor: this.stream.cursor,
				}),
			);
		};
		socket.onmessage = (event) => {
			if (socket !== this.socket || this.closed || retiring) return;
			let message: unknown;
			try {
				message = JSON.parse(String(event.data));
			} catch {
				this.observer.status("Invalid server response. Reopen /web.");
				retire(1008);
				return;
			}
			if (!isRecord(message)) return;
			if (message.type === "daemon") {
				if (isRecord(message.data) && message.data.draining === true)
					this.observer.status("A newer Octocode is taking over. Reopen /web when this page stops updating.");
			} else if (message.type === "application") {
				const result = this.stream.accept(message.data);
				if (result === "resync") {
					answered = true;
					this.observer.status("Refreshing session state…");
					retire();
				} else if (result === "invalid") {
					this.observer.status("Incompatible session stream. Reopen /web.");
					retire(1008);
				} else if (result === "applied") {
					received("application");
					this.observer.application(this.stream, message.data as ApplicationFrame);
				} else if (result === "ignored") {
					// An unchanged replay acknowledges the retained cursor without another snapshot.
					const frame = message.data as ApplicationFrame;
					const cursor = this.stream.cursor;
					if (
						frame.type === "resumed" &&
						cursor?.sessionId === frame.cursor.sessionId &&
						cursor.epoch === frame.cursor.epoch
					)
						received("application");
				}
			} else if (
				message.type === "workspace" &&
				isRecord(message.data) &&
				typeof message.data.sessionId === "string" &&
				Array.isArray(message.data.events) &&
				Array.isArray(message.data.agents) &&
				Array.isArray(message.data.receipts) &&
				Array.isArray(message.data.traffic)
			) {
				received("workspace");
				this.observer.workspace(message.data as unknown as WorkspaceSnapshot);
			} else if (message.type === "profiler" && isProfileUpdate(message.data)) {
				received("profiler");
				this.observer.profiler(message.data);
			} else if (
				message.type === "snapshot" &&
				isRecord(message.data) &&
				Array.isArray(message.data.items) &&
				typeof message.data.generatedAt === "number"
			) {
				const board = message.data as unknown as Snapshot;
				if (this.ownBoard(board)) {
					received("board", board.generatedAt);
					this.observer.backlogs(board);
				}
			}
		};
		socket.onclose = (event) => {
			if (this.closed || socket !== this.socket) return;
			// A connection that delivered a frame resets the count; one closed before any frame adds to it.
			this.silentCloses = answered ? 0 : this.silentCloses + 1;
			this.unreachable = opened ? 0 : this.unreachable + 1;
			this.socket = undefined;
			this.applicationReady = false;
			if (this.unreachable >= UNREACHABLE_LIMIT) {
				this.observer.status("The workspace server is gone. Reopen the page with /web in a running terminal.");
				return;
			}
			this.observer.status(
				event.code === 1008
					? "Access or protocol expired — reopen /web. Showing last received state."
					: this.silentCloses >= SILENT_CLOSE_LIMIT
						? "The session keeps closing the connection before sending anything. Still retrying; run /web again in the terminal if this stays."
						: "Disconnected · reconnecting… If the session ended, open /web in a running terminal.",
			);
			if (event.code !== 1008) {
				this.timer = setTimeout(() => this.open(), this.delay);
				this.delay = Math.min(this.delay * 2, 10000);
			}
		};
		socket.onerror = () => retire();
	}

	async execute(command: ApplicationCommand): Promise<ApplicationReceipt> {
		if (this.closed) throw new Error("Connection closed. Reopen the workspace before sending.");
		if (!this.stream.snapshot || command.sessionId !== this.stream.snapshot.sessionId)
			throw new Error("Session changed. Reopen the command before sending.");
		const epoch = this.stream.cursor?.epoch;
		if (!epoch || !this.connected)
			throw new Error("Session state is refreshing. Wait for the connection before sending.");
		const result = await requestJson(this.applicationRoute, {
			method: "POST",
			headers: { ...bearer(this.token), "Content-Type": "application/json" },
			body: JSON.stringify(command),
		});
		if (this.closed || this.stream.snapshot?.sessionId !== command.sessionId || this.stream.cursor?.epoch !== epoch)
			throw new Error("Session changed while the request was pending. Check its original session for the outcome.");
		if (
			!isRecord(result) ||
			!isRecord(result.receipt) ||
			result.receipt.id !== command.id ||
			!["accepted", "completed", "failed"].includes(String(result.receipt.status)) ||
			(result.receipt.message !== undefined && typeof result.receipt.message !== "string")
		)
			throw new Error("Invalid command receipt");
		const receipt = result.receipt as unknown as ApplicationReceipt;
		this.stream.acceptReceipt(receipt);
		return this.stream.snapshot?.receipts.find((item) => item.id === receipt.id) ?? receipt;
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.timer);
		if (this.socket) {
			this.socket.onclose = null;
			this.socket.close();
			this.socket = undefined;
		}
	}
}
