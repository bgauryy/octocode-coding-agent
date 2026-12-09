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

if [[ ! -f "$cli" || ! -f "$root/target/release/octocode-core.node" ]]; then
	printf 'start.sh: not built; run ./install.sh\n' >&2
	exit 1
fi

exec node "$cli" "$@"
