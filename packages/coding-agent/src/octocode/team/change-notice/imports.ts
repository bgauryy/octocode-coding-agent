import fs from "node:fs";
import path from "node:path";

/** Direct imports followed per file: a held file's ripple stays small. */
const MAX_IMPORTS = 20;
/** Larger files are not read for imports. */
const MAX_BYTES = 512 * 1024;

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']+)["']/gm;
const CANDIDATES = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.js"];

/** The file a relative specifier of `from` names, or undefined when none exists (a `.js` specifier may name its `.ts` source). */
function resolveSpecifier(from: string, specifier: string): string | undefined {
	const base = path.resolve(path.dirname(from), specifier);
	const stems = /\.[cm]?js$/.test(base) ? [base, base.replace(/\.([cm]?)js$/, ".$1ts")] : [base];
	for (const stem of stems)
		for (const ending of CANDIDATES) {
			const file = `${stem}${ending}`;
			if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
		}
	return undefined;
}

/**
 * The files `file` (absolute) imports by relative specifier, at most `MAX_IMPORTS`, resolved to existing files. A file
 * that is not JavaScript or TypeScript source, is missing or is too large has none.
 */
export function directImports(file: string): string[] {
	if (!SOURCE.test(file)) return [];
	const stat = fs.statSync(file, { throwIfNoEntry: false });
	if (!stat?.isFile() || stat.size > MAX_BYTES) return [];
	const text = fs.readFileSync(file, "utf8");
	const found = new Set<string>();
	for (const match of text.matchAll(SPECIFIER)) {
		const target = resolveSpecifier(file, match[1] ?? "");
		if (target && target !== file) found.add(target);
		if (found.size >= MAX_IMPORTS) break;
	}
	return [...found];
}
