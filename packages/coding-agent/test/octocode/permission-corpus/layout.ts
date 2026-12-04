import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CorpusCase, Layout } from "./types.ts";

/** What a case writes where its root goes; the writer and the Rust replay each make their own folder and put its real path here. */
export const ROOT = "{ROOT}";

/** `value` with every `{ROOT}` in its strings (and keys) replaced, whatever the nesting. */
export function substitute<T>(value: T, root: string): T {
	return JSON.parse(JSON.stringify(value).replaceAll(ROOT, root.replaceAll("\\", "\\\\"))) as T;
}

/** The inverse, for text a case produced (a reply names the real folder). */
export const unsubstitute = (text: string, root: string): string => text.replaceAll(root, ROOT);

/** A fresh folder (its real path: the temporary folder may sit behind a link) with `layout` made inside it. */
export function materialize(layout: Layout): string {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octocode-corpus-")));
	for (const dir of layout.dirs ?? []) fs.mkdirSync(path.join(root, dir), { recursive: true });
	for (const file of layout.files ?? []) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), "x\n");
	}
	for (const [link, target] of layout.links ?? []) {
		fs.mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
		fs.symlinkSync(target.replaceAll(ROOT, root), path.join(root, link));
	}
	for (const [link, target] of layout.hardLinks ?? []) {
		fs.mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
		fs.linkSync(path.join(root, target), path.join(root, link));
	}
	return root;
}

/** Whether the temporary folder's volume folds case (the default macOS and Windows volumes do). */
export function volumeFoldsCase(): boolean {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-case-"));
	try {
		fs.writeFileSync(path.join(dir, "a"), "");
		return fs.existsSync(path.join(dir, "A"));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** Whether this machine's volume can decide `one`. */
export const decidableHere = (one: CorpusCase, folds = volumeFoldsCase()): boolean => one.volume === undefined || folds;
