import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * The QuickJS engine the `codemode` tool runs scripts in (`quickjs-wasi`, pinned exactly in the package manifest) and its
 * digest. Compiled into the bundle, the tool looks for it in `vendor/` beside the bundle file
 * (`octocode/native/tools/codemode/pool.ts`). A new `quickjs-wasi` version changes the digest here on purpose.
 */
const QUICKJS_WASM = {
	file: "quickjs.wasm",
	sha256: "c0bd8f296e18cf074969f6401b9ecb72609a1323818ec2b9bf7a8f8d740d1363",
};

/** Copy `quickjs.wasm` from the `quickjs-wasi` that `packageDirectory` resolves into `bundleDirectory/vendor/`. Throws on a digest mismatch. */
export function copyCodemodeWasm(packageDirectory, bundleDirectory) {
	const source = createRequire(join(packageDirectory, "package.json")).resolve("quickjs-wasi/quickjs.wasm");
	const digest = createHash("sha256").update(readFileSync(source)).digest("hex");
	if (digest !== QUICKJS_WASM.sha256)
		throw new Error(
			`${source} has sha256 ${digest}, not the pinned ${QUICKJS_WASM.sha256}: update QUICKJS_WASM with the new version`,
		);
	const target = join(bundleDirectory, "vendor", QUICKJS_WASM.file);
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(source, target);
	return target;
}
