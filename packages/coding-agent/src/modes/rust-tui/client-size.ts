import { Delayed } from "./delayed.ts";
import { DEFAULT_RENDER_WIDTH } from "./message-render.ts";

/** Columns and rows of the client's terminal, from its `terminal.size`; custom messages and widgets are drawn for it. */
/** How long a changed width or theme settles before the client's custom messages are drawn again. */
const REDRAW_DELAY_MS = 150;

export class ClientSize {
	columns = DEFAULT_RENDER_WIDTH;
	rows = 24;
	/** A `terminal.size` arrived: before it, the defaults stand and the client is not told a size. */
	known = false;

	private readonly redraw = new Delayed(REDRAW_DELAY_MS);

	/** `draw` runs when custom messages must be drawn again (width or theme moved). */
	private readonly draw: () => void;

	constructor(draw: () => void) {
		this.draw = draw;
	}

	/** Records a size; a changed width redraws. */
	set(columns: number, rows: number): void {
		if (rows > 0) this.rows = rows;
		this.known = true;
		if (!(columns > 0) || columns === this.columns) return;
		this.columns = columns;
		this.redrawLater();
	}

	/** A burst of changes sends one snapshot. */
	redrawLater(): void {
		this.redraw.again(this.draw);
	}

	cancel(): void {
		this.redraw.cancel();
	}
}
