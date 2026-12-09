import type { ApplicationEvent } from "@octocodeai/octocode-contracts";
import { cloneApplicationEvent } from "../clone-event.ts";
import { SlimFeed } from "./slim-feed.ts";
import { loadRustCoreNapi, type ApplicationProjection, type ProjectionDisplay } from "../../rust-core/napi-bridge.ts";

/** A tool's own `display()` function, as the session's renderers hold it. */
type DisplayFunction = (input: never) => unknown;

/** The display callback of the Rust projection: a tool's own `display()` drawn from its JSON input. */
export function projectionDisplay(displays: (toolName: string) => DisplayFunction | undefined): ProjectionDisplay {
	return (toolName, input) => {
		const display = displays(toolName);
		if (!display) return null;
		try {
			return JSON.stringify(display(JSON.parse(input) as never));
		} catch (error) {
			return JSON.stringify({ error: String(error) });
		}
	};
}

/** The value that turns shadow mode on: a development switch, off unless set. */
export const PROJECTION_SHADOW_ENV = "OCTOCODE_PROJECTION_SHADOW";

/** Clock readings and random ids differ between two projections of one run; everything else must be equal. */
function normalizeShadowLine(line: string): string {
	return line
		.replace(/"(at|startedAt|until)":\d+/g, '"$1":0')
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
}

class ProjectionShadowMismatch extends Error {}

/**
 * The Rust projection running beside the TypeScript one. The TypeScript projection stays authoritative: each session
 * event goes to both, and the events the Rust one makes for it must equal, as text, the events the TypeScript one
 * published for it. After the first difference, or an event the Rust port does not show yet, the shadow stops and
 * says so once through `report`.
 */
export class RustProjectionShadow {
	private stopped = false;
	private readonly display: ProjectionDisplay;
	private readonly projection: ApplicationProjection;
	private readonly feed = new SlimFeed();
	private readonly report: (error: Error) => void;

	private constructor(
		projection: ApplicationProjection,
		displays: (toolName: string) => DisplayFunction | undefined,
		report: (error: Error) => void,
	) {
		this.projection = projection;
		this.report = report;
		this.display = projectionDisplay(displays);
	}

	/** The shadow of a session when the switch is on and the addon has the projection; otherwise nothing. */
	static create(
		sessionId: string,
		displays: (toolName: string) => DisplayFunction | undefined,
		report: (error: Error) => void,
		env: NodeJS.ProcessEnv = process.env,
	): RustProjectionShadow | undefined {
		if (env[PROJECTION_SHADOW_ENV] !== "1") return undefined;
		const addon = loadRustCoreNapi();
		if (!addon?.ApplicationProjection) return undefined;
		return new RustProjectionShadow(new addon.ApplicationProjection(sessionId, "shadow", false), displays, report);
	}

	/** The test double of the addon's projection, for the shadow's own tests. */
	static with(
		projection: ApplicationProjection,
		displays: (toolName: string) => DisplayFunction | undefined,
		report: (error: Error) => void,
	): RustProjectionShadow {
		return new RustProjectionShadow(projection, displays, report);
	}

	/** Saved messages the session already had when the TypeScript projection hydrated from them. */
	hydrate(messages: unknown[]): void {
		this.guarded(() => this.projection.hydrate(JSON.stringify(messages), this.display));
	}

	/** One session event and the events the TypeScript projection published for it, in order. */
	compare(event: unknown, published: readonly ApplicationEvent[]): void {
		this.guarded(() => {
			const step = this.projection.receive(JSON.stringify(this.feed.next(event)), this.display);
			const expected = published.map((each) => normalizeShadowLine(JSON.stringify(cloneApplicationEvent(each))));
			const got = step.events.map(normalizeShadowLine);
			const at = expected.findIndex((line, index) => line !== got[index]);
			if (at >= 0 || expected.length !== got.length)
				throw new ProjectionShadowMismatch(
					`Rust projection differs on ${(event as { type?: string }).type ?? "event"}: event ${Math.max(at, 0)} ` +
						`TypeScript ${expected[Math.max(at, 0)] ?? "(none)"} Rust ${got[Math.max(at, 0)] ?? "(none)"}`,
				);
		});
	}

	private guarded(work: () => void): void {
		if (this.stopped) return;
		try {
			work();
		} catch (error) {
			this.stopped = true;
			this.report(error instanceof Error ? error : new Error(String(error)));
		}
	}
}
