import { Type, type Static } from "typebox";
import { StringEnum } from "./schema.ts";

/** Where a warning comes from; a page groups and filters by it. */
export const WARNING_SOURCES = [
	"settings",
	"skills",
	"prompts",
	"features",
	"themes",
	"mcp",
	"security",
	"crash",
	"context",
	"routing",
	"terminal",
	"notice",
] as const;
export type WarningSource = (typeof WARNING_SOURCES)[number];

export const WARNING_SEVERITIES = ["error", "warning", "info"] as const;
export type WarningSeverity = (typeof WARNING_SEVERITIES)[number];

/** How to act on a warning: a slash command to run, a link to open, or both. */
export const WarningFixSchema = Type.Object(
	{ command: Type.Optional(Type.String()), url: Type.Optional(Type.String()) },
	{ additionalProperties: false },
);

/**
 * One problem the user may need to act on. `id` is stable per cause (`mcp:browser`, `settings:ignored:<file>`):
 * reporting it again updates `lastSeen` and `count` instead of adding an entry.
 */
export const WarningEntrySchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		source: StringEnum(WARNING_SOURCES),
		severity: StringEnum(WARNING_SEVERITIES),
		title: Type.String(),
		detail: Type.Array(Type.String()),
		fix: Type.Optional(WarningFixSchema),
		firstSeen: Type.Number(),
		lastSeen: Type.Number(),
		count: Type.Integer({ minimum: 1 }),
		/** Set once the cause is gone; reporting the id again clears it. */
		resolved: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type WarningEntry = Static<typeof WarningEntrySchema>;
export type WarningFix = Static<typeof WarningFixSchema>;

/** What a reporter supplies; the registry adds `firstSeen`, `lastSeen` and `count`. */
export type WarningInput = Omit<WarningEntry, "firstSeen" | "lastSeen" | "count" | "resolved">;

/** `GET WORKSPACE_ROUTES.warnings`: every entry (resolved included) and a revision that grows with each change. */
export const WarningsSnapshotSchema = Type.Object(
	{ warnings: Type.Array(WarningEntrySchema), revision: Type.Integer({ minimum: 0 }) },
	{ additionalProperties: false },
);
export type WarningsSnapshot = Static<typeof WarningsSnapshotSchema>;

/**
 * The `kind` and id of the live activity that announces a change: its `data` is `{ revision }`, so a page that sees
 * the revision move reads the list again. The list itself is never put in the activity feed.
 */
export const WARNINGS_ACTIVITY_KIND = "warnings";
export const WARNINGS_ACTIVITY_ID = "warnings";

/** The revision a warnings activity carries, or undefined for any other activity. */
export function warningsRevision(activity: { kind: string; data?: unknown }): number | undefined {
	if (activity.kind !== WARNINGS_ACTIVITY_KIND) return undefined;
	const revision =
		typeof activity.data === "object" && activity.data !== null
			? (activity.data as { revision?: unknown }).revision
			: "";
	return typeof revision === "number" ? revision : undefined;
}
