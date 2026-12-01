import { clip } from "@octocodeai/octocode-common/clip";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";

/** One-line redacted preview of a passage or entry, safe for worker threads without terminal UI dependencies. */
export const oneLine = (text: string): string => clip(redactSecrets(text.replace(/\s+/g, " ").trim()), 300);

/** The key an entry has in every store: a transcript entry and an archive passage of the same message share it. */
export const entryKey = (sessionId: string, entryId: string): string => `entry:${sessionId}/${entryId}`;
