import type { BrowserFinding, GateAnswer, GateQuestion } from "@octocodeai/octocode-contracts/gate-question";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { browserMcpParts, browserMcpTool } from "@octocodeai/octocode-common/browser-mcp";
import { gateDecide } from "../../core/rust-core/gate-decide.ts";
import { workspaceRoot } from "../../utils/git-repository.ts";
import { mcpCallChange } from "./mcp-reads.ts";

/**
 * MCP calls: Rust decides the class a call asks as (`mcp.destructive` on the server's hint, `mcp.read` when a trusted
 * entry declares it read-only, else `mcp.write`) and what a browser MCP call does beyond driving pages in the isolated
 * browser (the `mcp-call` gate family, `crates/octocode-core-policy/src/mcp_call.rs`): attaching to a browser the user
 * runs, another program as the browser, page scripts, raw CDP (which can reach cookies), CDP that saves downloads or
 * wraps another command, and files from outside the workspace sent to a page. This module supplies the facts (the
 * server's hint, the declared roles, the workspace, what the call hands the browser) and words the findings.
 */

type McpCallQuestion = Extract<GateQuestion, { family: "mcp-call" }>;

/** The question Rust answers for an MCP call, from `cwd`, the folder the server runs in. */
export function mcpCallQuestion(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	destructiveHint = false,
): McpCallQuestion {
	const tool = browserMcpTool(toolName);
	const workspace = workspaceRoot(cwd);
	const parts = tool === undefined ? undefined : browserMcpParts(input);
	return {
		family: "mcp-call",
		tool: toolName,
		input,
		facts: {
			cwd,
			...(workspace === undefined ? {} : { workspace: canonicalPath(workspace) }),
			destructiveHint,
			declaredRead: mcpCallChange(toolName) === undefined,
			...(tool === undefined || parts === undefined
				? {}
				: {
						browser: {
							tool,
							cdp: parts.cdp,
							acts: parts.acts,
							scripts: parts.scripts.map((each) => each.source),
							...(typeof parts.launch.chromePath === "string" ? { chromePath: parts.launch.chromePath } : {}),
							attach: parts.attach,
						},
					}),
		},
	};
}

/** Rust's answer for an MCP call: `params.action` its class and, for a browser call, its findings. */
export const mcpCallAnswer = (
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	destructiveHint = false,
): GateAnswer => gateDecide(mcpCallQuestion(toolName, input, cwd, destructiveHint));

/** What a browser MCP call does beyond driving pages, as Rust found it; empty for any other call. */
export const browserFindings = (toolName: string, input: Record<string, unknown>, cwd: string): BrowserFinding[] =>
	browserMcpTool(toolName) === undefined ? [] : (mcpCallAnswer(toolName, input, cwd).findings ?? []);

/** A finding as the dialog lists it, a noun phrase ("Attaching to a browser you already run, …"); an upload is its path. */
function findingLine(finding: BrowserFinding): string {
	switch (finding.form) {
		case "cdp":
			return `Raw CDP${finding.subject ? ` (${finding.subject})` : ""}, which can execute arbitrary browser code or access cookies`;
		case "script":
			return `A custom page script (${finding.subject}), which runs arbitrary code in the page`;
		case "attach":
			return "Attaching to a browser you already run, with its logged-in pages and cookies";
		case "chrome-path":
			return `Starting ${finding.subject || "a program"} as the browser (launch.chromePath)`;
		case "cdp-download":
			return `CDP ${finding.subject}, which lets Chrome save downloads to ${finding.detail ?? "its download folder"}`;
		case "cdp-wrap":
			return `CDP ${finding.subject}, which sends a command the check cannot see`;
		default:
			return finding.subject;
	}
}

/**
 * What a browser MCP call does beyond the generic MCP class, for `cwd`, the folder the browser server runs in:
 * `control` lines, each a `browser.control` ask, `cookies` lines, each a `browser.cookies` ask, and `outside`, the upload
 * paths outside the workspace (symlinks resolved), an `upload.outside` ask. An upload from inside the workspace is an
 * ordinary MCP call. A session with no workspace (started in the home folder or above) has every path outside.
 */
export function browserEscalations(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
): { control: string[]; cookies: string[]; outside: string[] } {
	const found = browserFindings(toolName, input, cwd);
	const lines = (kind: BrowserFinding["kind"]) =>
		found.filter((each) => each.kind === kind).map((each) => findingLine(each));
	return { control: lines("control"), cookies: lines("cookies"), outside: lines("upload") };
}
