import type { Stats } from "node:fs";
import type { IncomingMessage } from "node:http";

/**
 * What a file list was built from, gathered with `stat` alone: the files counted, their total size and the newest
 * modification time among the files and the folders walked (a rename or removal moves its folder's time).
 */
export class ListStamp {
	private files = 0;
	private bytes = 0;
	private newest = 0;

	file(stat: Stats): void {
		this.files++;
		this.bytes += stat.size;
		this.folder(stat);
	}

	folder(stat: Stats): void {
		this.newest = Math.max(this.newest, stat.mtimeMs);
	}

	/** A weak ETag: equal lists may differ in bytes (redaction, ordering ties), never in what they describe. */
	etag(...variant: string[]): string {
		const parts = [this.files, this.bytes, Math.round(this.newest * 1000)].map((part) => part.toString(36));
		return `W/"${[...parts, ...variant].join("-")}"`;
	}
}

/** Whether the request's `If-None-Match` names `etag` (weak comparison, as a list GET allows) or is `*`. */
export function notModified(req: IncomingMessage, etag: string): boolean {
	const header = req.headers["if-none-match"];
	if (typeof header !== "string") return false;
	const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
	return header.split(",").some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));
}
