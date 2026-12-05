import { Type } from "typebox";
import { SETTINGS_DEFAULTS } from "../settings-defaults.ts";

/** The `team` settings (`octocode/team/peer-leases.ts` and `octocode/team/session.ts`). */
export const TeamSettingsSchema = Type.Object(
	{
		autoBindPeerStore: Type.Optional(
			Type.Boolean({
				description:
					"Register interactive Octocode sessions in an existing agents-communication database (`communication.sqlite`) with `vendorSession` set to this session's id so external peers recognise Octocode's leases without a manual bind. Off: read peer leases only and warn when unbound.",
				default: SETTINGS_DEFAULTS.team.autoBindPeerStore,
			}),
		),
		changeNotices: Type.Optional(
			Type.Boolean({
				description:
					"Tell an agent, in one line at its next step, when a path it reserved or a path of an item it holds is changed by another agent, the user or another process, and fire the `PathChanged` hook. At most once per file a minute; its own edits never count. Off: nothing is watched.",
				default: SETTINGS_DEFAULTS.team.changeNotices,
			}),
		),
		relatedChangeNotices: Type.Optional(
			Type.Boolean({
				description:
					"With `team.changeNotices`, also tell changes beside a held file (same folder) and in the files it imports or that import it, in one lower-priority line. Off: only held paths.",
				default: SETTINGS_DEFAULTS.team.relatedChangeNotices,
			}),
		),
	},
	{ additionalProperties: false },
);
