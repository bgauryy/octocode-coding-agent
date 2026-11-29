import { type BuiltinProvider, getBuiltinModels } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";

/**
 * What a test needs from a provider's model. Tests name the provider and the behavior they exercise, not a model id: the
 * catalog follows models.dev, so ids come and go while the provider's rules stay.
 */
export interface ModelSpec<TApi extends Api = Api> {
	api?: TApi;
	/** A family token in the id, such as `kimi` for Moonshot models. */
	family?: string;
	/** A route prefix in the id, such as `workers-ai/` on Cloudflare AI Gateway. */
	prefix?: string;
	reasoning?: boolean;
	image?: boolean;
	where?: (model: Model<Api>) => boolean;
}

/** The first model (by id) of `provider` that meets `spec`; throws with the provider's ids when none does. */
export function providerModel<TProvider extends BuiltinProvider, TApi extends Api = Api>(
	provider: TProvider,
	spec: ModelSpec<TApi> = {},
): Model<TApi> {
	const models = [...(getBuiltinModels(provider) as Model<Api>[])].sort((a, b) => a.id.localeCompare(b.id));
	const found = models.find(
		(model) =>
			(spec.api === undefined || model.api === spec.api) &&
			(spec.family === undefined || model.id.toLowerCase().includes(spec.family.toLowerCase())) &&
			(spec.prefix === undefined || model.id.startsWith(spec.prefix)) &&
			(spec.reasoning === undefined || model.reasoning === spec.reasoning) &&
			(spec.image === undefined || model.input.includes("image") === spec.image) &&
			(spec.where === undefined || spec.where(model)),
	);
	if (!found) {
		throw new Error(
			`No ${provider} model meets ${JSON.stringify({ ...spec, where: spec.where ? "<fn>" : undefined })}; it lists ${models.map((model) => model.id).join(", ")}`,
		);
	}
	return found as Model<TApi>;
}
