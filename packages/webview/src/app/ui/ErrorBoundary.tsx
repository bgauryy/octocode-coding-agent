import { Component, type ReactNode } from "react";
import { Button } from "./primitives.tsx";

interface Props {
	children: ReactNode;
	/** Names what failed to render, for the fallback text. */
	label: string;
	/** A whole view may retry in place while its navigation stays available. */
	retry?: boolean;
}

/** Contains a render error to its subtree: one bad row shows a message in its place instead of unmounting the app. */
export class ErrorBoundary extends Component<Props, { error: Error | undefined }> {
	override state: { error: Error | undefined } = { error: undefined };

	static getDerivedStateFromError(error: unknown): { error: Error } {
		return { error: error instanceof Error ? error : new Error(String(error)) };
	}

	override render(): ReactNode {
		const { error } = this.state;
		if (!error) return this.props.children;
		if (this.props.retry)
			return (
				<section className="empty-state">
					<div role="alert">
						<h2 className="empty-title">{this.props.label} could not be displayed</h2>
						<p className="empty-text">{error.message}</p>
					</div>
					<p className="empty-text">Try again, or open another view from the navigation.</p>
					<Button onClick={() => this.setState({ error: undefined })}>Try again</Button>
				</section>
			);
		return (
			<p role="alert" className="muted">
				{this.props.label} could not be displayed: {error.message}
			</p>
		);
	}
}
