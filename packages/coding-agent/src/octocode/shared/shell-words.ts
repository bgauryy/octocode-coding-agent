/** Whether `raw`, a word's source text, has a `$` or backtick outside quotes: the shell splits what it expands into words. */
export function splits(raw: string): boolean {
	let quote: string | undefined;
	for (let at = 0; at < raw.length; at++) {
		const char = raw[at];
		if (char === "\\" && quote !== "'") at++;
		else if (quote) {
			if (char === quote) quote = undefined;
		} else if (char === "'" || char === '"') quote = char;
		else if (char === "$" || char === "`") return true;
	}
	return false;
}
