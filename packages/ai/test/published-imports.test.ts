import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// This package publishes `dist/*.js` and `dist/*.d.ts` unbundled, so every package its sources import, type imports
// included, must install with it: a devDependency is missing for consumers.
const packageDir = join(import.meta.dirname, "..");
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"'.][^"']*)["']/g;

function sourceFiles(directory: string, found: string[] = []): string[] {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) sourceFiles(path, found);
		else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) found.push(path);
	}
	return found;
}

function packageName(specifier: string): string {
	const parts = specifier.split("/");
	return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

describe("published imports", () => {
	it("imports only packages that install with it", () => {
		const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
		const installed = new Set([
			manifest.name,
			...Object.keys(manifest.dependencies ?? {}),
			...Object.keys(manifest.peerDependencies ?? {}),
			...Object.keys(manifest.optionalDependencies ?? {}),
		]);
		const missing: string[] = [];
		for (const file of sourceFiles(join(packageDir, "src"))) {
			for (const [, specifier] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
				if (specifier.startsWith("node:") || builtinModules.includes(specifier)) continue;
				const name = packageName(specifier);
				if (!installed.has(name)) missing.push(`${file.slice(packageDir.length + 1)}: ${name}`);
			}
		}
		expect(missing).toEqual([]);
	});
});
