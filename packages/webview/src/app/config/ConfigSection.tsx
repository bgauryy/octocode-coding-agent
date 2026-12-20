import { type ReactNode, useEffect, useRef } from "react";

const CONFIG_SECTION_IDS = [
	"sources",
	"providers",
	"settings",
	"routes",
	"mcp",
	"harness",
	"runners",
	"security",
	"tools",
	"research",
] as const;

export type ConfigSectionId = (typeof CONFIG_SECTION_IDS)[number];

/** Wraps one Settings panel so `#settings?section=<id>` scrolls straight to its `<section>` once loaded. */
export function ConfigSection({
	id,
	activeSection,
	children,
}: {
	id: ConfigSectionId;
	activeSection?: string;
	children: ReactNode;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const focus = activeSection === id;
	useEffect(() => {
		if (!focus || !ref.current) return;
		const target = ref.current.querySelector("section") ?? ref.current;
		target.scrollIntoView?.({ block: "start" });
	}, [focus]);
	return (
		<div ref={ref} data-config-section={id}>
			{children}
		</div>
	);
}
