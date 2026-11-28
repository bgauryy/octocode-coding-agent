import { constants } from "node:fs";
import { lstat, open, opendir, realpath, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const LIMITS = Object.freeze({ files: 128, entries: 512, depth: 12, fileBytes: 262144, totalBytes: 2097152 });
export const fault = (code, message) => Object.assign(new Error(message), { code });

function inside(root, target) {
	const relative = path.relative(root, target);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Only caller-selected workspace-relative inputs; no symlinks or special files. */
export async function selectedPath(root, input, directory) {
	if (!input || path.isAbsolute(input) || input.split(/[\\/]/).includes("..") || input.includes("\0"))
		throw fault("invalid_path", "Select a workspace-relative path without parent traversal.");
	const target = path.resolve(root, input);
	if (!inside(root, target)) throw fault("outside_workspace", "The selected path is outside the workspace.");
	let current = root;
	for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
		current = path.join(current, part);
		if ((await lstat(current)).isSymbolicLink()) throw fault("symlink", "Symlink inputs are not supported.");
	}
	const canonical = await realpath(target);
	if (!inside(root, canonical)) throw fault("outside_workspace", "The selected path resolves outside the workspace.");
	const stat = await lstat(canonical);
	if (directory ? !stat.isDirectory() : !stat.isFile())
		throw fault("invalid_path", directory ? "Select a skill directory." : "Select a regular capture file.");
	return canonical;
}

async function readBounded(root, file, signal) {
	signal.throwIfAborted();
	const canonical = await realpath(file);
	if (!inside(root, canonical)) throw fault("outside_workspace", "An input resolves outside the selected tree.");
	const before = await lstat(file);
	if (!before.isFile() || before.isSymbolicLink()) throw fault("invalid_file", "Only regular files are accepted.");
	if (before.size > LIMITS.fileBytes) throw fault("input_limit", "A file exceeds the 256 KiB input limit.");
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = await handle.stat();
		if (opened.ino !== before.ino || opened.dev !== before.dev || !opened.isFile())
			throw fault("changed_input", "An input changed during inspection; retry after edits settle.");
		if (!inside(root, await realpath(file)))
			throw fault("outside_workspace", "An input moved outside the selected tree.");
		const buffer = Buffer.alloc(LIMITS.fileBytes + 1);
		let count = 0;
		while (count < buffer.length) {
			signal.throwIfAborted();
			const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count);
			if (!bytesRead) break;
			count += bytesRead;
		}
		if (count > LIMITS.fileBytes) throw fault("input_limit", "A file exceeds the 256 KiB input limit.");
		return buffer.subarray(0, count);
	} finally {
		await handle.close();
	}
}

export async function readCapture(root, input, signal) {
	const file = await selectedPath(root, input, false);
	const data = await readBounded(root, file, signal);
	let capture;
	try {
		capture = JSON.parse(data.toString("utf8"));
	} catch {
		throw fault("invalid_json", "The selected capture is not valid JSON.");
	}
	const pending = [{ value: capture, depth: 0 }];
	let nodes = 0;
	while (pending.length) {
		const { value, depth } = pending.pop();
		if (++nodes > 16384 || depth > 32)
			throw fault("input_limit", "The capture exceeds its structural complexity limit.");
		if (value && typeof value === "object")
			for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
	}
	return capture;
}

/** An inert standalone snapshot prevents a checker from following mutable links or inspecting sibling skills. */
export async function snapshotSkill(root, input, destination, signal) {
	const selected = await selectedPath(root, input, true);
	const output = path.join(destination, path.basename(selected));
	let files = 0;
	let bytes = 0;
	let entries = 0;
	async function copy(source, target, depth) {
		signal.throwIfAborted();
		if (depth > LIMITS.depth) throw fault("input_limit", "The skill exceeds the directory depth limit.");
		if (!inside(selected, await realpath(source)))
			throw fault("outside_workspace", "A directory escapes the selected skill.");
		await mkdir(target, { recursive: true });
		for await (const entry of await opendir(source)) {
			if (["node_modules", ".git"].includes(entry.name)) continue;
			if (++entries > LIMITS.entries) throw fault("input_limit", "The skill exceeds the 512-entry limit.");
			if (entry.isSymbolicLink()) throw fault("symlink", "Symlinks inside a skill are not supported.");
			const file = path.join(source, entry.name);
			if (entry.isDirectory()) await copy(file, path.join(target, entry.name), depth + 1);
			else {
				if (!entry.isFile()) throw fault("invalid_file", "Only regular files and directories are accepted.");
				if (++files > LIMITS.files) throw fault("input_limit", "The skill exceeds the 128-file limit.");
				const content = await readBounded(selected, file, signal);
				bytes += content.length;
				if (bytes > LIMITS.totalBytes) throw fault("input_limit", "The skill exceeds the 2 MiB total limit.");
				await writeFile(path.join(target, entry.name), content, { flag: "wx", mode: 0o600 });
			}
		}
	}
	await copy(selected, output, 0);
	return { output, files, bytes };
}
