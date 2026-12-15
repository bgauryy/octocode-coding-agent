import { Type, type Static } from "typebox";
import { ApplicationAssetSchema } from "./content.ts";
import { isRecord } from "./guards.ts";

/** Portable session notices. Persisted entries and live-only notifications have distinct provenance. */
export const ApplicationActivitySchema = Type.Object({
	id: Type.String(),
	kind: Type.String(),
	at: Type.Number(),
	text: Type.String({ maxLength: 4000 }),
	source: Type.Union([Type.Literal("session"), Type.Literal("live")]),
	entryId: Type.Optional(Type.String()),
	data: Type.Optional(Type.Unknown()),
	full: Type.Optional(ApplicationAssetSchema),
	/** Full activity text when both the text and the structured details exceed their previews. */
	fullText: Type.Optional(ApplicationAssetSchema),
	/** Set when the activity reports a failure; absent otherwise, so older clients still read it as neutral. */
	outcome: Type.Optional(Type.Literal("failed")),
});
export type ApplicationActivity = Static<typeof ApplicationActivitySchema>;

/** Display fields of an `octocode-turn` entry that cross the session-activity boundary. */
export const TURN_ACTIVITY_KEYS = [
	"ms",
	"waitedMs",
	"tools",
	"agents",
	"cost",
	"unpriced",
	"cache",
	"dropped",
	"open",
	"state",
	"files",
	"costText",
] as const;

const positiveInt = (value: unknown): number =>
	typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;

const touchedCount = (value: unknown): number => (Array.isArray(value) ? value.length : positiveInt(value));

/**
 * One turn's file-touch summary (`octocode-turn` `files`): `src/a.ts (+3 -1)` for one changed file with a path,
 * `3 files (+9 -2)` for more (or one without a path), and `undefined` when nothing changed.
 */
export function formatTurnFilesSummary(files: unknown, sanitize?: (value: string) => string): string | undefined {
	if (!isRecord(files)) return undefined;
	const total = touchedCount(files.added) + touchedCount(files.modified) + touchedCount(files.deleted);
	if (total === 0) return undefined;
	const only = isRecord(files.only) ? files.only : undefined;
	const rawPath = only && typeof only.path === "string" ? only.path : "";
	const onlyPath = rawPath ? (sanitize ? sanitize(rawPath) : rawPath) : "";
	if (total === 1 && only && onlyPath) return `${onlyPath} (+${positiveInt(only.plus)} -${positiveInt(only.minus)})`;
	return `${total} file${total === 1 ? "" : "s"} (+${positiveInt(files.plus)} -${positiveInt(files.minus)})`;
}
