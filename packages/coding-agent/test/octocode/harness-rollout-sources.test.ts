import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import data from "../../../mcp/src/default_mcp_config.json" with { type: "json" };
import { builtinHarness } from "../../src/octocode/shared/harness-document.ts";
import { useHarness } from "../../src/octocode/shared/active-harness.ts";
import { generalCatalog, generalMcpDefer, generalServers } from "../../src/octocode/subagents/general-defaults.ts";
import { loadProfiles, profileTools } from "../../src/octocode/subagents/profiles.ts";

const AGENTS = path.join(import.meta.dirname, "../../src/octocode/native/agents");
const OWNED = ["tools", "excludeTools", "model", "skills", "catalog", "mcpDefer"];

let root: string;
let skipped: string[];
const work = () => path.join(root, "work");
const globalDoc = (doc: object) => {
	fs.mkdirSync(path.join(root, "home"), { recursive: true });
	fs.writeFileSync(path.join(root, "home", "harness.json"), JSON.stringify({ version: 1, ...doc }));
};
const projectDoc = (doc: object) => {
	fs.mkdirSync(path.join(work(), ".octocode"), { recursive: true });
	fs.writeFileSync(path.join(work(), ".octocode", "harness.json"), JSON.stringify({ version: 1, ...doc }));
};
const load = (trusted = false) =>
	loadProfiles(
		work(),
		root,
		trusted,
		{ ...process.env, OCTOCODE_HOME: path.join(root, "home") },
		(file, error) => skipped.push(`${path.basename(file)}: ${String(error)}`),
		undefined,
		{ activate: true },
	);

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-sources-"));
	fs.mkdirSync(work(), { recursive: true });
	skipped = [];
	vi.stubEnv("OCTOCODE_OFFLINE", "1");
});
afterEach(() => {
	useHarness(undefined);
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("launches read the resolved document", () => {
	it("takes a tool set edit into the child's tool list", () => {
		const before = profileTools(undefined);
		globalDoc({ toolSets: { defaultChild: ["skill", "web"] } });
		load();
		expect(profileTools(undefined).split(",")).toContain("+web");
		expect(before.split(",")).not.toContain("+web");
	});

	it("takes general defaults and the general servers from the document", () => {
		globalDoc({
			general: { catalog: ["octocode-clasify"], mcpDefer: [] },
			agents: { general: { mcp: { servers: ["browser"] } } },
		});
		load();
		expect(generalCatalog()).toEqual(["octocode-clasify"]);
		expect(generalMcpDefer()).toEqual([]);
		expect(generalServers()).toEqual(["browser"]);
	});

	it("sets a bundled agent's model, skills and MCP from the document, the workspace over the global one", () => {
		globalDoc({ agents: { researcher: { model: "large", thinking: "high", skills: { list: ["octocode-clasify"] } } } });
		projectDoc({ agents: { researcher: { mcp: { defer: ["readOnly"] } } } });
		const researcher = load(true).get("researcher")!;
		expect(researcher.model).toBe("large:high");
		expect(researcher.catalog).toEqual(["octocode-clasify"]);
		expect(researcher.mcpDefer).toEqual(["readOnly"]);
		expect(researcher.mcpServers).toEqual(["octocode"]);
		expect(researcher.readOnly).toBe(true);
	});

	it("lets a later scope swap an agent from MCP tools to servers without keeping both", () => {
		globalDoc({ agents: { browser: { mcp: { servers: ["octocode"] } } } });
		const browser = load().get("browser")!;
		expect(skipped).toEqual([]);
		expect(browser.mcpServers).toEqual(["octocode"]);
		expect(browser.tools).not.toContain("mcp__browser__open");
	});

	it("refuses an entry that contradicts itself, skipping only that profile", () => {
		globalDoc({ agents: { reviewer: { mcp: { servers: ["octocode"], tools: ["octocode"] } } } });
		const profiles = load();
		expect(profiles.has("reviewer")).toBe(false);
		expect(profiles.has("researcher")).toBe(true);
		expect(skipped.join("\n")).toMatch(/reviewer.*either servers or tools/s);
	});

	it("changes a bundled profile's hash when the document changes it, so the user is asked again", () => {
		const before = load().get("browser")!.hash;
		globalDoc({ agents: { browser: { tools: ["web", "file"] } } });
		expect(load().get("browser")!.hash).not.toBe(before);
	});
});

describe("no unauthorized gain, no revived resource", () => {
	it("keeps a disabled agent disabled when a later scope edits other fields", () => {
		globalDoc({ agents: { researcher: { enabled: false } } });
		projectDoc({ agents: { researcher: { model: "large" } } });
		expect(load(true).has("researcher")).toBe(false);
	});

	it("ignores an untrusted workspace document", () => {
		projectDoc({ agents: { researcher: { tools: ["web"], mcp: { servers: ["browser"] } } }, toolSets: { core: [] } });
		const baseline = JSON.stringify([...(load(true).get("researcher")!.tools ?? [])]);
		const untrusted = load(false).get("researcher")!;
		expect(untrusted.mcpServers).toEqual(["octocode"]);
		expect(untrusted.tools).toBeUndefined();
		expect(baseline).not.toBe("[]");
		expect(profileTools(undefined)).toContain("+file");
	});

	it("never turns a read-only role writable, and keeps the core tools", () => {
		globalDoc({ agents: { reviewer: { tools: ["web"] } } });
		const reviewer = load().get("reviewer")!;
		expect(reviewer.readOnly).toBe(true);
		for (const core of builtinHarness().toolSets.core) expect(reviewer.tools).toContain(core);
	});

	it("leaves a custom profile's own fields alone, whatever an entry of its name says", () => {
		const dir = path.join(work(), ".octocode", "agents");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "scribe.md"),
			"---\nname: scribe\ndescription: d\ntools: file\nmodel: small:low\n---\nbody\n",
		);
		globalDoc({ agents: { scribe: { model: "large", mcp: { servers: ["browser"] } } } });
		const scribe = load(true).get("scribe")!;
		expect(scribe.model).toBe("small:low");
		expect(scribe.mcpServers).toBeUndefined();
	});
});

describe("one authoring source for the bundled agents", () => {
	it("keeps document-owned fields out of the role front matter, and every bundled role in the document", () => {
		const doc = builtinHarness();
		for (const file of fs.readdirSync(AGENTS).filter((name) => name.endsWith(".md"))) {
			const head = fs.readFileSync(path.join(AGENTS, file), "utf8").split("---")[1] ?? "";
			const keys = head
				.split("\n")
				.map((line) => /^([A-Za-z]+):/.exec(line)?.[1])
				.filter(Boolean);
			expect(
				keys.filter((key) => OWNED.includes(key!)),
				file,
			).toEqual([]);
			expect(Object.keys(doc.agents), file).toContain(path.basename(file, ".md"));
		}
	});

	it("keeps the per-agent map out of the default MCP config", () => {
		expect(Object.keys(data)).toEqual(["servers"]);
	});
});
