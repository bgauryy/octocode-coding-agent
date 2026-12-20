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
const SECTION_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The hash a launch opens: an item ref opens that item's sheet (`#B12`), `settings` opens `#settings` (optionally `?section=<area>`), else a known view, else the board. */
export function launchHash(
	view: string | null | undefined,
	item: string | null | undefined,
	section?: string | null,
): string {
	if (item && ITEM_REF.test(item)) return `#${item}`;
	if (view === "settings") {
		return section && SECTION_ID.test(section) ? `#settings?section=${section}` : "#settings";
	}
	return view === "activity" || view === "backlog" || view === "warnings" ? `#${view}` : "#board";
}
