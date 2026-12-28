import type { CommandContext } from "../../core/features/index.ts";
import { type Subcommands, say, wordCompletions } from "../shared/commands.ts";
import { confirmAction, drawsPages, type PageRow, type PageSection, showCommandPage } from "../shared/page.ts";
import {
	approveAll,
	checkTable,
	decideOne,
	findReview,
	listText,
	parseKinds,
	refreshed,
	SECURITY_VERBS,
	SecurityCommandError,
} from "./actions.ts";
import { isWithheld, knownReviews } from "./registry.ts";
import { renderReport, sortReviews } from "./report.ts";
import { visible } from "./visible.ts";
import { badge, type Review } from "./types.ts";

/**
 * `/security`: what the feature guard found this session, each item's report, and the user's decisions. Decisions
 * made in one visit share one reload when the page closes, so the tool list and the prompt cache change once.
 */

const USAGE =
	"Usage: /security [list [text]|show <id>|check|approve <id>|approve --all [--kind hooks,mcp,skills]|deny <id>|forget <id>]\n" +
	"Bare /security opens the interactive page: Scan all, Approve all waiting, or Enter on an item to review it.";

const enforced = (review: Review) => isWithheld(review) || review.word === "approved";

const rowOf = (review: Review): PageRow => ({
	id: review.item.id,
	name: visible(review.item.label),
	detail: `${review.item.kind === "mcp" ? "MCP server" : review.item.kind} · ${visible(review.item.path)}`,
	badge: badge(review),
	tone: review.word === "approved" ? "success" : review.word === "denied" ? "muted" : "warning",
});

function sections(reviews: readonly Review[]): PageSection[] {
	const sorted = sortReviews(reviews);
	return (["not checked", "approved", "denied"] as const).flatMap((word) => {
		const rows = sorted.filter((review) => review.word === word).map(rowOf);
		return rows.length ? [{ heading: `${word[0]?.toUpperCase()}${word.slice(1)}`, rows }] : [];
	});
}

/** One report page; resolves with the decision taken, or undefined for back. */
async function reviewPage(ctx: CommandContext, review: Review): Promise<"approve" | "deny" | undefined> {
	const grants = review.item.grants.join("; ");
	const choice = await showCommandPage(ctx.ui, {
		title: `Security · ${visible(review.item.label)}`,
		facts: [
			{ label: "Rating", value: review.rating },
			{ label: "State", value: badge(review) },
		],
		notes: [
			...renderReport(review).split("\n"),
			"",
			review.word === "approved"
				? "Already approved: it loads. Deny to turn it off, or close to keep it."
				: review.word === "denied"
					? "Denied: it stays off. Approve to load it, or close to keep it off."
					: `Approve loads it with: ${grants}. Deny keeps it off.`,
		],
		sections: [
			{
				heading: "Decide",
				rows: [
					...(review.item.unreadable
						? []
						: [
								{
									id: "approve",
									name: review.word === "approved" ? "Re-approve this exact content" : "Approve and load",
									detail: review.rating === "CRITICAL" ? "Critical: confirm required" : undefined,
									keys: { a: "approve", d: "deny" },
								},
							]),
					{ id: "deny", name: "Deny (keep off)", keys: { d: "deny" } },
				],
			},
		],
		nested: true,
	});
	if (!choice) return undefined;
	const verb = choice.key === "a" ? "approve" : choice.key === "d" ? "deny" : choice.id;
	if (verb !== "approve" && verb !== "deny") return undefined;
	if (verb === "approve" && (review.rating === "HIGH" || review.rating === "CRITICAL")) {
		const select = (title: string, options: string[]) => ctx.ui.select(title, options);
		if (!(await confirmAction(select, `Approve ${review.item.id} (${review.rating})? It gets: ${grants}`, ["Approve"])))
			return undefined;
	}
	return verb;
}

/** The action rows at the top of the list page: bulk operations the user can pick without typing a verb. */
function actionRows(reviews: readonly Review[]): PageRow[] {
	const waiting = reviews.filter((review) => review.word !== "approved");
	const approvable = waiting.filter((review) => review.rating !== "CRITICAL" && !review.item.unreadable);
	return [
		{
			id: "@scan",
			name: "Scan all",
			detail: waiting.length
				? `show findings for ${waiting.length} waiting item${waiting.length === 1 ? "" : "s"}, worst first`
				: "every item is approved",
			badge: waiting.length ? `${waiting.length} waiting` : "clear",
			tone: waiting.length ? "warning" : "success",
		},
		{
			id: "@approve-all",
			name: "Approve all waiting",
			detail: approvable.length
				? `approve ${approvable.length} item${approvable.length === 1 ? "" : "s"} at current content${
						approvable.length < waiting.length ? ` · ${waiting.length - approvable.length} need individual review` : ""
					}`
				: "nothing to approve",
			badge: approvable.length ? `${approvable.length} ready` : "—",
			tone: approvable.length ? "warning" : "muted",
		},
	];
}

/** The terminal page: the list, then a report per row; returns whether a decision changed what loads. */
async function page(ctx: CommandContext): Promise<boolean> {
	let changed = false;
	let current: string | undefined;
	for (;;) {
		const reviews = refreshed(knownReviews());
		const waiting = reviews.filter((review) => review.word !== "approved").length;
		const notChecked = reviews.filter((review) => review.word === "not checked").length;
		const approved = reviews.filter((review) => review.word === "approved").length;
		const denied = reviews.filter((review) => review.word === "denied").length;
		const flowNote = waiting
			? `${waiting} item${waiting === 1 ? "" : "s"} not loading. Approve to load, deny to keep off. Decisions apply when you close this page.`
			: changed
				? "All items approved. Close to reload with your decisions."
				: "Everything found is approved and loads.";
		const choice = await showCommandPage(ctx.ui, {
			title: "Security",
			facts: [
				{ label: "Not checked", value: String(notChecked) },
				{ label: "Approved", value: String(approved) },
				{ label: "Denied", value: String(denied) },
			],
			notes: [
				flowNote,
				...(changed ? ["You changed decisions this visit: closing reloads hooks, MCP servers and skills once."] : []),
			],
			sections: [{ heading: "Actions", rows: actionRows(reviews) }, ...sections(reviews)],
			...(current ? { initialId: current } : {}),
			enter: "review",
		});
		if (!choice) return changed;
		current = choice.id;

		if (choice.id === "@scan") {
			await showCommandPage(ctx.ui, {
				title: "Security · Scan all",
				notes: checkTable(reviews).split("\n"),
				sections: [],
				nested: true,
			});
			continue;
		}
		if (choice.id === "@approve-all") {
			const waitingReviews = sortReviews(reviews).filter((review) => review.word !== "approved");
			const approvable = waitingReviews.filter((review) => review.rating !== "CRITICAL" && !review.item.unreadable);
			if (approvable.length === 0) {
				say(ctx, "Nothing to approve: every waiting item is Critical or was not read in full. Open it by its id.");
				continue;
			}
			const select = (title: string, options: string[]) => ctx.ui.select(title, options);
			const skipped = waitingReviews.length - approvable.length;
			const confirmed = await confirmAction(
				select,
				`Approve ${approvable.length} item${approvable.length === 1 ? "" : "s"} at current content?${
					skipped ? ` ${skipped} Critical/unreadable item${skipped === 1 ? "" : "s"} stay waiting.` : ""
				} They load when you close this page.`,
				["Approve all"],
			);
			if (!confirmed) continue;
			const { lines, approved: count } = await approveAll(reviews, parseKinds(undefined), "page");
			say(ctx, lines.join("\n"));
			if (count > 0) {
				changed = true;
				say(ctx, `${count} item${count === 1 ? "" : "s"} approved. Close this page to reload and load them.`);
			}
			continue;
		}

		const review = reviews.find((entry) => entry.item.id === choice.id);
		if (!review) continue;
		const verb = await reviewPage(ctx, review);
		if (!verb) continue;
		say(ctx, await decideOne(review, verb, "page"));
		const nowChanged = (verb === "approve") !== (review.word === "approved");
		changed ||= nowChanged;
		if (nowChanged) {
			say(
				ctx,
				verb === "approve"
					? `${visible(review.item.label)} will load when you close this page.`
					: `${visible(review.item.label)} stays off. Close to apply.`,
			);
		}
	}
}

/** Runs one text verb; returns whether a decision changed what loads. */
async function runVerb(ctx: CommandContext, sub: string, words: string[]): Promise<boolean> {
	const reviews = refreshed(knownReviews());
	if (sub === "list" || sub === "check" || sub === "scan") {
		say(ctx, sub === "list" ? listText(reviews, enforced, words.join(" ") || undefined) : checkTable(reviews));
		return false;
	}
	if (sub === "approve" && words[0] === "--all") {
		const kindAt = words.indexOf("--kind");
		const { lines, approved } = await approveAll(
			reviews,
			parseKinds(kindAt >= 0 ? words[kindAt + 1] : undefined),
			"command",
		);
		say(ctx, lines.join("\n"));
		return approved > 0;
	}
	const [id] = words;
	if (!id || !["show", "approve", "deny", "forget"].includes(sub)) throw new SecurityCommandError(USAGE);
	const review = findReview(reviews, id);
	if (sub === "show") {
		say(ctx, renderReport(review));
		return false;
	}
	say(ctx, await decideOne(review, sub as "approve" | "deny" | "forget", "command"));
	return true;
}

export function registerSecurityCommand(commands: Subcommands): void {
	commands.add("security", {
		description: "Review hooks, MCP servers and skills",
		argumentHint: "[web|--cli|list|show|check|approve|deny|forget]",
		complete: (prefix) => wordCompletions([...SECURITY_VERBS, "web", "--cli"], prefix),
		handler: async (args, ctx) => {
			const raw = args.split(/\s+/).filter(Boolean);
			const cli = raw.includes("--cli");
			const [sub = "", ...words] = raw.filter((word) => word !== "--cli");
			if (sub === "web") {
				if (words.length > 0) return say(ctx, USAGE, "warning");
				const web = commands.get("web");
				if (web && ctx.hasUI) return web.handler("settings security", ctx);
				return say(ctx, "Local Web is unavailable here; run /security --cli.", "warning");
			}
			if (sub === "" && !cli && ctx.hasUI) {
				const web = commands.get("web");
				if (web) return web.handler("settings security", ctx);
			}
			let changed: boolean;
			try {
				if (sub === "" && !cli && ctx.hasUI && drawsPages(ctx)) changed = await page(ctx);
				else changed = await runVerb(ctx, sub || "list", words);
			} catch (error) {
				if (!(error instanceof SecurityCommandError)) throw error;
				return say(ctx, error.message, "warning");
			}
			// One reload applies every decision of this visit: approved items load, denied ones go off.
			if (changed) await ctx.reload();
		},
	});
}
