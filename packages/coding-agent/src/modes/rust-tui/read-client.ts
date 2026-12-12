import type { Duplex } from "node:stream";

interface Reader {
	closed(): boolean;
	full(): boolean;
	accept(line: string): void;
	close(error?: Error): void;
}

/** Pull only while the frame queue has room. Large lines are joined once; bursts yield to input and cancellation. */
export function readClient(channel: Duplex, reader: Reader, maxChars: number): () => void {
	let pieces: string[] = [];
	let pending = 0;
	let chunk = "";
	let offset = 0;
	let ended = false;
	let pumping = false;
	let scheduled: NodeJS.Immediate | undefined;
	const finish = () => {
		const rest = pieces.join("").trim();
		pieces = [];
		pending = 0;
		if (rest && !reader.closed()) reader.accept(rest);
		reader.close();
	};
	const pump = () => {
		if (pumping || scheduled || reader.closed()) return;
		pumping = true;
		try {
			for (let lines = 0; lines < 128 && !reader.full() && !reader.closed();) {
				if (offset >= chunk.length) {
					chunk = (channel.read() as string | null) ?? "";
					offset = 0;
					if (!chunk) {
						if (ended) finish();
						return;
					}
				}
				const newline = chunk.indexOf("\n", offset);
				const end = newline < 0 ? chunk.length : newline;
				if (pending + end - offset > maxChars) {
					reader.close(new Error(`A terminal client line exceeds ${maxChars} characters`));
					return;
				}
				const part = chunk.slice(offset, end);
				offset = newline < 0 ? end : end + 1;
				if (newline < 0) {
					pieces.push(part);
					pending += part.length;
					continue;
				}
				// Most lines are wholly in this chunk. Only fragmented input needs joining.
				let line = part;
				if (pieces.length) {
					pieces.push(part);
					line = pieces.join("");
					pieces = [];
					pending = 0;
				}
				line = line.trim();
				if (line) reader.accept(line);
				lines++;
			}
			if (!reader.full() && !reader.closed()) request();
		} finally {
			pumping = false;
		}
	};
	const request = () => {
		if (scheduled || reader.closed()) return;
		scheduled = setImmediate(() => {
			scheduled = undefined;
			pump();
		});
	};
	channel.pause();
	channel.setEncoding("utf8");
	channel.on("readable", pump);
	channel.once("end", () => {
		ended = true;
		pump();
	});
	channel.once("close", () => {
		// Auto-destroy can emit close before a yielded pump finishes a clean EOF.
		// Keep its unread suffix and the existing queue limit. A broken channel still closes immediately.
		if (ended && !reader.closed()) {
			pump();
			return;
		}
		clearImmediate(scheduled);
		pieces = [];
		chunk = "";
		reader.close();
	});
	return request;
}
