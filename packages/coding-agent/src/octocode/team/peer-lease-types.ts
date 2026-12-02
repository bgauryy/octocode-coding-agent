import path from "node:path";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { leaseKey } from "./lease-key.ts";
import type { Lease } from "./model.ts";

export interface PeerBindSession {
	vendorSession: string;
	name: string;
	cwd: string;
}

/** An active lease of the package: `owner` is the holder's package session id, and `name` and `vendor` (`claude`, `codex`, `pi`...) say who that is. */
export interface PeerLease extends Lease {
	name: string;
	vendor: string;
}

export interface PeerLeaseOptions {
	/** This Octocode session's id: a package session bound to it (`vendorSession`) is this agent itself, whose leases never refuse its own edits. */
	self?: () => string | undefined;
	/** Shows a warning to the agent; false when it could not be shown yet (then the warning is offered again). */
	warn?: (text: string) => boolean;
	now?: () => number;
	/** The package's registry folder of non-default databases (`peer-registry.ts`); without it only the default database is read. */
	registry?: string;
	/** Whether `bindSession` may register this Octocode session in an existing `communication.sqlite` (default true). */
	autoBind?: boolean | (() => boolean | undefined);
}

/** The key of an absolute, symlink-resolved path: its components below the filesystem root, as the package keys them. */
export function absoluteKey(file: string): string {
	const absolute = canonicalPath(file);
	return leaseKey(absolute.slice(path.parse(absolute).root.length).split(path.sep));
}
