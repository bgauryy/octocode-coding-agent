//! Expected rows come from the Node UI's renderer (`grok-mermaid`). Generated: edit and run
//! `tests/fixtures/mermaid/gen.mjs` instead of this file.

use super::render;

fn rows(src: &str) -> Option<(Vec<String>, usize, Vec<String>)> {
    let art = render(src)?;
    let plain = art
        .styled
        .iter()
        .map(|spans| {
            spans
                .iter()
                .map(|s| s.text.as_str())
                .collect::<String>()
                .trim_end_matches(' ')
                .to_string()
        })
        .collect();
    Some((plain, art.width, art.warnings))
}

fn check(src: &str, expected: &[&str], width: usize, warnings: &[&str]) {
    let (plain, w, warn) = rows(src).expect("diagram renders");
    assert_eq!(plain, expected, "rows");
    assert_eq!(w, width, "width");
    assert_eq!(warn, warnings, "warnings");
}

#[test]
fn flowchart_flow_td() {
    check(
        r####"graph TD
 A[Start] --> B{Ok?}
 B -->|yes| C(Done)
 B -->|no| D[Retry]
 D --> A"####,
        &[
            r####"      ┌───────┐"####,
            r####"      │ Start │◄──────┐"####,
            r####"      └───┬───┘       │"####,
            r####"          │           │"####,
            r####"          ▼           │"####,
            r####"       ╭─────╮        │"####,
            r####"       │ Ok? │        │"####,
            r####"       ╰──┬──╯        │"####,
            r####"    ┌─────┴─────┐     │"####,
            r####"    ▼yes        ▼no   │"####,
            r####"╭──────╮    ┌───────┐ │"####,
            r####"│ Done │    │ Retry ├─┘"####,
            r####"╰──────╯    └───────┘"####,
        ],
        23,
        &[],
    );
}

#[test]
fn flowchart_flow_lr_labels() {
    check(
        r####"flowchart LR
 A[Build] -- compile --> B[Test]
 B -.-> C[Ship]
 B ==> D((Cache))
 A --> C"####,
        &[
            r####"                                     ┌──────┐"####,
            r####"┌───────┐                  ┌╌╌╌╌╌╌╌╌▶│ Ship │"####,
            r####"│ Build ├┐compile  ┌──────┐╎         └──────┘"####,
            r####"└───┬───┘└────────▶│ Test ├┤             ▲"####,
            r####"    │              └──────┘┃         ╭───────╮"####,
            r####"    │                      ┗━━━━━━━━▶│ Cache │"####,
            r####"    │                                ╰───────╯"####,
            r####"    │                                    │"####,
            r####"    └────────────────────────────────────┘"####,
        ],
        46,
        &[],
    );
}

#[test]
fn flowchart_flow_bt() {
    check(
        r####"graph BT
 A --> B
 A --> C
 B --> D
 C --> D"####,
        &[
            r####"     ┌───┐"####,
            r####"     │ D │"####,
            r####"     └───┘"####,
            r####"       ▲"####,
            r####"   ┌───┴───┐"####,
            r####" ┌─┴─┐   ┌─┴─┐"####,
            r####" │ B │   │ C │"####,
            r####" └───┘   └───┘"####,
            r####"   ▲       ▲"####,
            r####"   └───┬───┘"####,
            r####"     ┌─┴─┐"####,
            r####"     │ A │"####,
            r####"     └───┘"####,
        ],
        14,
        &[],
    );
}

#[test]
fn flowchart_flow_rl() {
    check(
        r####"graph RL
 A[Client] --> B[Server]
 B --> C[(DB)]"####,
        &[
            r####"╭────╮    ┌────────┐    ┌────────┐"####,
            r####"│ DB │◄───┤ Server │◄───┤ Client │"####,
            r####"╰────╯    └────────┘    └────────┘"####,
        ],
        34,
        &[],
    );
}

#[test]
fn flowchart_flow_subgraph() {
    check(
        r####"flowchart TD
 subgraph one [Front]
 A --> B
 end
 subgraph two [Back]
 C --> D
 end
 B --> C"####,
        &[
            r####" ┌ Front ┐"####,
            r####" │ ┌───┐ │"####,
            r####" │ │ A │ │"####,
            r####" │ └─┬─┘ │"####,
            r####" │   │   │"####,
            r####" │   ▼   │"####,
            r####" │ ┌───┐ │"####,
            r####" │ │ B │ │"####,
            r####" │ └───┘ │"####,
            r####" └───┬───┘"####,
            r####"     │"####,
            r####"     ▼"####,
            r####" ┌ Back ┐"####,
            r####" │ ┌───┐│"####,
            r####" │ │ C ││"####,
            r####" │ └─┬─┘│"####,
            r####" │   │  │"####,
            r####" │   ▼  │"####,
            r####" │ ┌───┐│"####,
            r####" │ │ D ││"####,
            r####" │ └───┘│"####,
            r####" └──────┘"####,
        ],
        10,
        &[],
    );
}

#[test]
fn flowchart_flow_self_and_back() {
    check(
        r####"graph TD
 A --> A
 A -->|loop| B
 B --> C
 C --> A
 A --> C"####,
        &[
            r####" ┌─────┐"####,
            r####" │  A  ├◄──┬┐"####,
            r####" └──┬┬─┘   ││"####,
            r####"    ││▲    ││"####,
            r####"    │╰╯    ││"####,
            r####"    │      ││"####,
            r####"    ▼loop  ││"####,
            r####"  ┌───┐    ││"####,
            r####"  │ B │    ││"####,
            r####"  └─┬─┘    ││"####,
            r####"    │      ││"####,
            r####"    ▼      ││"####,
            r####"  ┌───┐    ││"####,
            r####"  │ C ├◄───┴┘"####,
            r####"  └───┘"####,
        ],
        13,
        &[],
    );
}

#[test]
fn flowchart_flow_wide_unicode() {
    check(
        r####"graph LR
 A[日本語 ラベル] --> B[émoji 🎉 ok] & C[a_very_long_identifier_name_here_to_wrap]"####,
        &[
            r####"                     ┌─────────────┐"####,
            r####"                 ┌──▶│ émoji 🎉 ok │"####,
            r####"┌───────────────┐│   └─────────────┘"####,
            r####"│ 日本語 ラベル ├┤   ┌─────────────────────────┐"####,
            r####"└───────────────┘│   │ a_very_long_identifier_ │"####,
            r####"                 └──▶│    name_here_to_wrap    │"####,
            r####"                     └─────────────────────────┘"####,
        ],
        48,
        &[],
    );
}

#[test]
fn flowchart_flow_warning() {
    check(
        r####"graph TD
 A[Start --> B"####,
        &[
            r####" ┌─────────────┐"####,
            r####" │ Start --> B │"####,
            r####" └─────────────┘"####,
        ],
        16,
        &[r####"node "A": label is missing its closing `]`"####],
    );
}

#[test]
fn state_state_basic() {
    check(
        r####"stateDiagram-v2
 [*] --> Idle
 Idle --> Running: start
 Running --> Idle: stop
 Running --> [*]"####,
        &[
            r####"    ╭───╮"####,
            r####"    │ ● │"####,
            r####"    ╰─┬─╯"####,
            r####"      │"####,
            r####"      ▼"####,
            r####"  ╭──────╮   stop"####,
            r####"  │ Idle │◄───────┐"####,
            r####"  ╰───┬──╯        │"####,
            r####"      │           │"####,
            r####"      ▼start      │"####,
            r####" ╭─────────╮      │"####,
            r####" │ Running ├──────┘"####,
            r####" ╰────┬────╯"####,
            r####"      │"####,
            r####"      ▼"####,
            r####"    ╭───╮"####,
            r####"    │ ● │"####,
            r####"    ╰───╯"####,
        ],
        19,
        &[],
    );
}

#[test]
fn state_state_choice_lr() {
    check(
        r####"stateDiagram
 direction LR
 state "Waiting room" as W
 state c <<choice>>
 [*] --> W
 W --> c
 c --> A: yes
 c --> B: no"####,
        &[
            r####"                                       yes  ╭───╮"####,
            r####"                                      ┌────▶│ A │"####,
            r####"╭───╮      ╭──────────────╮      ╭───╮│     ╰───╯"####,
            r####"│ ● ├─────▶│ Waiting room ├─────▶│ c ├┤"####,
            r####"╰───╯      ╰──────────────╯      ╰───╯│no   ╭───╮"####,
            r####"                                      └────▶│ B │"####,
            r####"                                            ╰───╯"####,
        ],
        49,
        &[],
    );
}

#[test]
fn sequence_seq_basic() {
    check(
        r####"sequenceDiagram
 participant A as Alice
 participant B as Bob
 A->>B: Hello Bob
 B-->>A: Hi Alice
 A-xB: Oops"####,
        &[
            r####"┌───────┐   ┌─────┐"####,
            r####"│ Alice │   │ Bob │"####,
            r####"└───┬───┘   └──┬──┘"####,
            r####"    │          │"####,
            r####"    │Hello Bob │"####,
            r####"    ├─────────▶│"####,
            r####"    │          │"####,
            r####"    │ Hi Alice │"####,
            r####"    │◄╌╌╌╌╌╌╌╌╌┤"####,
            r####"    │          │"####,
            r####"    │   Oops   │"####,
            r####"    ├─────────×│"####,
            r####"    │          │"####,
            r####"┌───┴───┐   ┌──┴──┐"####,
            r####"│ Alice │   │ Bob │"####,
            r####"└───────┘   └─────┘"####,
        ],
        19,
        &[],
    );
}

#[test]
fn sequence_seq_dropped_last_line() {
    check(
        r####"sequenceDiagram
 A->>B: hi
 what is this"####,
        &[
            r####"┌───┐  ┌───┐"####,
            r####"│ A │  │ B │"####,
            r####"└─┬─┘  └─┬─┘"####,
            r####"  │      │"####,
            r####"  │  hi  │"####,
            r####"  ├─────▶│"####,
            r####"  │      │"####,
            r####"┌─┴─┐  ┌─┴─┐"####,
            r####"│ A │  │ B │"####,
            r####"└───┘  └───┘"####,
        ],
        12,
        &[r####"dropped, unreadable final line: "what is this""####],
    );
}

#[test]
fn sequence_seq_blocks() {
    check(
        r####"sequenceDiagram
 autonumber
 Alice->>John: Ping
 Note over Alice,John: A typical interaction
 loop Every minute
 John->>John: Think
 end
 alt ok
 John-->>Alice: Pong
 else fail
 Note right of John: bad
 end"####,
        &[
            r####"┌───────┐           ┌──────┐"####,
            r####"│ Alice │           │ John │"####,
            r####"└───┬───┘           └───┬──┘"####,
            r####"    │                   │"####,
            r####"    │      1. Ping      │"####,
            r####"    ├──────────────────▶│"####,
            r####"    │                   │"####,
            r####"  ┌───────────────────────┐"####,
            r####"  │ A typical interaction │"####,
            r####"  └───────────────────────┘"####,
            r####"    │                   │"####,
            r####"── loop Every minute ─────────────────"####,
            r####"    │                   │"####,
            r####"    │                   ├──╮"####,
            r####"    │                   │  │ 2. Think"####,
            r####"    │                   │◄─╯"####,
            r####"    │                   │"####,
            r####"── end ───────────────────────────────"####,
            r####"    │                   │"####,
            r####"── alt ok ────────────────────────────"####,
            r####"    │                   │"####,
            r####"    │      3. Pong      │"####,
            r####"    │◄╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┤"####,
            r####"    │                   │"####,
            r####"── else fail ─────────────────────────"####,
            r####"    │                   │"####,
            r####"    │                   │ ┌─────┐"####,
            r####"    │                   │ │ bad │"####,
            r####"    │                   │ └─────┘"####,
            r####"    │                   │"####,
            r####"── end ───────────────────────────────"####,
            r####"    │                   │"####,
            r####"┌───┴───┐           ┌───┴──┐"####,
            r####"│ Alice │           │ John │"####,
            r####"└───────┘           └──────┘"####,
        ],
        38,
        &[],
    );
}

#[test]
fn class_class_basic() {
    check(
        r####"classDiagram
 class Animal {
 <<abstract>>
 +String name
 +eat() void
 }
 class Dog
 Animal <|-- Dog
 Dog "1" --> "*" Bone : owns
 Dog : +bark()"####,
        &[
            r####"┌──────────────┐"####,
            r####"│  «abstract»  │"####,
            r####"│    Animal    │"####,
            r####"├──────────────┤"####,
            r####"│ +String name │"####,
            r####"├──────────────┤"####,
            r####"│ +eat() void  │"####,
            r####"└───────△──────┘"####,
            r####"        │"####,
            r####"        │"####,
            r####"   ┌─────────┐"####,
            r####"   │   Dog   │"####,
            r####"   ├─────────┤"####,
            r####"   │ +bark() │"####,
            r####"   └────┬────┘"####,
            r####"        │"####,
            r####"        ▼1 owns *"####,
            r####"    ┌──────┐"####,
            r####"    │ Bone │"####,
            r####"    └──────┘"####,
        ],
        17,
        &[],
    );
}

#[test]
fn class_class_generics() {
    check(
        r####"classDiagram
 direction LR
 class Box~T~ {
 +List~T~ items
 }
 Box o-- Item
 Box *-- Lid
 Box ..> Log"####,
        &[
            r####"┌────────────────┐"####,
            r####"│     Box<T>     │"####,
            r####"├────────────────┤    ┌──────┐"####,
            r####"│ +List<T> items │┌───│ Item │"####,
            r####"└────────────────┘│   └──────┘"####,
            r####"                  │"####,
            r####"┌─────┐           │   ┌─────┐"####,
            r####"│ Box ◆───────────┼───│ Lid │"####,
            r####"└─────┘           ╎   └─────┘"####,
            r####"                  ╎"####,
            r####"                  ╎   ┌─────┐"####,
            r####"                  └╌╌▶│ Log │"####,
            r####"                      └─────┘"####,
        ],
        30,
        &[],
    );
}

#[test]
fn er_er_basic() {
    check(
        r####"erDiagram
 CUSTOMER ||--o{ ORDER : places
 ORDER ||--|{ LINE_ITEM : contains
 CUSTOMER {
 string name
 string email "pk"
 }"####,
        &[
            r####"┌──────────────┐"####,
            r####"│   CUSTOMER   │"####,
            r####"├──────────────┤"####,
            r####"│ string name  │"####,
            r####"│ string email │"####,
            r####"└───────┬──────┘"####,
            r####"        │"####,
            r####"        │1 places 0..*"####,
            r####"    ┌───────┐"####,
            r####"    │ ORDER │"####,
            r####"    └───┬───┘"####,
            r####"        │"####,
            r####"        │1 contains 1..*"####,
            r####"  ┌───────────┐"####,
            r####"  │ LINE_ITEM │"####,
            r####"  └───────────┘"####,
        ],
        24,
        &[],
    );
}

#[test]
fn er_er_dotted() {
    check(
        r####"erDiagram
 A }o..o| B : maybe
 B |o--|| C : has"####,
        &[
            r####" ┌───┐"####,
            r####" │ A │"####,
            r####" └─┬─┘"####,
            r####"   ╎"####,
            r####"   ╎0..* maybe 0..1"####,
            r####" ┌───┐"####,
            r####" │ B │"####,
            r####" └─┬─┘"####,
            r####"   │"####,
            r####"   │0..1 has 1"####,
            r####" ┌───┐"####,
            r####" │ C │"####,
            r####" └───┘"####,
        ],
        19,
        &[],
    );
}

#[test]
fn fallback_unparsable() {
    assert!(
        rows(
            r####"graph TD
 --> -->"####
        )
        .is_none()
    );
}

#[test]
fn fallback_unknown_type() {
    assert!(
        rows(
            r####"pie title Pets
 "Dogs" : 5"####
        )
        .is_none()
    );
}

#[test]
fn fallback_blank() {
    assert!(rows(r####"   "####).is_none());
}
