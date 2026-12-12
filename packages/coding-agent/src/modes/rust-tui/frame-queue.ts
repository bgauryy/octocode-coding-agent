import type { TerminalClientFrame } from "@octocodeai/octocode-contracts";

const QUEUED_FRAMES = 256;
const QUEUED_CHARS = 4 * 1024 * 1024;
const sizes = new WeakMap<TerminalClientFrame, number>();

/** The input line's size, retained without serializing its parsed tree a second time. */
export const clientFrameChars = (frame: TerminalClientFrame): number =>
	sizes.get(frame) ?? JSON.stringify(frame).length;

/** One consumer, bounded by count and string storage. One protocol-sized line may cross the storage threshold. */
export class FrameQueue implements AsyncIterable<TerminalClientFrame> {
	private readonly items: Array<{ frame: TerminalClientFrame; chars: number }> = [];
	private chars = 0;
	private waiter:
		| { resolve(result: IteratorResult<TerminalClientFrame>): void; reject(error: Error): void }
		| undefined;
	private ended = false;
	private failure: Error | undefined;
	private consumer: symbol | undefined;
	private readonly readMore: () => void;

	constructor(readMore: () => void) {
		this.readMore = readMore;
	}

	get full(): boolean {
		return this.ended || this.items.length >= QUEUED_FRAMES || this.chars >= QUEUED_CHARS;
	}

	push(frame: TerminalClientFrame, chars: number): void {
		if (this.ended) return;
		sizes.set(frame, chars);
		if (this.waiter) {
			const waiter = this.waiter;
			this.waiter = undefined;
			waiter.resolve({ value: frame, done: false });
		} else {
			this.items.push({ frame, chars });
			this.chars += chars;
		}
	}

	end(error?: Error): void {
		if (this.ended) return;
		this.ended = true;
		this.failure = this.waiter ? undefined : error;
		const waiter = this.waiter;
		this.waiter = undefined;
		if (waiter) {
			if (error) waiter.reject(error);
			else waiter.resolve({ value: undefined, done: true });
		}
	}

	release(): void {
		this.consumer = undefined;
		const waiter = this.waiter;
		this.waiter = undefined;
		waiter?.resolve({ value: undefined, done: true });
	}

	[Symbol.asyncIterator](): AsyncIterator<TerminalClientFrame> {
		if (this.consumer) throw new Error("The terminal client's frames have one consumer");
		// release() hands queued input to the next reader, even between two calls to next().
		const owner = Symbol();
		this.consumer = owner;
		return {
			next: () => {
				if (this.consumer !== owner) return Promise.resolve({ value: undefined, done: true });
				if (this.waiter) return Promise.reject(new Error("A terminal frame read is already pending"));
				const item = this.items.shift();
				if (item) {
					this.chars -= item.chars;
					this.readMore();
					return Promise.resolve({ value: item.frame, done: false });
				}
				if (this.ended) {
					if (this.failure) {
						const failure = this.failure;
						this.failure = undefined;
						return Promise.reject(failure);
					}
					return Promise.resolve({ value: undefined, done: true });
				}
				// A synchronous refill may deliver a frame or reach EOF before readMore returns.
				return new Promise((resolve, reject) => {
					this.waiter = { resolve, reject };
					try {
						this.readMore();
					} catch (error) {
						this.waiter = undefined;
						reject(error);
					}
				});
			},
			return: () => {
				if (this.consumer !== owner) return Promise.resolve({ value: undefined, done: true });
				this.items.length = 0;
				this.chars = 0;
				this.end();
				return Promise.resolve({ value: undefined, done: true });
			},
		};
	}
}
