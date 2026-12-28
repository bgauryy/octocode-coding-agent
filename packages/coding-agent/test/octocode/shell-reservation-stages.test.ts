import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { onlyAllowedReaders } from "../../src/octocode/team/reservation-readers.ts";
import { parsedShell } from "../../src/octocode/permission/shell/commands.ts";
import { reservationTargets, shellParserReady } from "../../src/octocode/permission/shell/mutation.ts";
import { readOnlyCommand } from "../../src/octocode/permission/shell/read-only.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * Read-only commands the reservation gate refused while a peer held a path, as agents wrote them (paths shortened):
 * `sed -n` and `awk` whose script the guard reads, `find` with literal words, `stat`, `du`, `uptime`, `wc < $f`,
 * `xargs wc`, same-line variables, integer arithmetic in a sed address, and functions that only run readers.
 * Writes, a script or word that an expansion could turn into a writing form, and unknown programs stay refused.
 */
const READ_ONLY = [
	"cd src; sed -n 1,60p compaction-check.ts | cut -c1-200; rg -n 'runAuto|willRetry' *.ts | head -30",
	"for d in files timer wake; do echo \"== $d\"; find $d -name '*.ts' 2>/dev/null | xargs wc -l 2>/dev/null | tail -n 40; done",
	"find ~/.cursor/projects -maxdepth 3 -name '*.md' | head",
	"cd /Users/dev/code; wc -c < $f 2>/dev/null; stat -f '%Sm' $f; uptime",
	'for f in .octa .context FINDINGS.md; do echo "$f size=$(du -sk "$f" 2>/dev/null | cut -f1) tracked=$(git ls-files "$f" | wc -l)"; done',
	"awk -F: '{s+=$NF} END{print s+0}' list.txt",
	"awk -v s=3 '/^##/ {print NR; exit}' notes.md",
	"P=packages/coding-agent/src; sed -n 220,235p $P/main/session-manager.ts; rg -n 'acp' $P/main/*.ts -l | head",
	'p(){ echo "== $1"; shift; rg -n "$@" --glob \'!**/*.test.ts\' 2>/dev/null | head -4; }; set +e; p "retry" "Connection closed" ai/src mcp/src; p "x" "y" ai/src/api/anthropic*',
	'L(){ rg -n "" "$1" | rg "^($2):" ; echo "--- $1"; }; L db/src/schema.ts "132|229"',
	"for f in a b; do wc -l < core/$f.ts; done",
];
const REFUSED = [
	// A write form, however the rest reads.
	"sed -i s/a/b/ src/a.ts",
	"sed -n '1,5w out.txt' f.ts",
	"sed '1e rm -rf x' f.ts",
	"sed -n 1,5p f.ts > out.txt",
	"sed -n 1,5p f.ts | tee out.txt",
	'w(){ printf "%s\\n" "$2" > "$1"; }; w src/a.ts hi',
	'p(){ rm "$1"; }; p x',
	'f(){ cat "$1" > out; }; rg x . | f',
	"find . -name x -exec rm {} ;",
	"find . -name x -delete",
	"find . -fprint out.txt",
	"awk '{print > \"out\"}' f",
	"awk 'BEGIN{system(\"rm x\")}'",
	"gawk -i inplace '{print}' f",
	"echo hi | tee src/a.ts",
	"rg x . | xargs rm",
	"rg -l x . | xargs sed -i s/a/b/",
	"rg -l x . | xargs rg y",
	"find . -name '*.ts' | xargs sh -c 'rm $0'",
	"wc -l < f > out.txt",
	"uptime > out.txt",
	"rg --pre sh x",
	"fd -x rm",
	"yarn oxfmt $F",
	"node script.mjs",
	'eval "$X"',
	// A word an expansion could turn into an option or a script.
	'sed -n "${n}p" f.ts',
	"sed -n $S f.ts",
	'sed "s|^|$b <- |" f.ts',
	"sed -n 1p *.ts",
	'sed -n 1p "$f"',
	'find "$d" -name x',
	"awk $P f",
	'awk -f "$P" f',
	'p(){ rg -n "$@"; }; p --pre=sh x',
	'p(){ rg -n "$@"; }; p "$X" y',
	"printf -v PATH x; sed -n 1p f.ts",
	"set -o pipefail; wc -l f",
	"set -- --pre=sh; rg x",
];

/**
 * The 30 hand-labelled refusals of the reservation gate (reserv-sample, 28 read-only), as agents wrote them (paths
 * shortened; samples 20 and 29 cut to the calls that decide their verdict): `[sample, command, verdict]` under a held reservation. `pass`
 * runs, `refused` is blocked, `ask` puts the question to the user.
 */
const SAMPLES: ReadonlyArray<readonly [number, string, "pass" | "refused" | "ask"]> = [
	[
		0,
		"cd /Users/dev/code/octocodecode/packages/coding-agent/src/core/agent-session && sed -n 1,60p compaction-check.ts | cut -c1-200; rg -n 'runAutoCompaction|willRetry|continue\\(' *.ts | head -30; sed -n 195,215p agent-hooks.ts; sed -n 160,260p ../../octocode/events/loop/loop.ts",
		"pass",
	],
	[
		1,
		'cd /Users/dev/code/octocodecode; for f in $(git diff HEAD --name-only -- packages/coding-agent/src/octocode/native/prompts/policy packages/coding-agent/src/octocode/native/prompts/sections packages/coding-agent/src/octocode/native/prompts/shared packages/coding-agent/src/octocode/native/tools/*/snippet.md packages/coding-agent/src/octocode/native/prompts/system); do h=$(git show HEAD:$f 2>/dev/null | wc -c); n=$(wc -c < $f 2>/dev/null || echo 0); echo "$((n-h)) $f"; done | sort -rn | head -12',
		"pass",
	],
	[
		2,
		"cd /Users/dev/code/octocodecode/packages/coding-agent/src/octocode && for d in files/bash-jobs timer wake hooks native/hooks subagents team backlog; do echo \"== $d\"; find $d -name '*.ts' 2>/dev/null | xargs wc -l 2>/dev/null | tail -n 40; done; echo; ls; cd /Users/dev/code/octocodecode && ls packages/db/src/queries | head -80",
		"pass",
	],
	// 3: runs `node` with a script and an OCTOCODE_HOME prefix: a program, not a reader
	[
		3,
		"T=/Users/dev/code/octocodecode/.octocode/agent/temp/agents/sneaky-bass; cd /Users/dev/code/octocodecode; OCTOCODE_HOME=$T/home node --import ./packages/coding-agent/scripts/source-resolver.ts packages/coding-agent/src/cli.ts trust add $T/work 2>&1 | tail -3; ls $T/home",
		"refused",
	],
	[
		4,
		"cd /Users/dev/code/octocodecode/packages/coding-agent/docs; rg -n -i 'requestsPerMinute' *.md | cut -c1-140 | head -5; rg -n -i 'auto-?scroll|double-click|triple|alt-screen|alternate screen|/mouse' tui.md commands.md | cut -c1-150 | head -14; rg -n -i '\\bQA\\b|review' web-workspace.md native-features.md | cut -c1-130 | head -10; rg -n -i 'telemetry' index.md settings.md | head -4; rg -n -i 'warm' prompt-caching.md | head -4; rg -il 'cli model|as the session.s model|external.*model' *.md; rg -n '^#+ .*(Trust|trust|Permission)' permissions.md | head; ls ../../../docs; sed -n 1,81p index.md | cut -c1-170",
		"pass",
	],
	[
		5,
		'cd /Users/dev/code/octocode/packages/octocode-native/crates/tool-github/src/gh_search_code; rg -n "commitSha" *.rs code_output/*.rs | grep -v test | head -20; sed -n 1,80p code_output/index_ref.rs',
		"pass",
	],
	[
		6,
		'find ~/.cursor/projects -maxdepth 3 | head; A="$HOME/Library/Application Support/Cursor/User"; ls "$A" 2>&1 | head; ls "$A/workspaceStorage" 2>/dev/null | wc -l; for d in "$A"/workspaceStorage/*; do [ -f "$d/workspace.json" ] && rg -q octocodecode "$d/workspace.json" && { echo "$d"; cat "$d/workspace.json"; echo; }; done 2>/dev/null | head -10; ls -la "$A/globalStorage/state.vscdb" 2>&1',
		"pass",
	],
	// 7: `n=$(grep -n … | cut -d: -f1)` is not provably a number, so `$((n+1))` could evaluate text; the line names no reserved path: runs
	[
		7,
		'cd /Users/dev/code/octocodecode/.octocode/tmp && for f in bash-reservation-readers file-replace-all file-search-coverage files.test permission-hook-cancel-cleanup; do n=$(grep -n "FAIL  test/octocode/$f" decisions-native.log | head -1 | cut -d: -f1); echo "== $f"; sed -n "$((n+1)),$((n+4))p" decisions-native.log; done; n=$(grep -n "FAIL  test/octocode/e2e-commands" decisions-e2e.log | head -1 | cut -d: -f1); sed -n "$((n+1)),$((n+22))p" decisions-e2e.log',
		"pass",
	],
	// 8: `awk -v s=$s` takes a computed value and `sed -n "${s},$((e-1))p"` a computed script; the line names no reserved path: runs
	[
		8,
		"cd packages/coding-agent/docs; s=$(rg -n '^### Chain agents' native-features.md | cut -d: -f1); e=$(awk -v s=$s 'NR>s && /^##/ {print NR; exit}' native-features.md); sed -n \"${s},$((e-1))p\" native-features.md",
		"pass",
	],
	[
		9,
		'cd packages/coding-agent/src/modes/rust-tui/components/session-selector; sed -n 8,24p preview.ts; rg -n "previewLines|preview\\(" *.ts | head',
		"pass",
	],
	[
		10,
		'cd packages/coding-agent && for w in renderInstruction getInstructionsDir instructionPath readInstructionFile "instructions/" ; do printf "%-22s" "$w"; rg -l -F "$w" -g \'!**/dist/**\' src test scripts ../../scripts 2>/dev/null | wc -l; done; rg -n "export function" src/core/prompt-template.ts; git status --short src/octocode/instructions | head -20; git status --short | wc -l',
		"pass",
	],
	[
		11,
		"cd packages/coding-agent && f=$(rg -l 'class SkillInvocationMessageComponent' src); echo $f; stat -f '%Sm' $f; rg -n -e 'class ' -e 'render\\(' -e 'invalidate' -e 'setExpanded' $f; git diff HEAD --stat -- $f | cat; sed -n 1,60p test/transcript-row-tracking.test.ts | rg -n -e countRenders -e 'function' -A6 | head -30",
		"pass",
	],
	[
		12,
		'cd packages/coding-agent/src/octocode/native/prompts; for f in shared/research-routes.md shared/spend.md policy/communication.md policy/work.md policy/readonly.md policy/subagent.md policy/research.md subagent/identity.md; do echo "=== $f"; cat $f; done; rg -n "research-routes|researchRoutes" *.ts ../../**/*.ts 2>/dev/null | head -5; uptime',
		"pass",
	],
	[
		13,
		'git diff --stat b363be05 -- $(git diff --name-only HEAD b363be05); for f in packages/coding-agent/src/octocode/subagents/detail/recent-calls.ts packages/coding-agent/test/octocode/agents-recent-calls.test.ts; do git show b363be05:$f | cmp - $f && echo "same $f"; done',
		"pass",
	],
	// 14: `sed "s|^|$b <- |"` with a computed replacement: could carry `|w file|` (deliberate)
	[
		14,
		"cd /Users/dev/code/octocodecode; for f in $(fd -i extension packages -E node_modules -E dist -E webview | grep -v '/src/'); do b=$(basename $f .test.ts); rg -l --hidden -g '!node_modules' -g '!.octocode/**' -g '!.claude/**' -g '!*.log' -F \"$b\" . | grep -v \"^./$f$\" | sed \"s|^|$b <- |\"; done",
		"pass",
	],
	[
		15,
		'cd /Users/dev/code/octocodecode/packages; L(){ rg -n "" "$1" | rg "^($2):" ; echo "--- $1"; }; L db/src/schema-sql.ts "132|229"; L db/src/queries/backlog.ts "69|70|83|242|271|272|273"; L coding-agent/src/octocode/backlog/writes.ts "207|225|226"; L coding-agent/src/octocode/backlog/digest.ts "56|57|58"; L coding-agent/src/octocode/backlog/index.ts "115|116|117|124"; L db/src/retention.ts "28"; L ai/src/api/ai-sdk/google-map.ts "26|81"; L ai/src/api/ai-sdk/bedrock-map.ts "36|74"; L ai/src/api/ai-sdk/anthropic-headers.ts "26|27|28|29|30"',
		"pass",
	],
	[
		16,
		"cd /Users/dev/code/octocodecode; P=packages/coding-agent/src\necho ---133; wc -l $P/configuration/adapters/providers.ts; rg -n 'models.json|registry|modelRegistry|custom' $P/configuration/adapters/providers.ts | head; rg -ln 'disable provider|provider:mock' packages/coding-agent/test | head\necho ---134; rg -n 'dispatch cancelled|Prompt dispatch' packages/coding-agent/src packages/coding-agent/test | head\necho ---136; rg -n 'acp' $P/main/*.ts -l | head; rg -n 'exitCode|process.exit|catch' $P/modes/acp/*.ts 2>/dev/null | head -5\necho ---140; sed -n 220,235p $P/main/session-manager.ts\necho ---213; rg -n 'not checked|badge' $P/octocode/guard/report.ts packages/mcp/src/cli/list.ts | head\necho ---300; rg -n 'previewSource|renderPreview' $P/octocode/web-daemon packages/webview/src packages/contracts/src | head\necho ---301; rg -n 'Add skill from a folder|skillItem' $P packages/mcp/src | head -5; rg -n 'rating|scan' packages/mcp/src/add-form.ts | head -3\necho ---307; rg -n 'inclusive|total' scripts/replay-profile.mjs | head -5\necho ---308; rg -n 'stale|mtime' packages/webview/test | head -5\necho ---309; rg -n 'octocode-agent-message' $P/core/application/transcript.ts packages/webview/src | head -5\necho ---331; rg -n 'fence|untrusted' $P/octocode/compaction/restore.ts $P/core/messages.ts | head\necho ---81; rg -n 'nextToolChoice' packages/agent/src | head; ls packages/agent/test | rg tool-choice\necho ---458; rg -n 'fileData' packages/ai/src/api/ai-sdk | head -5\necho ---663; ls .octocode/research/pi-upstream-diff.md\necho ---211; rg -ln 'Security' packages/webview/src/app/config | head -3\necho ---212; fd -t d 'octocode-security-review' packages/coding-agent/src | head -2\necho ---430; rg -ln 'unverified|probe' $P/modes/rust-tui/host/login-dialogs.ts $P/octocode/web-daemon/credential-write.ts\necho ---229; rg -n 'AgentRoute' packages -l --glob '!node_modules' | head -5; rg -n 'route' packages/db/src/queries/agent-runs.ts | head -3",
		"pass",
	],
	[
		17,
		"cd /Users/dev/code/octocodecode/packages/coding-agent/src; for f in core/agent-session/extension-bindings.ts modes/rust-tui/components/extension-editor.ts modes/rust-tui/components/extension-input.ts modes/rust-tui/components/extension-selector.ts modes/rust-tui/host/extension-ask.ts modes/rust-tui/host/extension-chrome.ts modes/rust-tui/host/extension-context.ts modes/rust-tui/host/extension-dialogs.ts; do echo \"== $f $(wc -l <$f)\"; head -3 $f | grep -E '^\\s*(/\\*\\*|\\*|//)' | head -2; rg -n '^export (class|function|async function|interface|const|type) (\\w+)' -o $f | head -6; done; echo; rg -l 'ExtensionUIContext|ExtensionRunner|ExtensionContext' modes | wc -l; rg -l 'ExtensionUIContext|ExtensionRunner|ExtensionContext|createExtension' modes/rpc core/application ../../webview/src 2>/dev/null | head",
		"pass",
	],
	// 18: runs `yarn oxfmt`, `oxlint` and `node scripts/*.mjs`: programs; the gate names the first stage it cannot check, `rg` given `*.md`
	[
		18,
		'P=packages/coding-agent; F="$P/src/octocode/render/built-in-renderers.ts $P/src/modes/rust-tui/host/display.ts $P/src/core/export-html/tool-rows.ts $P/src/octocode/ui/export-rows-install.ts $P/src/core/agent-session/reports.ts $P/test/tool-transcript-widths.test.ts $P/test/tool-purpose-block.test.ts $P/test/tool-purpose-metadata.test.ts $P/test/suite/regressions/mcp-tool-renderers.test.ts $P/test/bash-tool-row-state.test.ts $P/test/tool-execution-component.test.ts $P/test/fixtures/tui-design-qa-transcript.ts $P/test/octocode/bash-render-paths.test.ts $P/test/octocode/output-highlighting.test.ts"; yarn oxfmt $F 2>&1 | tail -1; yarn oxlint $F 2>&1 | tail -2; rg -n "tool-execution/built-in" --glob \'!**/node_modules/**\' packages docs scripts *.md 2>/dev/null | head; node scripts/check-package-boundaries.mjs; echo "boundaries exit $?"; node scripts/sdk-reachability.mjs 2>&1 | tail -5; echo "sdk exit $?"',
		"ask",
	],
	[
		19,
		'W=/var/folders/nf/tf_qg9k56l97qnkcc2b_w5z40000gn/T/testkit-octocodecode-y9nhvw; H=/var/folders/nf/tf_qg9k56l97qnkcc2b_w5z40000gn/T/testkit-cache-trace-ZidCbz/agent; find $W $H -name \'*.jsonl\' | head; F=$(find $W $H -name \'*.jsonl\' -size +10k | head -1); python3 - "$F" <<\'EOF\'\nimport json,sys\nfor i,l in enumerate(open(sys.argv[1])):\n    e=json.loads(l)\n    t=e.get("type"); m=e.get("message",{})\n    s=json.dumps(e)\n    if t=="compaction": print(i,"COMPACTION", {k:(v if len(json.dumps(v))<300 else str(v)[:300]) for k,v in e.items() if k!="summary"})\n    elif m.get("role")=="toolResult": print(i,"toolResult",m.get("toolName"), json.dumps(m.get("details"))[:400])\n    else: print(i,t,m.get("role"),s[:120])\nEOF',
		"pass",
	],
	// 20: function `w` redirects `>` to a file: writes; also `find -exec cat` runs a program and `bc` is no reader
	[
		20,
		"cd /Users/dev/code/octocodecode/packages/coding-agent/src/octocode/native; w(){ printf '%s\\n' \"$2\" > \"$1\"; }\nw prompts/workflows/compaction/focus-images-shared.md 'An image that you can see above will not reach the next…'\nw prompts/workflows/compaction/focus-images-standalone.md 'Images do not reach you. Where messages show that a…'\nfor d in prompts/workflows tools hooks; do echo $d $(find $d -name '*.md' -exec cat {} + | wc -c); done\ncd /Users/dev/code/octocodecode; for d in prompts/workflows tools hooks; do echo \"before $d $(git ls-files packages/coding-agent/src/octocode/native/$d | rg '\\.md$' | while read f; do git show HEAD:$f | wc -c; done | paste -sd+ | bc)\"; done",
		"refused",
	],
	// 21: passes: the quoted `../` and `; ./` in its rg patterns are data, and every stage is a reader (a literal `sed -n 1,40p`)
	[
		21,
		'cd /Users/dev/code/octocodecode/packages/coding-agent/src/octocode; for f in timer/conditions/{unlocked,item,agent,landed,changed,removed}.ts; do echo "== $f"; rg -n "^\\s*(/\\*\\*|\\* )" $f | head -6 | cut -c1-220; done; echo ==BASHITEM; rg -n "item" native/tools/bash/*.ts | cut -c1-200 | head -12; echo ==LEASE; sed -n 1,40p team/peer-leases.ts | cut -c1-200; rg -n "^export (function|class|const)" ../../../db/src/queries/leases.ts | cut -c1-160; echo ==MON; rg -n "^\\s*(/\\*\\*|\\* )" monitor/stuck-jobs.ts monitor/rules.ts | head -20 | cut -c1-220; rg -n "ls|wc" /dev/null; cat ../../../../.octocode/backlog.md 2>/dev/null | head -3',
		"pass",
	],
	[
		22,
		'cd /Users/dev/code/octocodecode && S="packages/agent packages/ai packages/mcp packages/acp packages/db packages/tui packages/terminal packages/common packages/contracts packages/telemetry packages/webview packages/octocode-agentic-testkit"; G="-g *.ts -g *.tsx -g *.mjs -g !**/node_modules/** -g !**/dist/** -g !**/*.generated.ts -g !**/test/** -g !**/*.test.* -g !**/tests/**"; echo "--- empty catch blocks"; rg -n -U "catch\\s*(\\([^)]*\\))?\\s*\\{\\s*\\}" $S $G | head -40; echo "--- catch returning default/undefined, count per pkg"; for p in $S; do echo "$p $(rg -c "catch\\s*(\\([^)]*\\))?\\s*\\{\\s*(return (undefined|null|false|\\[\\]|\\{\\}|\\"\\"|0)?;?\\s*)?\\}|\\.catch\\(\\(\\)\\s*=>\\s*(undefined|null|false|\\[\\]|\\{\\}|\\"\\"|0)\\)" $p $G | awk -F: \'{s+=$NF} END{print s+0}\')"; done; echo "--- .catch(() => ...) sites sample"; rg -n "\\.catch\\(\\(\\)\\s*=>\\s*(undefined|null|false|\\[\\]|\\{\\}|\\"\\"|0|void 0)?\\)" $S $G | head -30',
		"pass",
	],
	[
		23,
		'cd /Users/dev/code/octocodecode/packages/coding-agent/src/octocode/subagents && rg -n "route[?:]" run-types.ts *.ts | head -20; rg -n "ModelRoute" --glob \'*.ts\' .. ../../../test | head -20',
		"pass",
	],
	// 24: `sed -n "${n},$((n+10))p"` with `n` from a substitution: computed sed script (deliberate)
	[
		24,
		"cd .octocode/roast; rg -n 'G5' REPORT.md | head -3; n=$(rg -n '^#+ .*G5|\\*\\*G5' REPORT.md | head -1 | cut -d: -f1); sed -n \"${n},$((n+10))p\" REPORT.md | cut -c1-1500; cd ../../packages/coding-agent/src; rg -n 'export function promptCacheTtlMs' -A25 --type ts . ../../ai/src | head -40",
		"pass",
	],
	[
		25,
		"cd packages/coding-agent/test/octocode && sed -n 236,264p team-messages.test.ts; echo ----; sed -n 36,48p untrusted-framing.test.ts; echo ----; sed -n 194,202p api.test.ts | cut -c1-600; echo ----; sed -n 492,499p team.test.ts; echo; for f in team-messages untrusted-framing api team team-wake; do echo \"$f: $(rg -c 'renderInstruction' $f.test.ts)\"; rg -n '^import.*prompt-template' $f.test.ts; done",
		"pass",
	],
	[
		26,
		'cd /Users/dev/code/octocodecode; for f in .octa .context FINDINGS.md REVIEW.md profiles-node test-isolation.ts node-test.global.ts octocode-test.sh tsconfig.tsbuildinfo vitest.tmp.global.ts vitest.live.ts .claude .codex .worktreeinclude; do echo "$f tracked=$(git ls-files "$f" | wc -l) size=$(du -sk "$f" 2>/dev/null | cut -f1)K"; done; echo ---; git check-ignore -v .octa .context tsconfig.tsbuildinfo 2>&1; echo ---; for p in packages/*/package.json; do echo "== $p"; jq -r \'.scripts // {} | to_entries[] | "\\(.key)\\t\\(.value)"\' $p; done 2>&1 | head -150',
		"pass",
	],
	[
		27,
		'cd /Users/dev/code/octocodecode; B=.octocode/tmp/groom-board.md; for p in B412 B175 B180 B166; do echo "== children of $p"; rg -n -B3 "Parent: $p\\b" $B | rg \'^\\d+-- \\*\\*B\' | cut -c1-150; done; echo; rg -n \'^(State|## )\' $B | head -20; echo ---; rg -n "^- \\*\\*B(41[3-6]|176|179|181|183|186|188)\\*\\*" $B | cut -c1-160; ls scripts | head -50; ls packages/coding-agent/src/octocode/compaction/ | head -30; ls RESOURCE_LIFECYCLE_AUDIT.md RFC_INTERFACE_PROJECTIONS.md packages/projections 2>&1 | head; node -v; ls ~/.nvm/versions/node 2>/dev/null; ls .octocode/provider-model-remediation/runtime 2>/dev/null',
		"pass",
	],
	[
		28,
		"cd /Users/dev/code/octocodecode && F=.octocode/backlog-grooming/2026-11-19/board.md; rg -n 'B49|B75|B185' $F | cut -c1-300; echo; cd /Users/dev/code/octocodecode && sed -n '1,30p' .octocode/code/temp/sessions/de17eaf2-34d1-4014-8cee-f653d9b76f76/output/cleared-bash-cf913bcb93758652.txt | cut -c1-300",
		"pass",
	],
	// 29: passes: `"bash [Showing` is data inside a quoted pattern, and every stage is a reader
	[
		29,
		'cd /Users/dev/code/octocodecode/packages && set +e; p(){ echo "== $1"; shift; rg -n "$@" --glob \'!**/*.test.ts\' --glob \'!**/models.generated.ts\' 2>/dev/null | head -4; }; p "#12064 Connection closed retry" "Connection closed" ai/src coding-agent/src mcp/src; p "#11879 cut short retry" "cut short|cut off after|stream disconnected" ai/src/utils ai/src/api/ai-sdk; p "#11308 gemini const" "\\bconst\\b.*enum|singleValue|\\"const\\"" ai/src/api/google* ai/src/api/*gemini* ai/src/utils; p "bash [Showing lines] footer" "Showing lines" coding-agent/src | head -3',
		"pass",
	],
];

/** The construct each refused sample's reason names (the gate reports the first stage it cannot check). */
const REFUSED_FOR: Record<number, string> = {
	3: "`OCTOCODE_HOME` is a variable",
	// The first stage that stops path scoping is named: the function's own `> "$1"` comes before the later `git` stage.
	20: 'redirection `> "$1"` writes a computed or globbed path',
};

/** An input or error redirect whose target is computed by code: refused, whether or not the inner command reads. */
const COMPUTED_REDIRECT = [
	"wc -l < $(touch PWN)",
	"wc -l <$(touch PWN)",
	"cat < <(touch PWN)",
	'wc -l < "$(touch PWN)"',
	"wc -l < `touch PWN`",
	"wc -l 2>$(touch PWN)",
	"wc -l <<<$(touch PWN)",
	"wc -l 2>/dev/null >(touch PWN)",
	"wc -l <$(ls)",
	"wc -l < $(ls)",
	'wc -l < "$(ls)"',
	"wc -l <`ls`",
	"cat < <(ls)",
	"wc -l <<<$(ls)",
	"wc -l <$(ls)x",
	"wc -l 2>$(ls)",
];
/** Redirects the reader parse cannot read: the line is no reader line, but a write to a held path is still stopped by the target check. */
const UNREADABLE_REDIRECT = ["wc -l <>f.ts", "wc -l <&3"];
/** Redirects that name a file to read or discard output. */
const PLAIN_REDIRECT = ["wc -l < f.ts", "wc -l <f.ts", "wc -l 2>/dev/null", "wc -l 2>&1", 'wc -l < "$f"', "wc -l < $f"];

/** Arithmetic that bash evaluates as code: a variable holding `a[$(cmd)]` runs `cmd` in any arithmetic context. */
const ARITHMETIC_EXEC = [
	"n='a[$(touch PWN)]'; sed -n \"$((n+1))p\" f.ts",
	'n=$X; sed -n "$((n+1))p" f.ts',
	'sed -n "$((n+1))p" f.ts',
	'sed -n "$[n+1]p" f.ts',
	"((n)); sed -n 1p f.ts",
	"let n; sed -n 1p f.ts",
	"let 'x=n+1'; sed -n 1p f.ts",
	"[[ $n -eq 1 ]] && sed -n 1p f.ts",
	"[[ n -eq 1 ]] && sed -n 1p f.ts",
	"echo ${a[n]}; sed -n 1p f.ts",
	"declare -i m=n; sed -n 1p f.ts",
	"test $((x)) && sed -n 1p f.ts",
	"echo $((x)); wc -l f.ts",
	'echo "${s:n:2}"; wc -l f.ts',
	"for ((i=0;i<n;i++)); do wc -l f.ts; done",
	'n=$(wc -c < $f || echo $X); echo "$((n-1))"',
	'n=$(grep -n x f | cut -d: -f1); sed -n "$((n+1))p" f.ts',
	'read n; sed -n "$((n+1))p" f.ts',
	"n=3; read n; echo $((n))",
];
/** Arithmetic whose operands are numbers this line sets: nothing to evaluate. */
const ARITHMETIC_SAFE = [
	'n=30; sed -n "$((n-30)),$((n+10))p" f.ts',
	"echo $((1+2)); wc -l f.ts",
	'n=$(ls | wc -l); echo "$((n-1))"',
	"i=0; i=$((i+1)); wc -l f.ts",
	'n=$(wc -c < $f 2>/dev/null || echo 0); echo "$((n-1))"',
];

/** Words that split on whitespace or follow an option that takes the previous word as its value; none may reach a reader as an option. */
const SPLITTING = [
	"F=$(cat opts); sed -n 1p x$F",
	"F=$(cat opts); sed -n 1p ./$F",
	"sed -n 1p x${F}",
	"awk '{print}' x$F",
	'f(){ sed -n 1p x"$@"; }; f y$F',
	"f(){ rg x $1; }; f 'a --pre=sh'",
	"f(){ rg x $1; }; f -x",
	"sed -n 1p <&3",
	"sed -n 1p <f.ts >g",
	"rg -l x . | xargs sed -n 1p",
	"rg -l x . | xargs awk '{print}'",
];

/** A value-taking option's own value is no option: the word after it is read fresh, so it may be one. */
const VALUE_OF_VALUE = [
	'find . -name -name "$X"',
	'find . -newer -name "$X"',
	'find . -type -name "$X"',
	'rg -e -e "$X" x',
	'rg -r -r "$X" x',
	'git log --grep --grep "$X"',
	'git log -n -n "$X"',
];

/** Writes to the held path, each beside a stage the gate now passes. */
const HELD_WRITES = [
	"sed -n 1,5p f.ts > src/a.ts",
	"sed -i s/a/b/ src/a.ts",
	"sed -n '1,5w src/a.ts' f.ts",
	"sed -n 1p f.ts | tee src/a.ts",
	"wc -l < f.ts > src/a.ts",
	"uptime >> src/a.ts",
	"find . -name '*.ts' -exec rm src/a.ts {} ;",
	"find . -fprint src/a.ts",
	'w(){ printf "%s\\n" "$2" > "$1"; }; w src/a.ts hi',
	'p(){ rm "$1"; }; p src/a.ts',
	"for d in a b; do find $d -name x | xargs rm src/a.ts; done",
	"for f in a b; do sed -n 1p $f; done > src/a.ts",
];

beforeAll(() => shellParserReady());

/**
 * `ParsedCommand.reads` (set by `permission/shell/stage-reads.ts`) and `uptime` in `READERS` widen the shared permission
 * parser on purpose: plan mode and the permission policy read the same parse, so they now also treat `uptime` as a
 * reader, and `reads` is only a marker (plan mode's `readOnlyCommand` still refuses `sed` and `awk`, pinned below). The
 * reservation gate is the one consumer that relies on `reads`, so a mark is only given where no word can turn into an
 * option or a script.
 */
describe("the readers the reservation gate passes by their stage", () => {
	it.each(READ_ONLY)("allows %j", async (command) => {
		expect(onlyAllowedReaders(await parsedShell(command))).toBe(true);
	});
	it.each(REFUSED)("refuses %j", async (command) => {
		expect(onlyAllowedReaders(await parsedShell(command))).toBe(false);
	});
	it.each(SPLITTING)("refuses %j", async (command) => {
		expect(onlyAllowedReaders(await parsedShell(command))).toBe(false);
		expect(readOnlyCommand(command)).toBe(false);
	});
	it.each(COMPUTED_REDIRECT)("refuses a computed redirect target: %j", async (command) => {
		expect(onlyAllowedReaders(await parsedShell(command))).toBe(false);
	});
	it.each(UNREADABLE_REDIRECT)("passes no reader line with the redirect in %j", async (command) => {
		expect(onlyAllowedReaders(await parsedShell(command))).toBe(false);
	});
	it.each(PLAIN_REDIRECT)("passes a plain redirect: %j", async (command) => {
		expect(onlyAllowedReaders(await parsedShell(command))).toBe(true);
		expect(readOnlyCommand(command)).toBe(true);
	});
	it.each(ARITHMETIC_EXEC)("refuses arithmetic on an unknown value: %j", async (command) => {
		expect(onlyAllowedReaders(await parsedShell(command))).toBe(false);
		expect(readOnlyCommand(command)).toBe(false);
	});
	it.each(ARITHMETIC_SAFE)("passes arithmetic on numbers: %j", async (command) => {
		expect(onlyAllowedReaders(await parsedShell(command))).toBe(true);
	});
	it("passes no line with a read-write redirect", async () => {
		// The parse cannot read `<>g`, so no stage of it is ever marked as reading.
		expect(onlyAllowedReaders(await parsedShell("sed -n 1p f.ts <>g"))).toBe(false);
	});
	it.each(VALUE_OF_VALUE)("does not take %j as read-only", (command) => {
		expect(readOnlyCommand(command)).toBe(false);
	});
	it("still reads a value that follows a value-taking option", () => {
		expect(readOnlyCommand('find . -name "$X"')).toBe(true);
		expect(readOnlyCommand('rg -e "$X" x')).toBe(true);
		expect(readOnlyCommand('git log -n "$X"')).toBe(true);
	});
	it("reads `uptime` in plan mode too, the one widening of the shared reader list", () => {
		expect(readOnlyCommand("uptime")).toBe(true);
	});
	it("leaves the plan-mode read-only judgement as it was for sed and awk", () => {
		expect(readOnlyCommand("sed -n 1,5p f.ts")).toBe(false);
		expect(readOnlyCommand("awk '{print}' f")).toBe(false);
	});
});

describe("the reservation gate while a peer holds src/a.ts", () => {
	const stops: Array<() => Promise<unknown>> = [];
	beforeEach(() => {
		vi.stubEnv("NODE_OPTIONS", "");
		vi.stubEnv("BASH_ENV", "");
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		for (const stop of stops.splice(0)) await stop();
	});

	async function peerOfHolder() {
		const db = path.join(tmp(), "team.sqlite");
		const cwd = tmp();
		// The folder sample 12 changes into, as in the checkout it ran in: its globs expand there, not in the workspace's parents.
		mkdirSync(path.join(cwd, "packages/coding-agent/src/octocode/native/prompts"), { recursive: true });
		const member = async () => {
			const fake = fakeHost();
			const team = new Team(fake.api, { OCTOCODE_AGENT_DB: db });
			const { reservationGate } = registerCollab(fake.api, team, {
				shellCommands: parsedShell,
				shellReadOnly: readOnlyCommand,
				shellWrites: (command) => shellParserReady().then(() => reservationTargets(command)),
			});
			const ctx = fakeCtx({ cwd });
			await fake.emit("session_start", {}, ctx);
			stops.push(() => fake.emit("session_shutdown", {}, ctx));
			return {
				lock: (paths: string[]) =>
					fake.tools
						.get("coordinate")
						.execute("c", { action: "lock", paths, reason: "auth" }, undefined, undefined, ctx),
				gate: (command: string) => reservationGate({ toolName: "bash", input: { command } } as never, ctx),
			};
		};
		const owner = await member();
		const peer = await member();
		await owner.lock(["src/a.ts"]);
		return peer;
	}

	it("runs the read-only lines", async () => {
		const peer = await peerOfHolder();
		for (const command of READ_ONLY) {
			const verdict = await peer.gate(command);
			expect(verdict, command).toBeUndefined();
		}
	});
	it.each(SAMPLES)("sample %i gets its verdict", async (_sample, command, expected) => {
		const peer = await peerOfHolder();
		const verdict = await peer.gate(command);
		expect(verdict ? (verdict.block ? "refused" : "ask") : "pass").toBe(expected);
		// A refusal names the construct that stopped it, not just the wording around it.
		if (expected === "refused") expect(verdict?.reason).toContain(REFUSED_FOR[_sample]);
	});
	/**
	 * Lines the gate cannot read for their writes are path-scoped: they run while they name no reserved path, and the same
	 * line naming it (its hidden command touching it, or a word of it) is refused. A computed output target, a hidden
	 * program (`xargs`) and `((n))` stay refused whatever they name.
	 */
	const naming = (command: string) =>
		command.includes("PWN") ? command.replaceAll("PWN", "src/a.ts") : `${command}; wc -l src/a.ts`;
	const ALWAYS_REFUSED = new Set([
		"wc -l 2>$(touch PWN)",
		"wc -l 2>$(ls)",
		"((n)); sed -n 1p f.ts",
		"rg -l x . | xargs sed -n 1p",
		"rg -l x . | xargs awk '{print}'",
	]);
	async function pathScoped(lines: readonly string[], prefix: string) {
		const peer = await peerOfHolder();
		for (const command of lines) {
			const plain = await peer.gate(`${prefix}${command}`);
			if (ALWAYS_REFUSED.has(command)) expect(plain, command).toMatchObject({ block: true });
			else expect(plain, command).toBeUndefined();
			const held = await peer.gate(`${prefix}${naming(command)}`);
			expect(held?.block || held?.ask, naming(command)).toBeTruthy();
		}
	}
	it("judges computed redirect targets through the gate by the paths they name", async () => {
		await pathScoped(COMPUTED_REDIRECT, "rg -n x $dir; ");
		const peer = await peerOfHolder();
		for (const command of PLAIN_REDIRECT) expect(await peer.gate(command), command).toBeUndefined();
	});
	it("judges arithmetic on an unknown value through the gate by the paths it names", async () => {
		await pathScoped(ARITHMETIC_EXEC, "");
		const peer = await peerOfHolder();
		for (const command of ARITHMETIC_SAFE) expect(await peer.gate(command), command).toBeUndefined();
	});
	it("judges the splitting words behind an opaque prefix by the paths they name", async () => {
		await pathScoped(SPLITTING, "rg -n x $dir; ");
	});
	it("refuses the write forms", async () => {
		const peer = await peerOfHolder();
		for (const command of HELD_WRITES) {
			const verdict = await peer.gate(command);
			expect(verdict?.block || verdict?.ask, command).toBeTruthy();
		}
	});
});
