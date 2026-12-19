#!/usr/bin/env bash
# Prepares this checkout: checks prerequisites, installs dependencies and builds the Rust core and the TypeScript packages.
# Safe to rerun. Start the result with ./start.sh.
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
cd -- "$root"

fail() {
	printf 'install.sh: %s\n' "$1" >&2
	exit 1
}

# version_ge A B: true when dotted version A >= B (ignoring any pre-release suffix).
version_ge() {
	awk -v a="${1%%-*}" -v b="${2%%-*}" '
		BEGIN {
			na = split(a, av, "."); nb = split(b, bv, ".");
			n = na > nb ? na : nb;
			for (i = 1; i <= n; i++) {
				ai = (i <= na && av[i] ~ /^[0-9]+$/) ? av[i] + 0 : 0;
				bi = (i <= nb && bv[i] ~ /^[0-9]+$/) ? bv[i] + 0 : 0;
				if (ai != bi) exit (ai > bi ? 0 : 1);
			}
			exit 0;
		}
	'
}

command -v node >/dev/null || fail "node not found; install Node.js 24.15 or newer (https://nodejs.org)"
node_required="$(node -p 'require("./package.json").engines.node.replace(/^[^0-9]*/, "")')"
node_have="$(node -p 'process.versions.node')"
version_ge "$node_have" "$node_required" || fail "Node.js $node_required or newer is required (found $node_have)"

if ! command -v yarn >/dev/null; then
	if command -v corepack >/dev/null; then
		corepack enable || fail "corepack enable failed; run it with the permissions Node.js needs, or install yarn"
	fi
	command -v yarn >/dev/null || fail "yarn not found; install Yarn (e.g. npm install -g corepack && corepack enable)"
fi

command -v cargo >/dev/null || fail "cargo not found; install Rust from https://rustup.rs"
command -v rustc >/dev/null || fail "rustc not found; install Rust from https://rustup.rs"
rust_required="$(sed -n 's/^rust-version *= *"\(.*\)"/\1/p' Cargo.toml | head -n 1)"
rust_have="$(rustc --version | awk '{print $2}')"
[[ -n "$rust_required" ]] || fail "rust-version missing in Cargo.toml"
version_ge "$rust_have" "$rust_required" || fail "Rust $rust_required or newer is required (found $rust_have); run: rustup update"

# The other @octocodeai packages come from npm; only the sandbox runtime fork is linked from a sibling checkout.
[[ -d ../octocode-sandbox-runtime ]] || fail "missing sibling checkout ../octocode-sandbox-runtime (see DEVELOPMENT.md, Run from source)"
[[ -d ../octocode-sandbox-runtime/dist ]] || fail "../octocode-sandbox-runtime is not built; run: (cd ../octocode-sandbox-runtime && npm ci && npm run build)"

yarn install --immutable
yarn build

missing=()
[[ -f "$root/packages/coding-agent/dist/bundle/cli.js" ]] || missing+=("packages/coding-agent/dist/bundle/cli.js")
[[ -x "$root/target/release/octocode-tui" ]] || missing+=("target/release/octocode-tui")
[[ -f "$root/target/release/octocode-core.node" ]] || missing+=("target/release/octocode-core.node")
((${#missing[@]} == 0)) || fail "build finished without expected artifacts: ${missing[*]}"

chmod +x "$root/start.sh"

# Put `octocode` on PATH as a symlink to this checkout's start.sh; remove it with: rm ~/.local/bin/octocode
bin_dir="${OCTOCODE_BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$bin_dir"
ln -sf "$root/start.sh" "$bin_dir/octocode"
case ":$PATH:" in
*":$bin_dir:"*) ;;
*) printf 'Note: %s is not on PATH; add it to your shell profile.\n' "$bin_dir" ;;
esac

printf '\nBuilt. Run: octocode (or ./start.sh)\n'
