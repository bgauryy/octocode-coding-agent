#!/usr/bin/env node
/**
 * Generates a production Homebrew Tap formula (`Formula/octocode.rb`) for `@octocodeai/octocode-agent`.
 *
 * Usage:
 *   node scripts/release/generate-homebrew-formula.mjs [--version <x.y.z>] [--tarball <path-or-url>] [--url <url>] [--sha256 <hex>] [--out <Formula/octocode.rb>]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { execNpmSync } from "../lib/npm-command.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_NAME = "@octocodeai/octocode-agent";
const DEFAULT_HOMEPAGE = "https://github.com/bgauryy/octocodecode";
const DEFAULT_DESC = "Coding agent CLI with native tools, subagents, and session management";
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function defaultTarballUrl(version, packageName = PACKAGE_NAME) {
	const unscoped = packageName.startsWith("@") ? packageName.split("/")[1] : packageName;
	return `https://registry.npmjs.org/${packageName}/-/${unscoped}-${version}.tgz`;
}

export function sha256Hex(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

function isRemoteUrl(value) {
	return /^https?:\/\//i.test(value) || /^file:\/\//i.test(value);
}

async function fetchBytes(url, expectedIntegrity) {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Failed to download tarball ${url}: HTTP ${response.status} ${response.statusText}`);
	}
	const bytes = Buffer.from(await response.arrayBuffer());
	if (expectedIntegrity?.startsWith("sha512-")) {
		const actualIntegrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
		if (actualIntegrity !== expectedIntegrity) {
			throw new Error(`Downloaded tarball integrity mismatch for ${url}: expected ${expectedIntegrity}`);
		}
	}
	return bytes;
}

export async function resolveFormulaSource({ version, tarball, url, sha256, root = repoRoot, viewPackageDist } = {}) {
	const manifest = JSON.parse(readFileSync(join(root, "packages", "coding-agent", "package.json"), "utf8"));
	const resolvedVersion = version ?? manifest.version;
	if (!resolvedVersion) throw new Error("Missing package version");

	if (sha256 !== undefined && !SHA256_RE.test(sha256)) {
		throw new Error(`Invalid --sha256 "${sha256}": expected 64 hexadecimal characters`);
	}

	let resolvedUrl = url;
	let resolvedSha256 = sha256?.toLowerCase();

	if (tarball) {
		if (isRemoteUrl(tarball)) {
			resolvedUrl ??= tarball;
			if (!resolvedSha256) {
				const bytes = tarball.startsWith("file://") ? readFileSync(fileURLToPath(tarball)) : await fetchBytes(tarball);
				resolvedSha256 = sha256Hex(bytes);
			}
		} else {
			const localPath = resolve(tarball);
			if (!existsSync(localPath)) {
				throw new Error(`Local tarball does not exist: ${localPath}`);
			}
			const computed = sha256Hex(readFileSync(localPath));
			if (resolvedSha256 && resolvedSha256 !== computed) {
				throw new Error(`--sha256 (${resolvedSha256}) does not match local tarball ${localPath} (${computed})`);
			}
			resolvedSha256 = computed;
			resolvedUrl ??= defaultTarballUrl(resolvedVersion, manifest.name);
		}
	} else if (resolvedSha256) {
		resolvedUrl ??= defaultTarballUrl(resolvedVersion, manifest.name);
	} else {
		const queryDist =
			viewPackageDist ??
			((pkgSpec) => {
				const raw = execNpmSync(["view", pkgSpec, "dist", "--json"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				}).trim();
				return raw ? JSON.parse(raw) : undefined;
			});
		let dist;
		try {
			dist = queryDist(`${manifest.name}@${resolvedVersion}`);
		} catch (error) {
			const output = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}`;
			if (output.includes("E404") || output.includes("404 Not Found")) {
				throw new Error(
					`${manifest.name}@${resolvedVersion} is not published on npm yet. Pass --tarball <path> (or --sha256 <hex>) to generate from a staged tarball.`,
					{ cause: error },
				);
			}
			throw error;
		}
		if (!dist?.tarball) {
			throw new Error(`npm did not return a tarball URL for ${manifest.name}@${resolvedVersion}`);
		}
		resolvedUrl ??= dist.tarball;
		const bytes = await fetchBytes(dist.tarball, dist.integrity);
		resolvedSha256 = sha256Hex(bytes);
	}

	return {
		version: resolvedVersion,
		tarballUrl: resolvedUrl,
		sha256: resolvedSha256,
		license: manifest.license ?? "MIT",
	};
}

export function renderHomebrewFormula({
	version,
	tarballUrl,
	sha256,
	homepage = DEFAULT_HOMEPAGE,
	desc = DEFAULT_DESC,
	license = "MIT",
}) {
	if (!version) throw new Error("renderHomebrewFormula requires version");
	if (!tarballUrl) throw new Error("renderHomebrewFormula requires tarballUrl");
	if (!sha256 || !SHA256_RE.test(sha256)) {
		throw new Error("renderHomebrewFormula requires a 64-character hex sha256");
	}
	const normalizedSha = sha256.toLowerCase();
	const needsExplicitVersion = !tarballUrl.endsWith(`-${version}.tgz`);
	const versionLine = needsExplicitVersion ? `  version "${version}"\n` : "";

	return `class Octocode < Formula
  desc "${desc}"
  homepage "${homepage}"
  url "${tarballUrl}"
${versionLine}  sha256 "${normalizedSha}"
  license "${license}"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args

    (bin/"octocode").write <<~SH
      #!/bin/sh
      export OCTOCODE_NODE="#{Formula["node"].opt_bin}/node"
      export OCTOCODE_CLI="#{libexec}/lib/node_modules/@octocodeai/octocode-agent/dist/bundle/cli.js"
      export PATH="#{Formula["node"].opt_bin}:$PATH"

      os="$(uname -s | tr '[:upper:]' '[:lower:]')"
      arch="$(uname -m)"
      case "$arch" in
        arm64|aarch64) arch="arm64" ;;
        x86_64|amd64) arch="x64" ;;
      esac
      pkg_key="\${os}-\${arch}"
      tui_hoisted="#{libexec}/lib/node_modules/@octocodeai/octocode-agent-\${pkg_key}/bin/octocode-tui"
      tui_nested="#{libexec}/lib/node_modules/@octocodeai/octocode-agent/node_modules/@octocodeai/octocode-agent-\${pkg_key}/bin/octocode-tui"
      tui_bundled="#{libexec}/lib/node_modules/@octocodeai/octocode-agent/dist/native/rust/\${pkg_key}/octocode-tui"
      for candidate in "$tui_hoisted" "$tui_nested" "$tui_bundled"; do
        if [ -x "$candidate" ]; then
          exec "$candidate" "$@"
        fi
      done
      exec "#{Formula["node"].opt_bin}/node" "$OCTOCODE_CLI" "$@"
    SH
    (bin/"octocode").chmod 0755

    (bin/"octocode-api").write <<~SH
      #!/bin/sh
      export OCTOCODE_NODE="#{Formula["node"].opt_bin}/node"
      export OCTOCODE_CLI="#{libexec}/lib/node_modules/@octocodeai/octocode-agent/dist/bundle/cli.js"
      export PATH="#{Formula["node"].opt_bin}:$PATH"
      exec "#{Formula["node"].opt_bin}/node" "#{libexec}/lib/node_modules/@octocodeai/octocode-agent/dist/bundle/octocode-api.js" "$@"
    SH
    (bin/"octocode-api").chmod 0755
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/octocode --version")
  end
end
`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({
		options: {
			version: { type: "string" },
			tarball: { type: "string" },
			url: { type: "string" },
			sha256: { type: "string" },
			out: { type: "string" },
		},
	});
	const source = await resolveFormulaSource({
		version: values.version,
		tarball: values.tarball,
		url: values.url,
		sha256: values.sha256,
	});
	const formula = renderHomebrewFormula(source);
	if (values.out) {
		const outPath = resolve(values.out);
		mkdirSync(dirname(outPath), { recursive: true });
		writeFileSync(outPath, formula);
		console.log(`Wrote Homebrew formula for ${PACKAGE_NAME}@${source.version} -> ${outPath}`);
	} else {
		process.stdout.write(formula);
	}
}
