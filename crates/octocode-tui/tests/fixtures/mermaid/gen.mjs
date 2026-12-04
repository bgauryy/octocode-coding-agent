// Regenerates `crates/octocode-tui/src/ui/mermaid/tests.rs` from the Node UI's renderer (`grok-mermaid`, the
// dependency `packages/coding-agent` draws Mermaid with). From the repo root, after `yarn install`:
//
//   node crates/octocode-tui/tests/fixtures/mermaid/gen.mjs > crates/octocode-tui/src/ui/mermaid/tests.rs
//
// Add a diagram to `cases` and rerun to extend the suite.
import { createRequire } from 'node:module'
const require = createRequire(new URL('../../../../../packages/coding-agent/package.json', import.meta.url))
const { render } = await import(require.resolve('grok-mermaid'))

const cases = {
  flowchart: [
    ['flow_td', 'graph TD\n A[Start] --> B{Ok?}\n B -->|yes| C(Done)\n B -->|no| D[Retry]\n D --> A'],
    ['flow_lr_labels', 'flowchart LR\n A[Build] -- compile --> B[Test]\n B -.-> C[Ship]\n B ==> D((Cache))\n A --> C'],
    ['flow_bt', 'graph BT\n A --> B\n A --> C\n B --> D\n C --> D'],
    ['flow_rl', 'graph RL\n A[Client] --> B[Server]\n B --> C[(DB)]'],
    ['flow_subgraph', 'flowchart TD\n subgraph one [Front]\n A --> B\n end\n subgraph two [Back]\n C --> D\n end\n B --> C'],
    ['flow_self_and_back', 'graph TD\n A --> A\n A -->|loop| B\n B --> C\n C --> A\n A --> C'],
    ['flow_wide_unicode', 'graph LR\n A[日本語 ラベル] --> B[émoji 🎉 ok] & C[a_very_long_identifier_name_here_to_wrap]'],
    ['flow_warning', 'graph TD\n A[Start --> B'],
  ],
  state: [
    ['state_basic', 'stateDiagram-v2\n [*] --> Idle\n Idle --> Running: start\n Running --> Idle: stop\n Running --> [*]'],
    ['state_choice_lr', 'stateDiagram\n direction LR\n state "Waiting room" as W\n state c <<choice>>\n [*] --> W\n W --> c\n c --> A: yes\n c --> B: no'],
  ],
  sequence: [
    ['seq_basic', 'sequenceDiagram\n participant A as Alice\n participant B as Bob\n A->>B: Hello Bob\n B-->>A: Hi Alice\n A-xB: Oops'],
    ['seq_dropped_last_line', 'sequenceDiagram\n A->>B: hi\n what is this'],
    ['seq_blocks', 'sequenceDiagram\n autonumber\n Alice->>John: Ping\n Note over Alice,John: A typical interaction\n loop Every minute\n John->>John: Think\n end\n alt ok\n John-->>Alice: Pong\n else fail\n Note right of John: bad\n end'],
  ],
  class: [
    ['class_basic', 'classDiagram\n class Animal {\n <<abstract>>\n +String name\n +eat() void\n }\n class Dog\n Animal <|-- Dog\n Dog "1" --> "*" Bone : owns\n Dog : +bark()'],
    ['class_generics', 'classDiagram\n direction LR\n class Box~T~ {\n +List~T~ items\n }\n Box o-- Item\n Box *-- Lid\n Box ..> Log'],
  ],
  er: [
    ['er_basic', 'erDiagram\n CUSTOMER ||--o{ ORDER : places\n ORDER ||--|{ LINE_ITEM : contains\n CUSTOMER {\n string name\n string email "pk"\n }'],
    ['er_dotted', 'erDiagram\n A }o..o| B : maybe\n B |o--|| C : has'],
  ],
  fallback: [
    ['unparsable', 'graph TD\n --> -->'],
    ['unknown_type', 'pie title Pets\n "Dogs" : 5'],
    ['blank', '   '],
  ],
}

const q = (s) => 'r####"' + s + '"####'
let out = [
  "//! Expected rows come from the Node UI's renderer (`grok-mermaid`). Generated: edit and run",
  '//! `tests/fixtures/mermaid/gen.mjs` instead of this file.',
  '',
  'use super::render;',
  '',
  'fn rows(src: &str) -> Option<(Vec<String>, usize, Vec<String>)> {',
  '    let art = render(src)?;',
  '    let plain = art',
  '        .styled',
  '        .iter()',
  '        .map(|spans| {',
  '            spans',
  '                .iter()',
  '                .map(|s| s.text.as_str())',
  '                .collect::<String>()',
  "                .trim_end_matches(' ')",
  '                .to_string()',
  '        })',
  '        .collect();',
  '    Some((plain, art.width, art.warnings))',
  '}',
  '',
  'fn check(src: &str, expected: &[&str], width: usize, warnings: &[&str]) {',
  '    let (plain, w, warn) = rows(src).expect("diagram renders");',
  '    assert_eq!(plain, expected, "rows");',
  '    assert_eq!(w, width, "width");',
  '    assert_eq!(warn, warnings, "warnings");',
  '}',
  '',
].join('\n')

for (const [kind, list] of Object.entries(cases)) {
  for (const [name, src] of list) {
    const art = render(src)
    out += `\n#[test]\nfn ${kind}_${name}() {\n`
    if (!art) {
      out += `    assert!(rows(${q(src)}).is_none());\n}\n`
      continue
    }
    const lines = art.plain.map((l) => `            ${q(l)},\n`).join('')
    out += `    check(\n        ${q(src)},\n        &[\n${lines}        ],\n        ${art.width},\n        &[${art.warnings.map(q).join(', ')}],\n    );\n}\n`
  }
}
process.stdout.write(out)
