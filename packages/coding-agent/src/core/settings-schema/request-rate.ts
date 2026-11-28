import { Type } from "typebox";

/** The machine-wide request limit: off unless set (`model-runtime/shared-request-rate.ts`). */
export const RequestRateSettingsProperties = {
	requestsPerMinuteShared: Type.Optional(
		Type.Integer({
			description:
				"Most model requests all sessions and processes on this machine send to one provider together per minute (one sliding 60-second window). Off unless set; 0 is off too. The per-session `requestsPerMinute` still applies. A `requestsPerMinuteShared` on a provider or model in models.json wins.",
			minimum: 0,
		}),
	),
};
