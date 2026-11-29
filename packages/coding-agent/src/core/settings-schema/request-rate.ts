import { Type } from "typebox";

/** The machine-wide request limit: off unless set (`model-runtime/request-rate.ts`). */
export const RequestRateSettingsProperties = {
	requestsPerMinuteShared: Type.Optional(
		Type.Integer({
			description:
				"Most model requests all sessions and processes on this machine send to one provider, model and credential together per minute. Takes the place of `requestsPerMinute` when set; 0 is off. A `requestsPerMinuteShared` on a provider or model in models.json wins.",
			minimum: 0,
		}),
	),
};
