#!/usr/bin/env bash
# Starts octocode from this checkout's build. Arguments pass through: ./start.sh --help
set -euo pipefail

self="${BASH_SOURCE[0]}"
# Follow the ~/.local/bin/octocode symlink install.sh makes back to this checkout.
while [[ -L "$self" ]]; do
	link="$(readlink "$self")"
	[[ "$link" == /* ]] && self="$link" || self="$(dirname -- "$self")/$link"
done
root="$(cd -- "$(dirname -- "$self")" && pwd -P)"
cli="$root/packages/coding-agent/dist/bundle/cli.js"
tui="${OCTOCODE_RUST_TUI_BIN:-$root/target/release/octocode-tui}"
core="${OCTOCODE_RUST_CORE_ADDON:-$root/target/release/octocode-core.node}"

missing=()
[[ -f "$cli" ]] || missing+=("$cli")
[[ -x "$tui" ]] || missing+=("$tui")
[[ -f "$core" ]] || missing+=("$core")
if ((${#missing[@]} > 0)); then
	printf 'start.sh: not built (missing: %s); run ./install.sh\n' "${missing[*]}" >&2
	exit 1
fi

# The terminal UI program is the process: it runs Node (OCTOCODE_CLI) as its host, or replaces itself with Node for
# print, RPC, commands and piped input.
export OCTOCODE_CLI="$cli"
if [[ -z "${OCTOCODE_NODE:-}" ]] && node_bin="$(command -v node 2>/dev/null)"; then
	export OCTOCODE_NODE="$node_bin"
fi
exec "$tui" "$@"
