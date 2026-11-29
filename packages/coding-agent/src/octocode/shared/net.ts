/** `URL.hostname` spellings of this machine (IPv6 keeps its brackets there). */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Whether a `URL.hostname` names this machine. */
export const isLoopbackHostname = (hostname: string): boolean => LOOPBACK_HOSTNAMES.has(hostname);

/** Whether a socket's `remoteAddress` is this machine (IPv4 `127.x`, `::1` and their IPv4-mapped form). */
export const isLoopbackAddress = (address: string | undefined): boolean =>
	address !== undefined && (address === "::1" || /^(::ffff:)?127\./i.test(address));
