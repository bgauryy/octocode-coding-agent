import { ModelPlannerMissingError } from "../../model-planner.ts";
import type { Api, Model } from "../../types.ts";
import { AssistantMessageEventStream } from "../../utils/event-stream.ts";
import { failStreamTask } from "../lazy.ts";

/**
 * Builds a request whose adapter plans before it streams. A missing model planner then ends the stream in an error
 * event that names it (nothing is sent), as an Anthropic request does, instead of throwing out of the call; every
 * other error is thrown as before.
 */
export function streamWithPlanner(
	model: Model<Api>,
	signal: AbortSignal | undefined,
	build: () => AssistantMessageEventStream,
): AssistantMessageEventStream {
	try {
		return build();
	} catch (error) {
		if (!(error instanceof ModelPlannerMissingError)) throw error;
		const events = new AssistantMessageEventStream();
		failStreamTask(events, model, error, signal);
		return events;
	}
}
