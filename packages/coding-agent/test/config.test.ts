import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	detectInstallChange,
	detectInstallMethod,
	findNodePackageDir,
	getCliInvocation,
	getSelfUpdateCommand,
	getSelfUpdateUnavailableInstruction,
	getUpdateInstruction,
} from "../src/config.ts";

const execPathDescriptor = Object.getOwnPropertyDescriptor(process, "execPath");
const originalPath = process.env.PATH;
const originalPackageDir = process.env.OCTOCODE_PACKAGE_DIR;
const originalHomebrewPrefix = process.env.HOMEBREW_PREFIX;
const originalHomebrewCellar = process.env.HOMEBREW_CELLAR;
const originalArgv1 = process.argv[1];
let tempDir: string | undefined;

function setExecPath(value: string): void {
	Object.defineProperty(process, "execPath", {
		value,
		configurable: true,
	});
}

afterEach(() => {
	if (execPathDescriptor) {
		Object.defineProperty(process, "execPath", execPathDescriptor);
	}
	if (originalPath === undefined) {
		delete process.env.PATH;
	} else {
		process.env.PATH = originalPath;
	}
	if (originalPackageDir === undefined) {
		delete process.env.OCTOCODE_PACKAGE_DIR;
	} else {
		process.env.OCTOCODE_PACKAGE_DIR = originalPackageDir;
	}
	if (originalHomebrewPrefix === undefined) {
		delete process.env.HOMEBREW_PREFIX;
	} else {
		process.env.HOMEBREW_PREFIX = originalHomebrewPrefix;
	}
	if (originalHomebrewCellar === undefined) {
		delete process.env.HOMEBREW_CELLAR;
	} else {
		process.env.HOMEBREW_CELLAR = originalHomebrewCellar;
	}
	if (originalArgv1 === undefined) {
		process.argv.splice(1, 1);
	} else {
		process.argv[1] = originalArgv1;
	}
	if (tempDir) {
		chmodSync(tempDir, 0o700);
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

function createNpmPrefixInstall(template = "octocode-prefix-"): { prefix: string; packageDir: string } {
	const prefix = mkdtempSync(join(tmpdir(), template));
	const root = join(prefix, "lib", "node_modules");
	const scopeDir = join(root, "@octocodeai");
	const packageDir = join(scopeDir, "octocode-agent");
	mkdirSync(packageDir, { recursive: true });
	tempDir = prefix;
	process.env.OCTOCODE_PACKAGE_DIR = packageDir;
	setExecPath(join(packageDir, "dist", "cli.js"));
	return { prefix, packageDir };
}

function createPnpmGlobalInstall(): { root: string; packageDir: string } {
	const temp = mkdtempSync(join(tmpdir(), "octocode-pnpm-"));
	const binDir = join(temp, "bin");
	const root = join(temp, "pnpm", "global", "5", "node_modules");
	const packageDir = join(root, "@octocodeai", "octocode-agent");
	mkdirSync(packageDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm"), createFakePnpmScript(root));
	chmodSync(join(binDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm"), 0o755);
	tempDir = temp;
	process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
	process.env.OCTOCODE_PACKAGE_DIR = packageDir;
	setExecPath(
		join(
			root,
			".pnpm",
			"@octocodeai+octocode-agent@0.0.0",
			"node_modules",
			"@octocodeai",
			"octocode-agent",
			"dist",
			"cli.js",
		),
	);
	return { root, packageDir };
}

function createYarnGlobalInstall(): { globalDir: string; packageDir: string } {
	const temp = mkdtempSync(join(tmpdir(), "octocode-yarn-"));
	const binDir = join(temp, "bin");
	const globalDir = join(temp, "yarn", "global");
	const packageDir = join(globalDir, "node_modules", "@octocodeai", "octocode-agent");
	mkdirSync(packageDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, process.platform === "win32" ? "yarn.cmd" : "yarn"), createFakeYarnScript(globalDir));
	chmodSync(join(binDir, process.platform === "win32" ? "yarn.cmd" : "yarn"), 0o755);
	tempDir = temp;
	process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
	process.env.OCTOCODE_PACKAGE_DIR = packageDir;
	setExecPath(join(globalDir, ".yarn", "@octocodeai", "octocode-agent", "dist", "cli.js"));
	return { globalDir, packageDir };
}

function createBunGlobalInstall(): { packageDir: string } {
	const temp = mkdtempSync(join(tmpdir(), "octocode-bun-"));
	const prefix = join(temp, ".bun");
	const bunBin = join(prefix, "bin");
	const root = join(prefix, "install", "global", "node_modules");
	const scopeDir = join(root, "@octocodeai");
	const packageDir = join(scopeDir, "octocode-agent");
	mkdirSync(packageDir, { recursive: true });
	mkdirSync(bunBin, { recursive: true });
	writeFileSync(join(bunBin, process.platform === "win32" ? "bun.cmd" : "bun"), createFakeBunScript(bunBin));
	chmodSync(join(bunBin, process.platform === "win32" ? "bun.cmd" : "bun"), 0o755);
	tempDir = temp;
	process.env.PATH = `${bunBin}${delimiter}${originalPath ?? ""}`;
	process.env.OCTOCODE_PACKAGE_DIR = packageDir;
	setExecPath(join(packageDir, "dist", "cli.js"));
	return { packageDir };
}

function createFakePnpmScript(root: string): string {
	if (process.platform === "win32") {
		return `@echo off\r\nif "%1"=="root" if "%2"=="-g" echo ${root}\r\n`;
	}
	const escapedRoot = root.replaceAll("'", "'\\''");
	return `#!/bin/sh\nif [ "$1" = "root" ] && [ "$2" = "-g" ]; then\n\tprintf '%s\\n' '${escapedRoot}'\n\texit 0\nfi\nexit 1\n`;
}

function createFakeYarnScript(globalDir: string): string {
	if (process.platform === "win32") {
		return `@echo off\r\nif "%1"=="global" if "%2"=="dir" echo ${globalDir}\r\n`;
	}
	const escapedGlobalDir = globalDir.replaceAll("'", "'\\''");
	return `#!/bin/sh\nif [ "$1" = "global" ] && [ "$2" = "dir" ]; then\n\tprintf '%s\\n' '${escapedGlobalDir}'\n\texit 0\nfi\nexit 1\n`;
}

function createFakeBunScript(bunBin: string): string {
	if (process.platform === "win32") {
		return `@echo off\r\nif "%1"=="pm" if "%2"=="bin" if "%3"=="-g" echo ${bunBin}\r\n`;
	}
	const escapedBunBin = bunBin.replaceAll("'", "'\\''");
	return `#!/bin/sh\nif [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then\n\tprintf '%s\\n' '${escapedBunBin}'\n\texit 0\nfi\nexit 1\n`;
}

describe("findNodePackageDir", () => {
	test("skips binary metadata copied into dist", () => {
		tempDir = mkdtempSync(join(tmpdir(), "octocode-package-dir-"));
		const distDir = join(tempDir, "dist");
		const bundleDir = join(distDir, "bundle");
		mkdirSync(bundleDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), "{}");
		writeFileSync(join(distDir, "package.json"), "{}");

		expect(findNodePackageDir(bundleDir)).toBe(tempDir);
	});
});

test("launches source subagents from paths with URL delimiters", () => {
	tempDir = mkdtempSync(join(tmpdir(), "octocode source #%-"));
	const sourceDir = join(tempDir, "src");
	mkdirSync(sourceDir, { recursive: true });
	mkdirSync(join(tempDir, "scripts"), { recursive: true });
	writeFileSync(join(tempDir, "package.json"), '{"type":"module"}');
	writeFileSync(join(tempDir, "scripts", "source-resolver.ts"), 'process.env.OCTOCODE_TEST_RESOLVER = "loaded";');
	writeFileSync(join(sourceDir, "cli.ts"), "console.log(process.env.OCTOCODE_TEST_RESOLVER);");
	process.env.OCTOCODE_PACKAGE_DIR = tempDir;

	const invocation = getCliInvocation();
	const child = spawnSync(invocation.command, invocation.prefix, { encoding: "utf8" });
	expect(child.status, child.stderr).toBe(0);
	expect(child.stdout.trim()).toBe("loaded");
});

describe("detectInstallMethod", () => {
	test("detects pnpm from Windows .pnpm install paths", () => {
		setExecPath(
			"C:\\Users\\Admin\\Documents\\pnpm-repository\\global\\5\\.pnpm\\@octocodeai+octocode-agent@0.67.68\\node_modules\\@octocodeai\\octocode-agent\\dist\\cli.js",
		);

		expect(detectInstallMethod()).toBe("pnpm");
		expect(getUpdateInstruction("@octocodeai/octocode-agent")).toBe(
			"Run: pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 @octocodeai/octocode-agent",
		);
	});

	test("does not self-update unknown wrapper installs", () => {
		setExecPath("/usr/local/bin/node");

		expect(detectInstallMethod()).toBe("unknown");
		expect(getSelfUpdateCommand("@octocodeai/octocode-agent")).toBeUndefined();
		expect(getUpdateInstruction("@octocodeai/octocode-agent")).toBe(
			"Update @octocodeai/octocode-agent using the package manager, wrapper, or source checkout that provides this installation.",
		);
	});

	test("self-updates npm installs from custom prefixes", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent");

		expect(detectInstallMethod()).toBe("npm");
		expect(command).toEqual({
			command: "npm",
			args: [
				"--prefix",
				prefix,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				"@octocodeai/octocode-agent",
			],
			display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @octocodeai/octocode-agent`,
		});
	});

	test("self-updates exact npm versions without uninstalling the current package", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent", undefined, {
			packageName: "@octocodeai/octocode-agent",
			installSpec: "@octocodeai/octocode-agent@1.2.3",
		});

		expect(command).toEqual({
			command: "npm",
			args: [
				"--prefix",
				prefix,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				"@octocodeai/octocode-agent@1.2.3",
			],
			display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @octocodeai/octocode-agent@1.2.3`,
		});
	});

	test("self-updates renamed packages from the current install prefix", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent", undefined, "@new-scope/octocode");

		expect(command).toEqual({
			command: "npm",
			args: ["--prefix", prefix, "install", "-g", "--ignore-scripts", "--min-release-age=0", "@new-scope/octocode"],
			display: `npm --prefix ${prefix} uninstall -g @octocodeai/octocode-agent && npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @new-scope/octocode`,
			steps: [
				{
					command: "npm",
					args: ["--prefix", prefix, "uninstall", "-g", "@octocodeai/octocode-agent"],
					display: `npm --prefix ${prefix} uninstall -g @octocodeai/octocode-agent`,
				},
				{
					command: "npm",
					args: ["--prefix", prefix, "install", "-g", "--ignore-scripts", "--min-release-age=0", "@new-scope/octocode"],
					display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @new-scope/octocode`,
				},
			],
		});
	});

	test("self-update respects configured npmCommand", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent", ["npm", "--prefix", prefix]);

		expect(command).toEqual({
			command: "npm",
			args: [
				"--prefix",
				prefix,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				"@octocodeai/octocode-agent",
			],
			display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @octocodeai/octocode-agent`,
		});
	});

	test("self-update treats empty npmCommand as unset", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent", []);

		expect(command?.args).toEqual([
			"--prefix",
			prefix,
			"install",
			"-g",
			"--ignore-scripts",
			"--min-release-age=0",
			"@octocodeai/octocode-agent",
		]);
	});

	test("quotes npm self-update display paths", () => {
		const { prefix } = createNpmPrefixInstall("octocode prefix ");

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent");

		expect(command?.display).toBe(
			`npm --prefix "${prefix}" install -g --ignore-scripts --min-release-age=0 @octocodeai/octocode-agent`,
		);
	});

	test("does not infer Windows npm custom prefixes from package paths", () => {
		const packageDir = "C:\\Users\\Admin\\npm prefix\\node_modules\\@octocodeai\\octocode-agent";
		process.env.OCTOCODE_PACKAGE_DIR = packageDir;
		setExecPath(`${packageDir}\\dist\\cli.js`);

		expect(detectInstallMethod()).toBe("npm");
		expect(getUpdateInstruction("@octocodeai/octocode-agent")).toBe(
			"Run: npm install -g --ignore-scripts --min-release-age=0 @octocodeai/octocode-agent",
		);
	});

	test("self-updates bun global installs from bun pm bin", () => {
		createBunGlobalInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent");

		expect(detectInstallMethod()).toBe("bun");
		expect(command).toEqual({
			command: "bun",
			args: ["install", "-g", "--ignore-scripts", "--minimum-release-age=0", "@octocodeai/octocode-agent"],
			display: "bun install -g --ignore-scripts --minimum-release-age=0 @octocodeai/octocode-agent",
		});
	});

	test("self-updates renamed pnpm global installs by removing the old package first", () => {
		createPnpmGlobalInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent", undefined, "@new-scope/octocode");

		expect(detectInstallMethod()).toBe("pnpm");
		expect(command).toEqual({
			command: "pnpm",
			args: ["install", "-g", "--ignore-scripts", "--config.minimumReleaseAge=0", "@new-scope/octocode"],
			display:
				"pnpm remove -g @octocodeai/octocode-agent && pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 @new-scope/octocode",
			steps: [
				{
					command: "pnpm",
					args: ["remove", "-g", "@octocodeai/octocode-agent"],
					display: "pnpm remove -g @octocodeai/octocode-agent",
				},
				{
					command: "pnpm",
					args: ["install", "-g", "--ignore-scripts", "--config.minimumReleaseAge=0", "@new-scope/octocode"],
					display: "pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 @new-scope/octocode",
				},
			],
		});
	});

	test("self-updates pnpm v11 global installs resolved through the store", () => {
		const temp = mkdtempSync(join(tmpdir(), "octocode-pnpm11-"));
		const binDir = join(temp, "bin");
		const root = join(temp, "Library", "pnpm", "global", "v11");
		const packageName = "@octocodeai/octocode-agent";
		const globalPackageDir = join(root, "11e9a", "node_modules", "@octocodeai", "octocode-agent");
		const storePackageDir = join(
			temp,
			"Library",
			"pnpm",
			"store",
			"v11",
			"links",
			"@octocodeai",
			"octocode-agent",
			"0.75.0",
			"hash",
			"node_modules",
			"@octocodeai",
			"octocode-agent",
		);
		mkdirSync(globalPackageDir, { recursive: true });
		mkdirSync(storePackageDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(globalPackageDir, "package.json"), "{}");
		writeFileSync(join(binDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm"), createFakePnpmScript(root));
		chmodSync(join(binDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm"), 0o755);
		tempDir = temp;
		process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
		process.env.OCTOCODE_PACKAGE_DIR = storePackageDir;
		process.argv[1] = join(globalPackageDir, "dist", "cli.js");
		setExecPath(join(storePackageDir, "dist", "cli.js"));

		const command = getSelfUpdateCommand(packageName);

		expect(detectInstallMethod()).toBe("pnpm");
		expect(command).toEqual({
			command: "pnpm",
			args: ["install", "-g", "--ignore-scripts", "--config.minimumReleaseAge=0", packageName],
			display: `pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 ${packageName}`,
		});
	});

	test("self-updates renamed yarn global installs by removing the old package first", () => {
		createYarnGlobalInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent", undefined, "@new-scope/octocode");

		expect(detectInstallMethod()).toBe("yarn");
		expect(command).toEqual({
			command: "yarn",
			args: ["global", "add", "--ignore-scripts", "@new-scope/octocode"],
			display: "yarn global remove @octocodeai/octocode-agent && yarn global add --ignore-scripts @new-scope/octocode",
			steps: [
				{
					command: "yarn",
					args: ["global", "remove", "@octocodeai/octocode-agent"],
					display: "yarn global remove @octocodeai/octocode-agent",
				},
				{
					command: "yarn",
					args: ["global", "add", "--ignore-scripts", "@new-scope/octocode"],
					display: "yarn global add --ignore-scripts @new-scope/octocode",
				},
			],
		});
	});

	test("self-updates renamed bun global installs by removing the old package first", () => {
		createBunGlobalInstall();

		const command = getSelfUpdateCommand("@octocodeai/octocode-agent", undefined, "@new-scope/octocode");

		expect(detectInstallMethod()).toBe("bun");
		expect(command).toEqual({
			command: "bun",
			args: ["install", "-g", "--ignore-scripts", "--minimum-release-age=0", "@new-scope/octocode"],
			display:
				"bun uninstall -g @octocodeai/octocode-agent && bun install -g --ignore-scripts --minimum-release-age=0 @new-scope/octocode",
			steps: [
				{
					command: "bun",
					args: ["uninstall", "-g", "@octocodeai/octocode-agent"],
					display: "bun uninstall -g @octocodeai/octocode-agent",
				},
				{
					command: "bun",
					args: ["install", "-g", "--ignore-scripts", "--minimum-release-age=0", "@new-scope/octocode"],
					display: "bun install -g --ignore-scripts --minimum-release-age=0 @new-scope/octocode",
				},
			],
		});
	});

	test("does not self-update when npm install path is not writable", () => {
		const { packageDir } = createNpmPrefixInstall();
		chmodSync(packageDir, 0o500);

		expect(getSelfUpdateCommand("@octocodeai/octocode-agent")).toBeUndefined();
		expect(getSelfUpdateUnavailableInstruction("@octocodeai/octocode-agent")).toContain(
			"the install path is not writable",
		);
	});

	test("detects Homebrew Cellar installs (including opt symlinks) and refuses Cellar mutation", () => {
		const temp = mkdtempSync(join(tmpdir(), "octocode-brew-"));
		tempDir = temp;
		const brewPrefix = join(temp, "opt", "homebrew");
		const formulaDir = join(brewPrefix, "Cellar", "octocode", "1.3.0");
		const packageDir = join(formulaDir, "libexec", "lib", "node_modules", "@octocodeai", "octocode-agent");
		mkdirSync(packageDir, { recursive: true });
		mkdirSync(join(brewPrefix, "opt"), { recursive: true });
		const optLink = join(brewPrefix, "opt", "octocode");
		symlinkSync(formulaDir, optLink, "junction");

		process.env.OCTOCODE_PACKAGE_DIR = packageDir;
		setExecPath(join(brewPrefix, "Cellar", "node", "25.0.0", "bin", "node"));

		expect(detectInstallMethod()).toBe("homebrew");
		expect(getSelfUpdateCommand("@octocodeai/octocode-agent")).toBeUndefined();
		expect(getSelfUpdateUnavailableInstruction("@octocodeai/octocode-agent")).toBe(
			"Installed via Homebrew. Run: brew upgrade octocode",
		);
		expect(getUpdateInstruction("@octocodeai/octocode-agent")).toBe(
			"Installed via Homebrew. Run: brew upgrade octocode",
		);

		// Symlinked opt path resolving into Cellar also classifies as Homebrew.
		process.env.OCTOCODE_PACKAGE_DIR = join(optLink, "libexec", "lib", "node_modules", "@octocodeai", "octocode-agent");
		expect(detectInstallMethod()).toBe("homebrew");
		expect(getSelfUpdateCommand("@octocodeai/octocode-agent")).toBeUndefined();
	});

	test("keeps global npm installs under Homebrew's Node classified as npm instead of homebrew", () => {
		const temp = mkdtempSync(join(tmpdir(), "octocode-brew-node-npm-"));
		tempDir = temp;
		const brewPrefix = join(temp, "opt", "homebrew");
		const packageDir = join(brewPrefix, "lib", "node_modules", "@octocodeai", "octocode-agent");
		mkdirSync(packageDir, { recursive: true });
		process.env.HOMEBREW_PREFIX = brewPrefix;
		process.env.OCTOCODE_PACKAGE_DIR = packageDir;
		setExecPath(join(brewPrefix, "Cellar", "node", "25.0.0", "bin", "node"));

		expect(detectInstallMethod()).toBe("npm");
		expect(getSelfUpdateCommand("@octocodeai/octocode-agent")).toEqual({
			command: "npm",
			args: [
				"--prefix",
				brewPrefix,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				"@octocodeai/octocode-agent",
			],
			display: `npm --prefix ${brewPrefix} install -g --ignore-scripts --min-release-age=0 @octocodeai/octocode-agent`,
		});
	});
});

describe("detectInstallChange", () => {
	// A deleted pnpm install must not fall back to a package.json further up.
	test("reports a removed install instead of reading a package.json further up", () => {
		tempDir = mkdtempSync(join(tmpdir(), "octocode-install-change-"));
		const installDir = join(tempDir, "global", "hash");
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), JSON.stringify({ version: "0.0.1" }));
		rmSync(installDir, { recursive: true, force: true });
		expect(detectInstallChange(join(installDir, "package.json"))).toEqual({ kind: "removed" });
	});
});
