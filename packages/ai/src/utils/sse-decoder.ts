/**
 * The seam where `text/event-stream` framing is decoded. The app registers the Rust decoder at startup
 * (`core/rust-core/model-planner.ts`); `packages/ai` imports neither the app nor the addon. A stream read while no
 * decoder is registered fails with `SseDecoderMissingError`: there is no TypeScript decoder to fall back to.
 */

/** One dispatched event. */
export interface DecodedSseEvent {
	event?: string | null;
	data: string;
	id?: string | null;
	retry?: number | null;
}

/** One stream's decoder: `push` takes a network chunk and returns the events it completed; `finish` flushes the rest. */
export interface SseDecoder {
	/** Throws when the unfinished event holds more than 16 MiB. */
	push(chunk: Uint8Array): DecodedSseEvent[];
	/** The events an unterminated final frame holds, once the stream ended. */
	finish(): DecodedSseEvent[];
}

export type SseDecoderFactory = () => SseDecoder;

export class SseDecoderMissingError extends Error {
	constructor() {
		super(
			"No SSE decoder is registered. The app registers the Rust decoder at startup (the addon is built with `yarn build:rust`); a program that uses packages/ai alone calls setSseDecoderFactory first.",
		);
		this.name = "SseDecoderMissingError";
	}
}

// Shared through the global registry so a second copy of this module (source and bundle) sees the same factory.
const SLOT = Symbol.for("octocode.ai.sseDecoderFactory");
const slots = globalThis as unknown as { [SLOT]?: SseDecoderFactory };

/** Registers the decoder every SSE reader uses; `undefined` removes it. */
export function setSseDecoderFactory(factory: SseDecoderFactory | undefined): void {
	slots[SLOT] = factory;
}

export function createSseDecoder(): SseDecoder {
	const factory = slots[SLOT];
	if (!factory) throw new SseDecoderMissingError();
	return factory();
}
