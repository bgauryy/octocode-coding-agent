import { secretAwareAddon } from "./session-manager/codec.ts";

/**
 * Redacts text that arrives in pieces and releases only what later pieces cannot change: text up to the last
 * whitespace, unless a credential could continue across it (inside a private key block, or after `token =` or
 * `Bearer`). The held rest waits for the next piece. The released pieces joined equal the redaction of the whole text.
 * The rules and the credential values this process registered are the Rust redaction's; this holds only the pending text.
 */
export class SecretStream {
	private pending = "";
	private readonly limit: number;

	/** `limit` bounds the held text; past it `push` returns undefined and the caller must stop streaming pieces. */
	constructor(limit = 4096) {
		this.limit = limit;
	}

	/** Characters received but not yet released. */
	get held(): number {
		return this.pending.length;
	}

	/** The redacted text this piece makes stable (often empty), or undefined once the held text passes the limit. */
	push(piece: string): string | undefined {
		const step = secretAwareAddon().secretStreamPush(this.pending, piece, this.limit);
		this.pending = step.pending;
		return step.released ?? undefined;
	}

	/** The rest, redacted, when no more text follows. */
	flush(): string {
		const rest = secretAwareAddon().secretStreamFlush(this.pending);
		this.pending = "";
		return rest;
	}
}
