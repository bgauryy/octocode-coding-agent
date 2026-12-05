import { type ReactNode, useEffect, useRef } from "react";
import { cx } from "../ui/primitives.tsx";

/**
 * A native disclosure. Escape restores focus to its summary. Leaving the panel or choosing a menu action dismisses it.
 */
export function Popover({
	summary,
	label,
	title,
	className,
	panelClassName,
	children,
}: {
	summary: ReactNode;
	label?: string;
	title?: string;
	className?: string;
	panelClassName?: string;
	children: ReactNode;
}) {
	const ref = useRef<HTMLDetailsElement>(null);
	useEffect(() => {
		const outside = (event: PointerEvent) => {
			const menu = ref.current;
			if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, []);
	return (
		// oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape from the summary or any panel control dismisses this native disclosure.
		<details
			className="menu-pop"
			ref={ref}
			onKeyDown={(event) => {
				const menu = event.currentTarget;
				if (!menu.open || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
				event.preventDefault();
				menu.open = false;
				menu.querySelector("summary")?.focus();
			}}
			onBlur={(event) => {
				if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget))
					event.currentTarget.open = false;
			}}
		>
			<summary className={cx("btn", className)} aria-label={label} title={title}>
				{summary}
			</summary>
			{/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- delegates a click on a real button inside; the keyboard activates that button */}
			<div
				className={cx("menu-panel", panelClassName)}
				onClick={(event) => {
					if (event.target instanceof Element && event.target.closest("[data-menu-item]") && ref.current)
						ref.current.open = false;
				}}
			>
				{children}
			</div>
		</details>
	);
}
