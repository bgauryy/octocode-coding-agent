import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	defaultTarballUrl,
	renderHomebrewFormula,
	resolveFormulaSource,
	sha256Hex,
} from "./generate-homebrew-formula.mjs";

function extractRubyHeredoc(formula, targetBin) {
	const escaped = targetBin.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`\\(bin\\/"${escaped}"\\)\\.write <<~SH\\n([\\s\\S]*?)\\n    SH`);
	const match = re.exec(formula);
	assert.ok(match, `missing heredoc for ${targetBin}`);
	return match[1]
		.split("\n")
		.map((line) => line.replace(/^ {6}/, ""))
		.join("\n");
}

test("resolves SHA-256 from a local staged tarball and renders a valid Homebrew formula", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "octocode-homebrew-formula-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "packages", "coding-agent"), { recursive: true });
	writeFileSync(
		join(root, "packages", "coding-agent", "package.json"),
		JSON.stringify({
			name: "@octocodeai/octocode-agent",
			version: "1.3.0",
			license: "MIT",
		}),
	);
	const localTarball = join(root, "octocodeai-octocode-agent-1.3.0.tgz");
	const payload = Buffer.from("fake-staged-tarball-bytes");
	writeFileSync(localTarball, payload);

	const source = await resolveFormulaSource({ root, tarball: localTarball });
	assert.equal(source.version, "1.3.0");
	assert.equal(source.tarballUrl, defaultTarballUrl("1.3.0"));
	assert.equal(source.sha256, sha256Hex(payload));

	const formula = renderHomebrewFormula(source);
	assert.match(formula, /^class Octocode < Formula/m);
	assert.match(
		formula,
		/url "https:\/\/registry\.npmjs\.org\/@octocodeai\/octocode-agent\/-\/octocode-agent-1\.3\.0\.tgz"/,
	);
	assert.match(formula, new RegExp(`sha256 "${source.sha256}"`));
	assert.match(formula, /depends_on "node"/);
	assert.match(formula, /system "npm", "install", \*std_npm_args/);
	assert.match(formula, /assert_match version\.to_s, shell_output\("#\{bin\}\/octocode --version"\)/);
});

test("generated bin/octocode and bin/octocode-api launchers prefer platform octocode-tui and pin Homebrew Node", (t) => {
	if (process.platform === "win32") return;
	const root = mkdtempSync(join(tmpdir(), "octocode-homebrew-launcher-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const formula = renderHomebrewFormula({
		version: "1.3.0",
		tarballUrl: defaultTarballUrl("1.3.0"),
		sha256: "a".repeat(64),
	});
	const brewNodeBin = join(root, "brew-node", "bin");
	const staleNvmBin = join(root, "old-nvm", "bin");
	const libexec = join(root, "libexec");
	const binDir = join(root, "bin");
	const bundleDir = join(libexec, "lib", "node_modules", "@octocodeai", "octocode-agent", "dist", "bundle");
	mkdirSync(brewNodeBin, { recursive: true });
	mkdirSync(staleNvmBin, { recursive: true });
	mkdirSync(bundleDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });

	// Stale nvm node in PATH fails if accidentally used; Homebrew's pinned node succeeds.
	writeFileSync(join(staleNvmBin, "node"), "#!/bin/sh\necho 'wrong-nvm-node' >&2\nexit 99\n");
	chmodSync(join(staleNvmBin, "node"), 0o755);
	writeFileSync(join(brewNodeBin, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
	chmodSync(join(brewNodeBin, "node"), 0o755);

	writeFileSync(
		join(bundleDir, "cli.js"),
		'console.log(JSON.stringify({ via: "node-cli", node: process.env.OCTOCODE_NODE, args: process.argv.slice(2) }));\n',
	);
	writeFileSync(
		join(bundleDir, "octocode-api.js"),
		'console.log(JSON.stringify({ via: "node-api", cli: process.env.OCTOCODE_CLI, args: process.argv.slice(2) }));\n',
	);

	const materialize = (name) => {
		const raw = extractRubyHeredoc(formula, name)
			.replaceAll('#{Formula["node"].opt_bin}', brewNodeBin)
			.replaceAll("#{libexec}", libexec);
		const target = join(binDir, name);
		writeFileSync(target, `${raw}\n`);
		chmodSync(target, 0o755);
		return target;
	};
	const octocodeBin = materialize("octocode");
	const octocodeApiBin = materialize("octocode-api");
	const env = { ...process.env, PATH: `${staleNvmBin}:${process.env.PATH}` };

	// 1. Without octocode-tui binary present, falls back to Homebrew's Node + cli.js (immune to stale nvm node).
	const fallbackOut = JSON.parse(execFileSync(octocodeBin, ["--version"], { encoding: "utf8", env }));
	assert.equal(fallbackOut.via, "node-cli");
	assert.equal(fallbackOut.node, join(brewNodeBin, "node"));
	assert.deepEqual(fallbackOut.args, ["--version"]);

	// 2. With the platform's octocode-tui binary installed via optionalDependencies, execs octocode-tui directly.
	const hostKey = `${process.platform}-${process.arch}`;
	const tuiPath = join(libexec, "lib", "node_modules", `@octocodeai/octocode-agent-${hostKey}`, "bin", "octocode-tui");
	mkdirSync(dirname(tuiPath), { recursive: true });
	writeFileSync(
		tuiPath,
		'#!/bin/sh\nprintf \'{"via":"rust-tui","node":"%s","cli":"%s","arg":"%s"}\\n\' "$OCTOCODE_NODE" "$OCTOCODE_CLI" "$1"\n',
	);
	chmodSync(tuiPath, 0o755);

	const tuiOut = JSON.parse(execFileSync(octocodeBin, ["--version"], { encoding: "utf8", env }));
	assert.equal(tuiOut.via, "rust-tui");
	assert.equal(tuiOut.node, join(brewNodeBin, "node"));
	assert.equal(tuiOut.cli, join(bundleDir, "cli.js"));
	assert.equal(tuiOut.arg, "--version");

	// 3. octocode-api invokes Homebrew's Node on octocode-api.js.
	const apiOut = JSON.parse(execFileSync(octocodeApiBin, ["list"], { encoding: "utf8", env }));
	assert.equal(apiOut.via, "node-api");
	assert.equal(apiOut.cli, join(bundleDir, "cli.js"));
	assert.deepEqual(apiOut.args, ["list"]);
});
