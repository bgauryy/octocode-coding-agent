import { Type } from "typebox";
import { CachePreferenceProperties } from "../cache-preferences-schema.ts";

/** Fields every model entry and model override can set besides its limits and prices. */
export const ModelFlagProperties = {
	...CachePreferenceProperties,
	tools: Type.Optional(
		Type.Boolean({
			description:
				"Set false for a model without tool calling (some local models). Agent turns then refuse it with an explanation instead of sending tool definitions the server rejects.",
		}),
	),
};
