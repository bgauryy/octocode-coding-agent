import { entityMark } from "@octocodeai/octocode-common/terminal-colors";
import { ENTITY, entityOfRole } from "@octocodeai/octocode-contracts/team";

export { ENTITY, entityOfRole };

/** Entity mark gated on `emojiMarks` + UTF-8 locale (`🦑`/`🐙` when enabled, else width-safe glyphs). */
export function terminalEntityOfRole(role: string | undefined): string {
	return entityMark(role !== undefined && entityOfRole(role) === ENTITY.main ? "main" : "subagent");
}

/** Main-session entity mark gated on `emojiMarks` + UTF-8 locale. */
export function terminalMainMark(): string {
	return entityMark("main");
}
