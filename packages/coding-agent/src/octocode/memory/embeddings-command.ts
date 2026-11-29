import { recallVectors } from "../../../../db/src/api.ts";
import type { CommandContext } from "../../core/features/index.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { workspaceDb } from "../../storage/workspace-database.ts";
import { activeEmbedderModel } from "../history/vectors/embedder.ts";
import { vectorSettings } from "../history/vectors/settings.ts";
import { lastFailure, lastProgress, MODEL_MB, modelCached, UNSUPPORTED } from "../history/vectors/status.ts";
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
	return [
		`Embeddings: ${settings.enabled ? "on" : "off"} (memory.embeddings)`,
		failure?.startsWith(UNSUPPORTED)
			? `Runtime: ${failure}`
			: "Runtime: installed with Octocode (@huggingface/transformers, runs locally)",
		`Model: ${settings.model} (${MODEL_MB} MB, ${cached ? "downloaded" : "not downloaded yet"})`,
		`Vectors in this workspace: ${vectors}`,
		progress
			? `Backfill: ${progress.embedded} embedded, ${progress.pending} pending (last pass ${new Date(progress.at).toLocaleTimeString()})`
			: "Backfill: not started",
		`Last failure: ${failure ?? "none"}`,
		settings.enabled
			? "Turn off: /settings set memory.embeddings false. Recall uses word search whenever vectors are missing."
			: "Recall uses word search only. Turn on: /settings set memory.embeddings true",
	].join("\n");
}

/** `/memory embeddings [status]`. */
export function embeddingsCommand(rest: string, ctx: CommandContext): void {
	if (rest !== "" && rest !== "status") return say(ctx, "Usage: /memory embeddings [status]", "warning");
	say(ctx, embeddingsStatus(ctx.cwd), "info");
}
