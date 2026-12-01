import { Type, type Static } from "typebox";

/** `GET /api/access`: the actions available to this browser link. */
export const DaemonAccessSchema = Type.Object(
	{ writable: Type.Boolean(), terminalCommands: Type.Optional(Type.Boolean()) },
	{ additionalProperties: false },
);
export type DaemonAccess = Static<typeof DaemonAccessSchema>;

/** The session-storage key under which a page keeps the token its launch handed it. */
export const LAUNCH_ACCESS_KEY = "backlog-access";

const ITEM_REF = /^B\d{1,9}$/;

/** The hash a launch opens: an item ref opens that item's sheet (`#B12`), else a known view, else the board. */
export function launchHash(view: string | null | undefined, item: string | null | undefined): string {
	if (item && ITEM_REF.test(item)) return `#${item}`;
	return view === "activity" || view === "backlog" || view === "warnings" ? `#${view}` : "#board";
}
