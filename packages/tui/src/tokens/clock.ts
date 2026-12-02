/**
 * The animation clock has one owner, `@octocodeai/octocode-common/terminal-colors`: reduced motion set here freezes the
 * theme's lights and shimmer too, and every animation on screen shares one timer.
 */
export {
	animationClock,
	spinnerFrame,
	type AnimationClock,
	type AnimationKind,
	type AnimationSubscription,
} from "@octocodeai/octocode-common/terminal-colors";
