/**
 * Optional native workspace file lister shared between headless registration (`rust-pool`) and
 * the interactive TUI `@` file-index fallback (`packages/tui/src/autocomplete/file-index.ts`).
 */
export type NativeFileLister = (root: string, maxEntries: number) => Promise<readonly string[] | undefined>;

let nativeFileLister: NativeFileLister | undefined;

export function registerNativeFileLister(lister?: NativeFileLister): void {
	nativeFileLister = lister;
}

export function getNativeFileLister(): NativeFileLister | undefined {
	return nativeFileLister;
}
