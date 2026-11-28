import type { ConfigRoutes } from "@octocodeai/octocode-contracts/config";

/** What each subagent purpose and profile runs on and what chose it, as the host states it. Read-only. */
export function RoutesPanel({ routes }: { routes: ConfigRoutes }) {
	const purposes = [
		["small", routes.small],
		["medium", routes.medium],
		["large", routes.large],
	] as const;
	return (
		<section className="panel" aria-labelledby="config-routes">
			<div className="panel-header">
				<h2 id="config-routes">Subagent models</h2>
				<p className="muted">
					What each purpose and profile runs on for the startup model <code>{routes.sessionModel}</code>; the note in
					parentheses says what chose it. Change them with <code>subagents.models</code> or in a profile.
				</p>
			</div>
			<ul className="row-list" aria-label="Purposes">
				{purposes.map(([name, runs]) => (
					<li key={name} className="config-row">
						<div className="config-row-head">
							<code className="config-name">{name}</code>
							<span>{runs}</span>
						</div>
					</li>
				))}
			</ul>
			{routes.profiles.length > 0 && (
				<ul className="row-list" aria-label="Profiles">
					{routes.profiles.map((profile) => (
						<li key={profile.name} className="config-row">
							<div className="config-row-head">
								<code className="config-name">{profile.name}</code>
								<span>{profile.runs}</span>
							</div>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
