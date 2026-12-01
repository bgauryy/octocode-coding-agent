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
	},
	{ additionalProperties: false },
);
