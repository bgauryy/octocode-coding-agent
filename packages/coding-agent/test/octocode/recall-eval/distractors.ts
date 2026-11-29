import type { BacklogSpec, MemorySpec, SegmentSpec } from "./corpus-data.ts";

/**
 * Deterministic filler that shares ordinary words with the gold facts (login, theme, retry, lock, server...) but none
 * of their rare terms, so ranking has competition. Built from fixed word lists, no randomness.
 */
const TOPICS = [
	"login",
	"theme",
	"retry",
	"lock",
	"server",
	"export",
	"locale",
	"budget",
	"index",
	"route",
	"cache",
	"token",
];
const ACTIONS = ["reviewed", "discussed", "measured", "documented", "postponed", "compared"];
const OBJECTS = [
	"the page copy",
	"button wording",
	"a sample report",
	"the settings screen",
	"log output",
	"the help text",
];

const NAMES = [
	"amber",
	"birch",
	"cobalt",
	"dune",
	"ember",
	"fjord",
	"granite",
	"harbor",
	"indigo",
	"juniper",
	"kestrel",
	"lagoon",
	"meadow",
	"nectar",
	"onyx",
	"prairie",
	"quartz",
	"raven",
	"sierra",
	"tundra",
	"umber",
	"velvet",
	"willow",
	"yarrow",
];

const line = (n: number): string => {
	const topic = TOPICS[n % TOPICS.length];
	const topic2 = TOPICS[(n * 5 + 3) % TOPICS.length];
	return `${NAMES[n % NAMES.length]} team: we ${ACTIONS[n % ACTIONS.length]} ${OBJECTS[(n * 7) % OBJECTS.length]} for the ${topic} work and the ${topic2} work.`;
};

export const DISTRACTOR_SEGMENTS: SegmentSpec[] = Array.from({ length: 24 }, (_, n) => ({
	key: `d-seg-${n}`,
	tldr: `Notes on ${TOPICS[n % TOPICS.length]} and ${TOPICS[(n + 4) % TOPICS.length]}`,
	topics: [TOPICS[n % TOPICS.length], TOPICS[(n + 1) % TOPICS.length]],
	modifiedFiles: [`packages/misc/src/area${n}/module${n}.ts`],
	passages: [line(n), line(n + 11)],
}));

export const DISTRACTOR_MEMORIES: MemorySpec[] = Array.from({ length: 16 }, (_, n) => ({
	key: `d-mem-${n}`,
	title: `${NAMES[n]} ${TOPICS[n % TOPICS.length]} note`,
	body: `${NAMES[n]} ${TOPICS[(n + 5) % TOPICS.length]} ${NAMES[(n + 7) % NAMES.length]} ${OBJECTS[n % OBJECTS.length]} ${NAMES[(n + 13) % NAMES.length]} ${NAMES[(n + 17) % NAMES.length]} ${ACTIONS[n % ACTIONS.length]}.`,
	kind: "fact" as const,
}));

export const DISTRACTOR_BACKLOG: BacklogSpec[] = Array.from({ length: 16 }, (_, n) => ({
	key: `d-bl-${n}`,
	title: `Review ${TOPICS[n % TOPICS.length]} wording ${n}`,
	goal: `The ${TOPICS[(n + 2) % TOPICS.length]} screen text is reviewed`,
	why: line(n + 5),
	tags: [TOPICS[n % TOPICS.length]],
	paths: [`packages/misc/src/area${n}/module${n}.ts`],
}));
