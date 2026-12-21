# Repository scripts

Everything here is reached from a root `yarn run` entry or imported by one. Each module's test sits beside it (`*.test.mjs`, `*.test.ts`) and runs with `yarn run test:scripts`. The verify table is in [DEVELOPMENT.md](../DEVELOPMENT.md#verify).

| Folder     | Holds                                                                                               | Run with                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `build/`   | Rust and TypeScript build, the coding-agent bundle and its assets, the webview page bundle, favicon | `build`, `build:offline`, `build:rust`, `build:rust-napi`, `generate:workspace`, `generate:favicon`      |
| `check/`   | `yarn run check` runner and the boundary, link, test-trust and smoke checks it runs                 | `check`, `check:*`                                                                                       |
| `release/` | Versioning, publish gates, platform package staging, Homebrew formula generation, packed-package install checks, installer lock (`install-lock/`) | `release:*`, `release:homebrew`, `version:*`, `publish`, `publish:dry`, `stage:platform-package`, `check:package-install`, `install-lock:coding-agent` |
| `test/`    | Test launchers, `cargo test` wrapper and the host's one-full-run lock                               | `test`, `test:rust`, `./test.sh`                                                                         |
| `lib/`     | Yarn and npm launchers and the source-workspace map shared by the folders above                     | none (imported)                                                                                          |
| `bench/`   | Startup timing and RSS benchmark in an isolated tmux session                                        | `bench:startup`                                                                                          |

`publish.mjs` gates on a clean tree, dependency versions on npm, staged `@octocodeai/octocode-agent-<os>-<arch>` platform packages under `dist/platform-packages/` (`stage:platform-package [--target <rust-triple>]`), tarball checks (`publish-stage.mjs`) and an install plus a real session from the tarball (`publish-preflight.mjs`). `generate-homebrew-formula.mjs` (`yarn run release:homebrew`) writes `Formula/octocode.rb` from npm or a staged `--tarball`. The installer lock is described in [install-lock](../packages/coding-agent/install-lock/README.md).

At the repository root, `install.sh` prepares a checkout and `start.sh` runs its build; `test.sh` runs every test in isolation and `octocode-test.sh` runs the agent from source.
