/** Columns and rows of the client's terminal, from its `terminal.size`; widgets are drawn for it. */
const DEFAULT_COLUMNS = 100;

export class ClientSize {
	columns = DEFAULT_COLUMNS;
	rows = 24;
	/** A `terminal.size` arrived: before it, the defaults stand and the client is not told a size. */
	known = false;

	/** Records a size. */
	set(columns: number, rows: number): void {
		if (rows > 0) this.rows = rows;
		this.known = true;
		if (columns > 0) this.columns = columns;
	}
}
