import type { ConfigSnapshot } from "@octocodeai/octocode-contracts/config";
import { StateMark } from "../ui/StateMark.tsx";
import { EmptyState } from "../ui/primitives.tsx";
import type { SaveCredential } from "./CredentialEditor.tsx";
import type { SetProvider } from "./ProviderControls.tsx";
import { TestAll } from "./ProviderTest.tsx";
import type { SignInRequest } from "./SignIn.tsx";
import { TemplateProviderForm } from "./TemplateProviderForm.tsx";
import { type ConfigProviders, ProviderRow } from "./sources.tsx";

function ProviderGroup({
	title,
	rows,
	now,
	open,
	save,
	keychainAvailable,
	signIn,
	onSignedIn,
	setProvider,
}: {
	title: string;
	setProvider?: SetProvider;
	rows: ConfigProviders;
	now: number;
	open: boolean;
	save?: SaveCredential;
	keychainAvailable: boolean;
	signIn?: SignInRequest;
	onSignedIn: () => void;
}) {
	if (rows.length === 0) return null;
	return (
		<details className="config-group" open={open}>
			<summary>
				<h3>{title}</h3>
				<span className="count">{rows.length}</span>
			</summary>
			<ul className="row-list" aria-label={title}>
				{rows.map((row) => (
					<ProviderRow
						key={row.provider}
						row={row}
						now={now}
						save={save}
						keychainAvailable={keychainAvailable}
						signIn={signIn}
						onSignedIn={onSignedIn}
						setProvider={setProvider}
					/>
				))}
			</ul>
		</details>
	);
}

export function ProvidersPanel({
	snapshot,
	save,
	signIn,
	onSignedIn,
	setProvider,
}: {
	setProvider?: SetProvider;
	snapshot: ConfigSnapshot;
	save?: SaveCredential;
	signIn?: SignInRequest;
	onSignedIn: () => void;
}) {
	const configured = snapshot.providers.filter((row) => row.configured);
	const missing = snapshot.providers.filter((row) => !row.configured);
	return (
		<section className="panel" aria-labelledby="config-providers">
			<div className="panel-header">
				<h2 id="config-providers">Provider credentials</h2>
				<p className="muted">
					Configured means a credential source is present; access has not been verified. When several sources exist,
					this page does not say which one a request uses. {save && "A key you save here is not shown again."}
				</p>
				<p className="config-keychain">
					<StateMark state={snapshot.keychainAvailable ? "done" : "stopped"} size={12} />{" "}
					{snapshot.keychainAvailable ? "OS keychain available" : "No OS keychain available on this machine"}
				</p>
			</div>
			<TestAll />
			{setProvider && snapshot.providerTemplates && (
				<TemplateProviderForm
					templates={snapshot.providerTemplates}
					keychainAvailable={snapshot.keychainAvailable}
					set={setProvider}
				/>
			)}
			{snapshot.credentialsError && (
				<p className="callout tone-danger" role="alert">
					{snapshot.credentialsError}
				</p>
			)}
			{snapshot.providers.length === 0 ? (
				<EmptyState title="No providers">This build lists no model providers.</EmptyState>
			) : (
				<>
					{configured.length === 0 && (
						<p className="panel-empty muted">
							No provider has a credential yet. {signIn || save ? "Sign in or set a key below. " : ""}
							<code>/providers</code> in a terminal session does the same.
						</p>
					)}
					<ProviderGroup
						title="Configured"
						rows={configured}
						now={snapshot.generatedAt}
						open
						save={save}
						keychainAvailable={snapshot.keychainAvailable}
						signIn={signIn}
						onSignedIn={onSignedIn}
						setProvider={setProvider}
					/>
					<ProviderGroup
						title="Not configured"
						rows={missing}
						now={snapshot.generatedAt}
						open={configured.length === 0}
						save={save}
						keychainAvailable={snapshot.keychainAvailable}
						signIn={signIn}
						onSignedIn={onSignedIn}
						setProvider={setProvider}
					/>
				</>
			)}
		</section>
	);
}
