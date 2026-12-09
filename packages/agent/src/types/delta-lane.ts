/**
 * The runtime's delta lane of an agent's runs: text and thinking deltas of a streamed message go to the host's
 * application projection inside the runtime instead of crossing to the agent's listeners as `message_update` events.
 * Only a lane no listener needs may be active; the first delta and one in every 250 ms still cross as events.
 */
export interface DeltaLaneConfig {
	/** The lane's name in the runtime's registry (`ApplicationProjection.openLane`). */
	id: string;
	/** Read when a message starts: whether this message's deltas go through the lane. */
	active: () => boolean;
}
