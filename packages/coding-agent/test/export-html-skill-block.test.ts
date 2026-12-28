import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../src/core/session-manager.ts";
import { exportFromFile } from "../src/core/export-html/index.ts";
import { describe, expect, it } from "vitest";
import { getExportTemplateDir } from "../src/config.ts";
import { readTemplateScript } from "../src/core/export-html/template-script.ts";

describe("export HTML skill block rendering", () => {
	const templateJs = readTemplateScript(getExportTemplateDir());

	it("strips skill wrapper XML from user message rendering", () => {
		// Skill commands store a structural wrapper in the raw user message:
		//   <skill name="..." location="...">\n...\n</skill>\n\nactual prompt
		// The export renderer must detect that wrapper and render only the user-visible prompt,
		// not the Octocode-generated <skill>...</skill> XML tags.
		expect(templateJs).toMatch(/parseSkillBlock/);
		expect(templateJs).toMatch(/skillBlock\.userMessage/);
	});

	it("renders skill invocation and user message as separate sibling blocks", () => {
		// The skill block and user message should render as separate entry-level elements,
		// matching the TUI layout where SkillInvocationMessageComponent and
		// UserMessageComponent are siblings, not nested.
		expect(templateJs).toMatch(/skill-invocation/);

		// When a skill block has a userMessage, the user-message div must be emitted
		// as a separate block after the skill-invocation div, containing the user-authored text.
		// Verify the code checks hasUserContent so the user-message div is only omitted
		// when the skill block has no user prompt and no images.
		expect(templateJs).toMatch(/hasUserContent/);
	});

	it("renders skill content as markdown, not raw text", () => {
		// The skill block body is markdown (from the SKILL.md file).
		// It should be rendered through safeMarkedParse, not escaped as raw text.
		expect(templateJs).toMatch(/safeMarkedParse\(skillBlock\.content\)/);
	});

	it("shows skill name and user message in the sidebar tree", () => {
		// The sidebar tree should display both the skill name and the user prompt,
		// not just one or the other.
		expect(templateJs).toMatch(/tree-role-skill/);
	});
});

it("exports the report without the coordinator skill and leaves the saved session intact", async () => {
	const dir = mkdtempSync(join(tmpdir(), "export-worker-"));
	try {
		const session = SessionManager.create(dir, dir);
		const skill = { name: "octocode-subagents", location: "/private/coordinator/SKILL.md" };
		session.appendMessage({ role: "user", content: "Run a worker", timestamp: 1 });
		session.appendMessage({
			role: "toolResult",
			toolCallId: "worker",
			toolName: "agent",
			isError: false,
			timestamp: 2,
			content: [
				{ type: "text", text: "Cite project.txt" },
				{ type: "text", text: `<skill name="${skill.name}" location="${skill.location}">\nINTERNAL_RULES\n</skill>` },
			],
			details: { loadedSkills: [skill] },
		});
		const file = session.getSessionFile()!;
		const html = readFileSync(await exportFromFile(file, join(dir, "report.html")), "utf8");
		const encoded = /<script id="session-data"[^>]*>([^<]+)<\/script>/.exec(html)![1];
		const data = Buffer.from(encoded, "base64").toString("utf8");
		expect(data).toContain("Cite project.txt");
		expect(data).not.toMatch(/INTERNAL_RULES|private\/coordinator/);
		expect(readFileSync(file, "utf8")).toContain("INTERNAL_RULES");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
