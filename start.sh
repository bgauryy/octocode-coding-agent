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

if [[ ! -f "$cli" || ! -x "$tui" || ! -f "$root/target/release/octocode-core.node" ]]; then
	printf 'start.sh: not built; run ./install.sh\n' >&2
	exit 1
fi

# The terminal UI program is the process: it runs Node (OCTOCODE_CLI) as its host, or replaces itself with Node for
# print, RPC, commands and piped input.
export OCTOCODE_CLI="$cli"
exec "$tui" "$@"
