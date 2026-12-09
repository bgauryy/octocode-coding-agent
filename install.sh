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

# version_ge A B: true when dotted version A >= B.
version_ge() {
	[[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n 1)" == "$2" ]]
}

command -v node >/dev/null || fail "node not found; install Node.js (see .node-version)"
node_required="$(node -p 'require("./package.json").engines.node.replace(/^[^0-9]*/, "")')"
node_have="$(node -p 'process.versions.node')"
version_ge "$node_have" "$node_required" || fail "Node.js $node_required or newer is required (found $node_have)"
node_line="$(tr -d '[:space:]' <.node-version)"
[[ "${node_have%%.*}" == "${node_line%%.*}" ]] || fail "Node.js ${node_line%%.*}.x is required (found $node_have)"

if ! command -v yarn >/dev/null; then
	command -v corepack >/dev/null || fail "yarn not found and corepack is missing; install Node.js with corepack"
	corepack enable || fail "corepack enable failed; run it with the permissions Node.js needs, or install yarn"
fi

command -v cargo >/dev/null || fail "cargo not found; install Rust from https://rustup.rs"
rust_required="$(sed -n 's/^rust-version *= *"\(.*\)"/\1/p' Cargo.toml | head -n 1)"
rust_have="$(rustc --version | awk '{print $2}')"
[[ -n "$rust_required" ]] || fail "rust-version missing in Cargo.toml"
version_ge "$rust_have" "$rust_required" || fail "Rust $rust_required or newer is required (found $rust_have); run: rustup update"

# The other @octocodeai packages come from npm; only the sandbox runtime fork is linked from a sibling checkout.
[[ -d ../octocode-sandbox-runtime ]] || fail "missing sibling checkout ../octocode-sandbox-runtime (see DEVELOPMENT.md, Run from source)"

yarn install --immutable
yarn build

# Put `octocode` on PATH as a symlink to this checkout's start.sh; remove it with: rm ~/.local/bin/octocode
bin_dir="$HOME/.local/bin"
mkdir -p "$bin_dir"
ln -sf "$PWD/start.sh" "$bin_dir/octocode"
case ":$PATH:" in
*":$bin_dir:"*) ;;
*) printf 'Note: %s is not on PATH; add it to your shell profile.\n' "$bin_dir" ;;
esac

printf '\nBuilt. Run: octocode (or ./start.sh)\n'
