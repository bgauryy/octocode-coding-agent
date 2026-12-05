/**
 * Inputs of the file tool's edit engine whose results `fixtures/edit-engine.json` records: exact, quote-only, fuzzy
 * (NFKC, graphemes, dashes, spaces, trailing whitespace) and all-occurrence matches; the refusals and their hints; and
 * the write-back into the file's own line endings.
 */
export interface EngineEdit {
	oldText: string;
	newText: string;
	replaceAll?: boolean;
}

export interface EngineCase {
	name: string;
	/** The file's text as read (BOM removed), before LF normalization. */
	original: string;
	edits: EngineEdit[];
	path?: string;
}

const e = (oldText: string, newText: string, replaceAll?: boolean): EngineEdit =>
	replaceAll ? { oldText, newText, replaceAll } : { oldText, newText };

const LONG_LINE = `const value = "${"x".repeat(200)}";`;
const SOURCE = [
	'import fs from "node:fs";',
	"",
	"export function readConfig(path: string): Config {",
	'\tconst text = fs.readFileSync(path, "utf8");',
	"\treturn JSON.parse(text) as Config;",
	"}",
	"",
	"export function writeConfig(path: string, config: Config): void {",
	"\tfs.writeFileSync(path, JSON.stringify(config));",
	"}",
	"",
].join("\n");

export const ENGINE_CASES: EngineCase[] = [
	{ name: "exact single", original: "a\nb\nc\n", edits: [e("b", "B")] },
	{
		name: "exact multiline",
		original: SOURCE,
		edits: [e("\treturn JSON.parse(text) as Config;\n}", "\treturn parse(text);\n}")],
	},
	{
		name: "two disjoint edits",
		original: SOURCE,
		edits: [e("readConfig", "loadConfig"), e("writeConfig", "saveConfig")],
	},
	{ name: "overlap", original: "abcdef\n", edits: [e("abcd", "X"), e("cdef", "Y")] },
	{ name: "empty oldText single", original: "a\n", edits: [e("", "x")] },
	{ name: "empty oldText of two", original: "a\n", edits: [e("a", "b"), e("", "x")] },
	{ name: "duplicate single", original: "x = 1\nx = 1\n", edits: [e("x = 1", "x = 2")] },
	{ name: "duplicate of two", original: "y\nx = 1\nx = 1\n", edits: [e("y", "z"), e("x = 1", "x = 2")] },
	{ name: "no change single", original: "same\n", edits: [e("same", "same")] },
	{ name: "no change of two", original: "a b\n", edits: [e("a", "a"), e("b", "b")] },
	{ name: "not found, no hint", original: "abc\n", edits: [e("zzz", "b")] },
	{ name: "not found of two", original: "abc\n", edits: [e("abc", "d"), e("qqq", "r")] },
	{
		name: "hint: line differs",
		original: SOURCE,
		edits: [e("export function readConfig(path: string): Config {\n    const text = 1;", "x")],
	},
	{ name: "hint: file ends first", original: "one\ntwo", edits: [e("one\ntwo\nthree", "x")] },
	{ name: "hint: extra leading tab", original: "alpha\nbeta\n", edits: [e("\talpha\n\tbeta", "x")] },
	{ name: "hint: gutter prefix", original: "alpha\nbeta\n", edits: [e("1\talphA\n2\tbeta", "x")] },
	{ name: "hint: gutter only", original: "alpha\nbeta\ngamma\n", edits: [e("  12→alpha\n  13→beta", "x")] },
	{
		name: "hint: nearest region",
		original: SOURCE,
		edits: [e("export function writeConfg(path: string, cfg: Config): void {", "x")],
	},
	{ name: "hint: long line shown cut", original: `${LONG_LINE}\n`, edits: [e(`${LONG_LINE.slice(0, 190)}y";`, "x")] },
	{ name: "hint: blank oldText lines only", original: "a\n", edits: [e("\n  \n", "x")] },
	{ name: "curly quotes in file", original: "say “hi” now\n", edits: [e('say "hi" now', "bye")] },
	{ name: "curly single quotes", original: "it’s ‘ok’\n", edits: [e("it's 'ok'", "fine")] },
	{ name: "dashes and minus", original: "a – b — c − d\n", edits: [e("a - b - c - d", "x")] },
	{ name: "nbsp and thin spaces", original: "a\u00a0b\u2009c\u3000d\n", edits: [e("a b c d", "x")] },
	{ name: "trailing whitespace in file", original: "foo   \nbar\t\nbaz\n", edits: [e("foo\nbar", "q")] },
	{ name: "trailing whitespace in oldText", original: "foo\nbar\n", edits: [e("foo  \nbar ", "q")] },
	{ name: "nfkc ligature", original: "eﬀect ﬁle\n", edits: [e("effect file", "x")] },
	{ name: "nfkc fullwidth", original: "ＡＢＣ１２３\n", edits: [e("ABC123", "x")] },
	{ name: "nfkc compose", original: "cafe\u0301 menu\n", edits: [e("caf\u00e9 menu", "x")] },
	{ name: "nfkc decomposed needle", original: "caf\u00e9!\n", edits: [e("cafe\u0301!", "x")] },
	{ name: "grapheme emoji zwj", original: "a 👩‍💻 b – c\n", edits: [e("👩‍💻 b - c", "x")] },
	{ name: "grapheme flags", original: "🇺🇸🇫🇷 – x\n", edits: [e("🇫🇷 - x", "y")] },
	{ name: "grapheme combining marks", original: "n\u0303o – y\n", edits: [e("n\u0303o - y", "z")] },
	{ name: "astral fuzzy", original: "𝒜 – 𝐁\n", edits: [e("A - B", "q")] },
	{ name: "superscript nfkc", original: "x² + y³\n", edits: [e("x2 + y3", "q")] },
	{ name: "roman numeral nfkc", original: "chapter Ⅳ\n", edits: [e("chapter IV", "q")] },
	{ name: "fuzzy duplicate", original: "“a” “a”\n", edits: [e('"a"', "b")] },
	{ name: "fuzzy whitespace only differs", original: "a  b\n", edits: [e("a  b", "c")] },
	{ name: "replaceAll exact", original: "aaa", edits: [e("aa", "X", true)] },
	{ name: "replaceAll grows", original: "A A", edits: [e("A", "AA", true)] },
	{ name: "replaceAll quotes exact wins", original: '"A" “A” "A"', edits: [e('"A"', "B", true)] },
	{ name: "replaceAll quote fallback", original: "“A” “A”", edits: [e('"A"', "B", true)] },
	{ name: "replaceAll no trailing fuzz", original: "A  \nA  \n", edits: [e("A\n", "B\n", true)] },
	{ name: "replaceAll no nfkc", original: "ﬀ ﬀ", edits: [e("ff", "B", true)] },
	{ name: "mixed all and fuzzy", original: 'ﬀ\n"A" “A”', edits: [e('"A"', "B", true), e("ff", "C")] },
	{ name: "mixed all and exact overlap", original: "AB AB", edits: [e("AB", "X", true), e("B AB", "Y")] },
	{ name: "two replaceAll", original: "A “B” A “B” “C”", edits: [e("A", "LONG", true), e('"B"', "X", true)] },
	{ name: "replaceAll none found", original: "abc", edits: [e("zz", "y", true)] },
	{ name: "crlf file", original: "one\r\ntwo\r\nthree\r\n", edits: [e("two\nthree", "2\n3\n4")] },
	{ name: "crlf oldText on lf file", original: "one\ntwo\n", edits: [e("one\r\ntwo", "1\r\n2")] },
	{ name: "mixed endings", original: "a\r\nb\nc\r\nd\n", edits: [e("b\nc", "B\nC\nX")] },
	{ name: "lone cr file", original: "a\rb\rc", edits: [e("b", "B\nB2")] },
	{ name: "lone cr inside lf file", original: "a\rb\nc\n", edits: [e("c", "\nC")] },
	{ name: "edit at crlf end", original: "x\r\ny", edits: [e("y", "y\nz")] },
	{ name: "crlf seam", original: "a\rb", edits: [e("b", "\nb")] },
	{ name: "delete lines crlf", original: "1\r\n2\r\n3\r\n", edits: [e("2\n", "")] },
	{ name: "surrogate pairs exact", original: "x 😀 y 😀 z\n", edits: [e("y 😀", "w")] },
	{ name: "unicode whitespace trim in hint", original: "\u00a0keep\u2003\nnext\n", edits: [e("keep\nnope", "q")] },
	{ name: "bom-less utf8 fuzzy after crlf", original: "α – β\r\nγ\r\n", edits: [e("α - β\nγ", "δ")] },
	{ name: "tab trailing in oldText fuzzy", original: "k: v\n", edits: [e("k: v\t", "w")] },
	{ name: "empty file", original: "", edits: [e("a", "b")] },
	{ name: "newText with crlf", original: "a\nb\n", edits: [e("a", "x\r\ny")] },
	{ name: "path in errors", original: "a\n", edits: [e("zz", "y")], path: "src/deep/file name.ts" },
];
