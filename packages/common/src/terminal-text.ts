/**
 * Host-free terminal text and fuzzy filtering helpers extracted from `@octocodeai/octocode-tui`
 * so non-interactive modules (`cli/`, `core/`, `export-html/`) have zero TUI dependency.
 */

export function hasTmuxSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return typeof env.TMUX === "string" && env.TMUX.length > 0;
}

export function fuzzyScore(query: string, text: string): number | null {
	const q = query.toLowerCase();
	const t = text.toLowerCase();
	if (q.length === 0) return 0;
	if (q.length > t.length) return null;

	let qi = 0;
	let score = 0;
	let consecutive = 0;

	for (let ti = 0; ti < t.length && qi < q.length; ti++) {
		if (t[ti] === q[qi]) {
			qi++;
			consecutive++;
			score += consecutive * 2;
			if (ti === 0 || t[ti - 1] === "/" || t[ti - 1] === "-" || t[ti - 1] === "_" || t[ti - 1] === " ") {
				score += 5;
			}
		} else {
			consecutive = 0;
		}
	}

	return qi === q.length ? score : null;
}

export function fuzzyFilter<T>(items: readonly T[], query: string, getText: (item: T) => string): T[] {
	const trimmed = query.trim();
	if (!trimmed) return [...items];

	const tokens = trimmed.split(/\s+/).filter(Boolean);
	const scored: Array<{ item: T; score: number; index: number }> = [];

	for (let index = 0; index < items.length; index++) {
		const item = items[index]!;
		const text = getText(item);
		let total = 0;
		let matched = true;
		for (const token of tokens) {
			const s = fuzzyScore(token, text);
			if (s === null) {
				matched = false;
				break;
			}
			total += s;
		}
		if (matched) {
			scored.push({ item, score: total, index });
		}
	}

	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	return scored.map((entry) => entry.item);
}
