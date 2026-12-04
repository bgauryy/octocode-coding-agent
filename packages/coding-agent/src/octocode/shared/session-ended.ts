/**
 * Whether the session behind `ctx` was disposed or replaced. Only a stale context throws when read (`FeatureHost.assertActive`),
 * so this reads `cwd`, which has no other way to fail. A session ends through `session_shutdown`, which stops its features;
 * this is for the one that is disposed directly, where nothing else would tell a clock listener of it to stop.
 */
export function sessionEnded(ctx: { readonly cwd: string }): boolean {
	try {
		void ctx.cwd;
		return false;
	} catch {
		return true;
	}
}
