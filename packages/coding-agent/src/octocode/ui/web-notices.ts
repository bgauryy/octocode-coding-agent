import { createHash } from "node:crypto";
import { APPLICATION_NOTICE_MODEL_STALL } from "@octocodeai/octocode-contracts";
import { getApplicationPortForSession, getWarningRegistry } from "../../core/application/index.ts";
import { modelWaitText } from "../../core/agent-session/model-wait.ts";
import type { FeatureContext, FeatureSetup } from "../../core/features/index.ts";
import { publishUserNotice } from "../shared/user-notice.ts";

const portOf = (ctx: FeatureContext) => getApplicationPortForSession(ctx.sessionManager.getSessionId());

/**
 * A warning or error notice is also an entry of the warnings registry (source `notice`), so `/warnings` and the web
 * page list it after the toast is gone; the registry is the process's, so a notice sent before any port exists is kept.
 * The same text again counts once more instead of adding an entry.
 */
function recordNotice(message: string, level: "warning" | "error"): void {
	const [title = "", ...detail] = message.split("\n").filter((line) => line.trim());
	getWarningRegistry().report({
		id: `notice:${level}:${createHash("sha1").update(message).digest("hex").slice(0, 12)}`,
		source: "notice",
		severity: level,
		title: title.slice(0, 300),
		detail,
	});
}

/**
 * Notices for the web view and the user's scripts:
 * - each notice the session's UI shows (`ui_notice`) goes to the session's application port as a live activity, so the
 *   browser lists and toasts what the terminal said (the port drops an identical notice sent just before); a warning
 *   or error also joins the warnings registry;
 * - a model request that went quiet (`model_stall`, once per request) is announced as `model_stalled` (the Notification
 *   hooks) and listed in the web view, whose status line shows the quiet only while it lasts. The terminal and RPC
 *   clients show the quiet from `model_wait` themselves.
 */
export function registerWebNotices(api: FeatureSetup): void {
	api.bus.on("ui_notice", async (event, ctx) => {
		if (!event.reported && (event.level === "warning" || event.level === "error"))
			recordNotice(event.message, event.level);
		portOf(ctx)?.publishNotice(event.message, event.level);
	});
	api.bus.on("model_stall", async (event, ctx) => {
		const model = ctx.model ? ` (${ctx.model.provider}/${ctx.model.id})` : "";
		const message = `${modelWaitText(event.idleMs)}${model}`;
		publishUserNotice(api.channels, { type: "model_stalled", title: "Octocode: model not answering", message });
		recordNotice(message, "warning");
		portOf(ctx)?.publishNotice(message, "warning", APPLICATION_NOTICE_MODEL_STALL);
	});
}
