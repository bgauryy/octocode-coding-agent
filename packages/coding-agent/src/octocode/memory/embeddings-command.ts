import { recallVectors } from "../../../../db/src/api.ts";
import type { CommandContext } from "../../core/features/index.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { workspaceDb } from "../../storage/workspace-database.ts";
import { activeEmbedderModel } from "../history/vectors/embedder.ts";
import { vectorSettings } from "../history/vectors/settings.ts";
import { EMBEDDING_MODELS, modelMb } from "../history/vectors/models.ts";
import { lastFailure, lastProgress, modelCached, UNSUPPORTED } from "../history/vectors/status.ts";
import { say } from "../shared/commands.ts";

/** The lines `/memory embeddings` prints: whether semantic recall runs, with what, how far it is and what last failed. */
export function embeddingsStatus(cwd: string): string {
	const settings = vectorSettings();
	const failure = lastFailure();
	const progress = lastProgress();
	const vectors = settings.enabled
		? recallVectors.count(sharedAgentDb().mirror.db, workspaceDb(cwd).workspace.id, activeEmbedderModel(settings))
		: 0;
	const cached = modelCached(settings.model);
	const mb = modelMb(settings.model);
	return [
		`Embeddings: ${settings.enabled ? "on" : "off"} (memory.embeddings)`,
		failure?.startsWith(UNSUPPORTED)
			? `Runtime: ${failure}`
			: "Runtime: installed with Octocode (@huggingface/transformers, runs locally)",
		`Model: ${settings.model} (${mb === undefined ? "" : `${mb} MB, `}${cached ? "downloaded" : "not downloaded yet"})`,
		`Vectors in this workspace: ${vectors}`,
		progress
			? `Backfill: ${progress.embedded} embedded, ${progress.pending} pending (last pass ${new Date(progress.at).toLocaleTimeString()})`
			: "Backfill: not started",
		`Last failure: ${failure ?? "none"}`,
		settings.enabled
			? "Turn off: /settings set memory.embeddings false. Recall uses word search whenever vectors are missing."
			: "Recall uses word search only. Turn on: /settings set memory.embeddings true",
		`Switch model: /settings set memory.embeddingModel <id>; recommended ones: /memory embeddings models`,
	].join("\n");
}

/** The lines `/memory embeddings models` prints: the recommended models, the one in use marked. */
export function embeddingModelsList(): string {
	const current = vectorSettings().model;
	const width = Math.max(...EMBEDDING_MODELS.map((model) => model.id.length));
	return [
		"Embedding models. Switch with /settings set memory.embeddingModel <id>; everything re-embeds in the background.",
		...EMBEDDING_MODELS.map(
			(model) =>
				`${model.id === current ? "*" : " "} ${model.id.padEnd(width)}  ${`${model.mb} MB`.padStart(6)}  ${model.languages}: ${model.use}${model.id === current ? " (in use)" : ""}`,
		),
		...(EMBEDDING_MODELS.some((model) => model.id === current) ? [] : [`In use: ${current} (not in this list)`]),
	].join("\n");
}

/** `/memory embeddings [status|models]`. */
export function embeddingsCommand(rest: string, ctx: CommandContext): void {
	if (rest === "models") return say(ctx, embeddingModelsList(), "info");
	if (rest !== "" && rest !== "status") return say(ctx, "Usage: /memory embeddings [status|models]", "warning");
	say(ctx, embeddingsStatus(ctx.cwd), "info");
}
