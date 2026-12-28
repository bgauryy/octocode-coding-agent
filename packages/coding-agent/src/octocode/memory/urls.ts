/** URLs in notes and searches, compared by host and path: scheme, `www.`, query, fragment and letter case do not tell two apart. */

const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'`<>()[\]{}]+/gi;
/** A URL written without its scheme: a dotted host, then a path. */
const BARE_URL = /^(?:[a-z0-9-]+\.)+[a-z]{2,}\//i;

/** The URLs `text` holds, as written, without the punctuation that ends a sentence. */
export const urlsIn = (text: string): string[] =>
	[...text.matchAll(URL_IN_TEXT)].map((match) => match[0].replace(/[.,;:!?]+$/, ""));

/** Whether a place a search names is a URL rather than a file. */
export const isUrl = (place: string): boolean => /^https?:\/\//i.test(place) || BARE_URL.test(place);

/** `https://www.GitHub.com/a/b/?tab=x#y` as `github.com/a/b`. */
export const urlKey = (url: string): string =>
	url
		.replace(/^https?:\/\//i, "")
		.replace(/^www\./i, "")
		.replace(/[?#].*$/, "")
		.replace(/\/+$/, "")
		.toLowerCase();

/** Whether `text` links to the page of one of `keys` (`urlKey`), to a page below it, or to a parent page (never a bare host). */
export function linksTo(text: string, keys: readonly string[]): boolean {
	return urlsIn(text).some((url) => {
		const found = urlKey(url);
		return keys.some(
			(key) => found === key || found.startsWith(`${key}/`) || (found.includes("/") && key.startsWith(`${found}/`)),
		);
	});
}
