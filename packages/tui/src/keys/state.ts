let kittyProtocolActive = false;

/**
 * Set the global Kitty keyboard protocol state.
 * Set when the terminal reports keyboard protocol support.
 */
export function setKittyProtocolActive(active: boolean): void {
	kittyProtocolActive = active;
}

/**
 * Query whether Kitty keyboard protocol is currently active.
 */
export function isKittyProtocolActive(): boolean {
	return kittyProtocolActive;
}
