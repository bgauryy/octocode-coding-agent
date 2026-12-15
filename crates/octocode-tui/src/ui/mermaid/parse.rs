//! Source text to diagram model. Every `parse_*` returns `None` when the source is not that kind of diagram, or exceeds
//! a cap.

use super::graph::{
    ClassInfo, Dir, Edge, Graph, Group, Head, LineKind, MAX_EDGES, MAX_GROUP_DEPTH, MAX_GROUPS,
    MAX_MEMBERS, MAX_NODES, Shape, parse_dir,
};
use super::labels::{
    ascii_lower, clean_label, decode_html_entities, first_word, is_id_char, is_js_space, src_lines,
    trim, words,
};
use super::sequence::{MAX_SEQ_ITEMS, NoteAnchor, SeqHead, SeqItem, Sequence};

/// Statement kinds the renderer draws.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DiagramKind {
    Flowchart,
    State,
    Class,
    Er,
    Sequence,
}

// ---------------------------------------------------------------- helpers

/// The char at `i`, or NUL past the end (controls are stripped from sources, so NUL never occurs in them).
fn at(chars: &[char], i: usize) -> char {
    chars.get(i).copied().unwrap_or('\0')
}

fn collect(chars: &[char], from: usize, to: usize) -> String {
    chars[from.min(chars.len())..to.min(chars.len())]
        .iter()
        .collect()
}

fn has_at(chars: &[char], i: usize, pat: &str) -> bool {
    pat.chars()
        .enumerate()
        .all(|(k, c)| chars.get(i + k) == Some(&c))
}

fn has_space(s: &str) -> bool {
    s.chars().any(is_js_space)
}

fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_space)
}

fn trim_end(s: &str) -> &str {
    s.trim_end_matches(is_js_space)
}

fn non_empty(s: String) -> Option<String> {
    (!s.is_empty()).then_some(s)
}

fn split_once<'a>(s: &'a str, sep: &str) -> Option<(&'a str, &'a str)> {
    s.split_once(sep)
}

// ---------------------------------------------------------------- statements

fn flush_statement(cur: &mut String, out: &mut Vec<String>) {
    let trimmed = trim(cur);
    if !trimmed.is_empty() {
        out.push(trimmed.to_string());
    }
    cur.clear();
}

/// Splits one source line into statements on `;`, stopping at a `%%` comment. Quoted spans are opaque.
pub(super) fn split_statements(line: &str, out: &mut Vec<String>) {
    let chars: Vec<char> = line.chars().collect();
    let mut cur = String::new();
    let mut in_quotes = false;
    for (i, &c) in chars.iter().enumerate() {
        if in_quotes {
            if c == '"' {
                in_quotes = false;
            }
            cur.push(c);
        } else if c == '"' {
            in_quotes = true;
            cur.push(c);
        } else if c == '%' && at(&chars, i + 1) == '%' {
            break;
        } else if c == ';' {
            flush_statement(&mut cur, out);
        } else {
            cur.push(c);
        }
    }
    flush_statement(&mut cur, out);
}

pub(super) fn statements_of(src: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in src_lines(src) {
        split_statements(line, &mut out);
    }
    out
}

fn header_kind(statements: &[String]) -> Option<String> {
    let kind = first_word(statements.first()?);
    (!kind.is_empty()).then(|| ascii_lower(kind))
}

/// The kind of diagram `src` declares, or `None` if its header names no type this renderer draws.
pub(super) fn diagram_kind(src: &str) -> Option<DiagramKind> {
    let kind = header_kind(&statements_of(src))?;
    if kind == "graph" || kind == "flowchart" {
        Some(DiagramKind::Flowchart)
    } else if kind.starts_with("statediagram") {
        Some(DiagramKind::State)
    } else if kind.starts_with("classdiagram") {
        Some(DiagramKind::Class)
    } else if kind == "erdiagram" {
        Some(DiagramKind::Er)
    } else if kind == "sequencediagram" {
        Some(DiagramKind::Sequence)
    } else {
        None
    }
}

// ----------------------------------------------------------------- flowchart

pub(super) fn parse_graph(src: &str) -> Option<Graph> {
    let statements = statements_of(src);
    let kind = header_kind(&statements)?;
    if kind != "graph" && kind != "flowchart" {
        return None;
    }
    let header_words = words(&statements[0]);
    let mut graph = Graph::new(parse_dir(header_words.get(1).copied().unwrap_or("TB")));
    let mut stack: Vec<usize> = Vec::new();

    for st in &statements[1..] {
        match ascii_lower(first_word(st)).as_str() {
            "subgraph" => {
                if graph.groups.len() >= MAX_GROUPS || stack.len() >= MAX_GROUP_DEPTH {
                    return None;
                }
                let (id, label) = parse_subgraph_decl(trim(&st["subgraph".len()..]));
                graph.groups.push(Group {
                    id,
                    label,
                    parent: stack.last().copied(),
                });
                stack.push(graph.groups.len() - 1);
                graph.cur_group = stack.last().copied();
                continue;
            }
            "end" => {
                stack.pop();
                graph.cur_group = stack.last().copied();
                continue;
            }
            "classdef" | "class" | "style" | "linkstyle" | "click" | "direction" => continue,
            _ => {}
        }
        parse_statement(st, &mut graph);
        if graph.over_cap {
            return None;
        }
    }
    (!graph.nodes.is_empty()).then_some(graph)
}

/// `subgraph id[Title]`, `subgraph "Title"`, or a bare title.
fn parse_subgraph_decl(rest: &str) -> (String, String) {
    if let Some(after) = rest.strip_prefix('"')
        && let Some(close) = after.find('"')
    {
        let label = &after[..close];
        return (label.to_string(), decode_html_entities(label));
    }
    if let Some(open) = rest.find('[') {
        let id = trim(&rest[..open]);
        let label = clean_label(trim(rest[open + 1..].trim_end_matches(']')));
        if !id.is_empty() && !label.is_empty() {
            return (id.to_string(), label);
        }
    }
    (rest.to_string(), rest.to_string())
}

struct Chain {
    group: Vec<usize>,
    next: usize,
}

/// A chain of `node link node link node ...`, each link fanning out over `&`. Keeps the parsed prefix.
fn parse_statement(st: &str, graph: &mut Graph) {
    let chars: Vec<char> = st.chars().collect();
    let Some(head) = parse_node_group(&chars, 0, graph) else {
        graph
            .warnings
            .push(format!("dropped, does not start with a node: \"{st}\""));
        return;
    };
    let mut prev = head.group;
    let mut i = head.next;

    loop {
        i = skip_spaces(&chars, i);
        if i >= chars.len() {
            break;
        }
        let Some(link) = parse_link(&chars, i) else {
            graph.warnings.push(format!(
                "dropped, expected a link: \"{}\"",
                collect(&chars, i, chars.len())
            ));
            break;
        };
        i = skip_spaces(&chars, link.next);
        let Some(target) = parse_node_group(&chars, i, graph) else {
            graph
                .warnings
                .push(format!("dropped, link has no target: \"{st}\""));
            break;
        };
        i = target.next;
        for &f in &prev {
            for &t in &target.group {
                // `A <-- B` reads right-to-left: swap the endpoints so the written arrow becomes a forward head.
                let reversed = link.left == Head::Arrow && link.right != Head::Arrow;
                let pushed = graph.push_edge(Edge {
                    from: if reversed { t } else { f },
                    to: if reversed { f } else { t },
                    label: link.label.clone(),
                    head_to: if reversed { Head::Arrow } else { link.right },
                    head_from: if reversed { link.right } else { link.left },
                    line: link.line,
                });
                if !pushed {
                    return;
                }
            }
        }
        prev = target.group;
    }
}

/// One or more nodes joined by `&`, which fan out into a cross product.
fn parse_node_group(chars: &[char], start: usize, graph: &mut Graph) -> Option<Chain> {
    let first = parse_node(chars, start, graph)?;
    let mut group = vec![first.0];
    let mut i = first.1;
    loop {
        let j = skip_spaces(chars, i);
        if at(chars, j) != '&' {
            break;
        }
        let next = parse_node(chars, j + 1, graph)?;
        group.push(next.0);
        i = next.1;
    }
    Some(Chain { group, next: i })
}

fn skip_spaces(chars: &[char], mut i: usize) -> usize {
    while i < chars.len() && (chars[i] == ' ' || chars[i] == '\t') {
        i += 1;
    }
    i
}

fn parse_node(chars: &[char], start: usize, graph: &mut Graph) -> Option<(usize, usize)> {
    let mut i = skip_spaces(chars, start);
    let id_start = i;
    while i < chars.len() && is_id_char(chars[i]) {
        i += 1;
    }
    if i == id_start {
        return None;
    }
    let id = collect(chars, id_start, i);

    let shaped = read_shape_at(chars, i);
    if let Some(unclosed) = shaped.unclosed {
        graph.warnings.push(format!(
            "node \"{id}\": label is missing its closing `{unclosed}`"
        ));
    }
    let index = graph.node_index(&id, shaped.label.as_deref(), shaped.shape)?;

    // `id:::name` attaches a style class; swallow it so the statement keeps parsing.
    let mut next = shaped.after;
    if has_at(chars, next, ":::") {
        let mut k = next + 3;
        while k < chars.len() && (is_id_char(chars[k]) || chars[k] == '-') {
            k += 1;
        }
        // A name never ends in `-`: back off so `A:::x-->B` keeps its link.
        while k > next + 3 && chars[k - 1] == '-' {
            k -= 1;
        }
        if k > next + 3 {
            next = k;
        }
    }
    Some((index, next))
}

struct Shaped {
    shape: Shape,
    label: Option<String>,
    after: usize,
    /// The closing token expected but never found.
    unclosed: Option<&'static str>,
}

/// Dispatches on the bracket following an id to pick shape and closing token.
fn read_shape_at(chars: &[char], i: usize) -> Shaped {
    let c = at(chars, i);
    let n = at(chars, i + 1);
    match c {
        '[' => match n {
            '[' => read_shape(chars, i + 2, "]]", Shape::Rect),
            '(' => read_shape(chars, i + 2, ")]", Shape::Round),
            _ => read_shape(chars, i + 1, "]", Shape::Rect),
        },
        '(' => match n {
            '(' => read_shape(chars, i + 2, "))", Shape::Round),
            '[' => read_shape(chars, i + 2, "])", Shape::Round),
            _ => read_shape(chars, i + 1, ")", Shape::Round),
        },
        '{' => match n {
            '{' => read_shape(chars, i + 2, "}}", Shape::Diamond),
            _ => read_shape(chars, i + 1, "}", Shape::Diamond),
        },
        '>' => read_shape(chars, i + 1, "]", Shape::Rect),
        _ => Shaped {
            shape: Shape::Rect,
            label: None,
            after: i,
            unclosed: None,
        },
    }
}

/// Reads label text up to `closer`. A label whose first non-space character is `"` ignores the closer until the
/// quote closes.
fn read_shape(chars: &[char], start: usize, closer: &'static str, shape: Shape) -> Shaped {
    let mut j = start;
    while at(chars, j) == ' ' || at(chars, j) == '\t' {
        j += 1;
    }
    let quoted = at(chars, j) == '"';

    let mut i = start;
    let mut text = String::new();
    let mut in_quotes = false;
    while i < chars.len() {
        let c = chars[i];
        if quoted && c == '"' {
            in_quotes = !in_quotes;
            text.push(c);
            i += 1;
            continue;
        }
        if !in_quotes && has_at(chars, i, closer) {
            return Shaped {
                shape,
                label: Some(clean_label(&text)),
                after: i + closer.chars().count(),
                unclosed: None,
            };
        }
        text.push(c);
        i += 1;
    }
    Shaped {
        shape,
        label: Some(clean_label(&text)),
        after: chars.len(),
        unclosed: Some(closer),
    }
}

fn is_link_char(c: char) -> bool {
    matches!(c, '-' | '.' | '=' | '<' | '>')
}

struct Link {
    left: Head,
    right: Head,
    line: LineKind,
    label: Option<String>,
    next: usize,
}

/// Reads a link operator and its label: `-->|text|`, or the inline `-- text -->` when the first operator had no head.
fn parse_link(chars: &[char], start: usize) -> Option<Link> {
    let mut i = skip_spaces(chars, start);
    let mut left = Head::None;
    // A leading `o`/`x` decorates the tail, but only directly before an operator.
    if (at(chars, i) == 'o' || at(chars, i) == 'x') && matches!(at(chars, i + 1), '-' | '.' | '=') {
        left = if at(chars, i) == 'o' {
            Head::Circle
        } else {
            Head::Cross
        };
        i += 1;
    }

    let op_start = i;
    while i < chars.len() && is_link_char(chars[i]) {
        i += 1;
    }
    if i == op_start {
        return None;
    }
    let op1 = collect(chars, op_start, i);
    if left == Head::None && op1.starts_with('<') {
        left = Head::Arrow;
    }

    let mut line = line_kind(&op1);
    let mut right = if op1.contains('>') {
        Head::Arrow
    } else {
        Head::None
    };
    if right == Head::None
        && let Some((head, next)) = trailing_head(chars, i)
    {
        right = head;
        i = next;
    }

    if at(chars, i) == '|' && i < chars.len() {
        i += 1;
        let l_start = i;
        while i < chars.len() && chars[i] != '|' {
            i += 1;
        }
        let label = clean_label(&collect(chars, l_start, i));
        if at(chars, i) == '|' && i < chars.len() {
            i += 1;
        }
        return Some(Link {
            left,
            right,
            line,
            label: non_empty(label),
            next: i,
        });
    }

    if right == Head::None {
        let text_start = skip_spaces(chars, i);
        let mut j = text_start;
        while j < chars.len() && !is_link_char(chars[j]) {
            j += 1;
        }
        if j < chars.len() && j > text_start && chars[j] != '<' {
            let text = collect(chars, text_start, j);
            let op2_start = j;
            while j < chars.len() && is_link_char(chars[j]) {
                j += 1;
            }
            let op2 = collect(chars, op2_start, j);
            if op2.contains('>') {
                right = Head::Arrow;
            } else if let Some((head, next)) = trailing_head(chars, j) {
                right = head;
                j = next;
            }
            if line == LineKind::Solid {
                line = line_kind(&op2);
            }
            return Some(Link {
                left,
                right,
                line,
                label: non_empty(clean_label(&text)),
                next: j,
            });
        }
    }

    Some(Link {
        left,
        right,
        line,
        label: None,
        next: i,
    })
}

fn line_kind(op: &str) -> LineKind {
    if op.contains('=') {
        LineKind::Thick
    } else if op.contains('.') {
        LineKind::Dotted
    } else {
        LineKind::Solid
    }
}

/// A trailing `o`/`x` head, only when followed by a statement boundary.
fn trailing_head(chars: &[char], i: usize) -> Option<(Head, usize)> {
    let head = match chars.get(i)? {
        'o' => Head::Circle,
        'x' => Head::Cross,
        _ => return None,
    };
    let boundary = match chars.get(i + 1) {
        None => true,
        Some(c) => matches!(c, ' ' | '\t' | '|' | '&' | ';'),
    };
    boundary.then_some((head, i + 1))
}

// --------------------------------------------------------------------- state

pub(super) fn parse_state(src: &str) -> Option<Graph> {
    let statements = statements_of(src);
    let kind = header_kind(&statements)?;
    if !kind.starts_with("statediagram") {
        return None;
    }
    let mut graph = Graph::new(Dir::Down);
    let mut in_note = false;

    for raw in &statements[1..] {
        if in_note {
            if ascii_lower(raw) == "end note" {
                in_note = false;
            }
            continue;
        }
        let st = drop_style_tags(raw);
        let first = ascii_lower(first_word(&st));
        if first == "direction" {
            graph.dir = parse_dir(words(&st).get(1).copied().unwrap_or(""));
        } else if first == "note" {
            if !st.contains(':') {
                in_note = true;
            }
        } else if first == "state" {
            parse_state_decl(&st, &mut graph)?;
        } else if ["classdef", "class", "hide", "scale", "}", "--"].contains(&first.as_str()) {
            // Styling and composite-state punctuation carry no layout meaning.
        } else if st.contains("-->") {
            parse_transition(&st, &mut graph)?;
        } else {
            parse_state_desc(&st, &mut graph)?;
        }
        if graph.over_cap {
            return None;
        }
    }
    (!graph.nodes.is_empty()).then_some(graph)
}

/// `state "Label" as id`, `state id <<choice>>`, or `state id {`.
fn parse_state_decl(st: &str, graph: &mut Graph) -> Option<()> {
    let rest = trim(&st["state".len()..]);
    let rest = trim(rest.strip_suffix('{').unwrap_or(rest));
    if rest.is_empty() {
        return Some(());
    }

    if let Some(after_quote) = rest.strip_prefix('"') {
        let close = after_quote.find('"')?;
        let label = &after_quote[..close];
        let after = trim(&after_quote[close + 1..]);
        let id = match after.strip_prefix("as") {
            Some(name) => trim(name),
            None => label,
        };
        return graph
            .node_label(id, &decode_html_entities(label))
            .map(|_| ());
    }

    let mut shape = Shape::Round;
    let mut id = rest;
    let mut stereotyped = false;
    if let Some(pos) = rest.find("<<") {
        let tail = &rest[pos + 2..];
        let stereo = trim(tail.strip_suffix(">>").unwrap_or(tail));
        if stereo == "choice" {
            shape = Shape::Diamond;
        }
        id = trim(&rest[..pos]);
        stereotyped = true;
    }
    if id.is_empty() || has_space(id) {
        return None;
    }
    graph
        .node_index(id, stereotyped.then_some(id), shape)
        .map(|_| ())
}

/// `A --> B: label`, including chains `A --> B --> C`.
fn parse_transition(st: &str, graph: &mut Graph) -> Option<()> {
    let mut rest = st.to_string();
    let mut prev: Option<usize> = None;

    while let Some((lhs, rhs)) = split_once(&rest, "-->") {
        let from_id = trim(trim_end(lhs).trim_end_matches('-'));
        let from = match prev {
            Some(p) => {
                // Mid-chain: the source is the previous target, so nothing may precede.
                if !from_id.is_empty() {
                    return None;
                }
                p
            }
            None => {
                if from_id.is_empty() {
                    return None;
                }
                state_endpoint(graph, from_id, true)?
            }
        };

        let next_arrow = rhs.find("-->");
        let to_part_raw = next_arrow.map_or(rhs, |n| &rhs[..n]);
        let tail = next_arrow.map_or("", |n| &rhs[n..]);

        let colon = split_once(to_part_raw, ":");
        let to_part = colon.map_or(to_part_raw, |c| c.0);
        let label = colon.and_then(|c| non_empty(decode_html_entities(trim(c.1))));

        let to_id =
            trim(trim_end(trim_start(to_part).trim_start_matches('>')).trim_end_matches('-'));
        if to_id.is_empty() {
            return None;
        }
        let to = state_endpoint(graph, to_id, false)?;

        if !graph.push_edge(Edge {
            from,
            to,
            label,
            head_to: Head::Arrow,
            head_from: Head::None,
            line: LineKind::Solid,
        }) {
            return Some(());
        }
        prev = Some(to);
        rest = tail.to_string();
    }
    Some(())
}

/// Removes every `:::name` style tag from a statement.
fn drop_style_tags(st: &str) -> String {
    let chars: Vec<char> = st.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if has_at(&chars, i, ":::") {
            let mut k = i + 3;
            while k < chars.len() && (is_id_char(chars[k]) || chars[k] == '-') {
                k += 1;
            }
            while k > i + 3 && chars[k - 1] == '-' {
                k -= 1;
            }
            if k > i + 3 {
                i = k;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// `[*]` is start or end depending on which side of the arrow it sits.
fn state_endpoint(graph: &mut Graph, id: &str, is_source: bool) -> Option<usize> {
    if id == "[*]" {
        return graph.node_index(
            if is_source { "[*]start" } else { "[*]end" },
            Some("●"),
            Shape::Round,
        );
    }
    graph.node_index(id, None, Shape::Round)
}

/// `id: description`, or a bare state name.
fn parse_state_desc(st: &str, graph: &mut Graph) -> Option<()> {
    if let Some((lhs, rhs)) = split_once(st, ":") {
        let id = trim(lhs);
        let desc = trim(rhs);
        if id.is_empty() || has_space(id) || desc.is_empty() {
            return None;
        }
        return graph
            .node_label(id, &decode_html_entities(desc))
            .map(|_| ());
    }
    if has_space(st) {
        return None;
    }
    graph.node_index(st, None, Shape::Round).map(|_| ())
}

// --------------------------------------------------------------------- class

/// A class or ER diagram: the graph plus per-node compartment content, parallel to `graph.nodes`.
pub(super) struct Boxed {
    pub graph: Graph,
    pub infos: Vec<ClassInfo>,
}

/// Relation operators, longest-first so `--|>` wins over `--`.
const CLASS_OPS: [(&str, Head, Head, LineKind); 14] = [
    ("<|--", Head::Triangle, Head::None, LineKind::Solid),
    ("--|>", Head::None, Head::Triangle, LineKind::Solid),
    ("<|..", Head::Triangle, Head::None, LineKind::Dotted),
    ("..|>", Head::None, Head::Triangle, LineKind::Dotted),
    ("*--", Head::DiamondFill, Head::None, LineKind::Solid),
    ("--*", Head::None, Head::DiamondFill, LineKind::Solid),
    ("o--", Head::DiamondOpen, Head::None, LineKind::Solid),
    ("--o", Head::None, Head::DiamondOpen, LineKind::Solid),
    ("<--", Head::Arrow, Head::None, LineKind::Solid),
    ("-->", Head::None, Head::Arrow, LineKind::Solid),
    ("<..", Head::Arrow, Head::None, LineKind::Dotted),
    ("..>", Head::None, Head::Arrow, LineKind::Dotted),
    ("--", Head::None, Head::None, LineKind::Solid),
    ("..", Head::None, Head::None, LineKind::Dotted),
];

const MAX_CLASS_OP: usize = 4;

fn sync_infos(graph: &Graph, infos: &mut Vec<ClassInfo>) {
    while infos.len() < graph.nodes.len() {
        infos.push(ClassInfo::default());
    }
}

/// Declares a class, keeping `infos` aligned with `graph.nodes`.
fn declare(graph: &mut Graph, infos: &mut Vec<ClassInfo>, name: &str) -> Option<usize> {
    let idx = graph.node_index(name, None, Shape::Rect);
    sync_infos(graph, infos);
    idx
}

pub(super) fn parse_class(src: &str) -> Option<Boxed> {
    let statements = statements_of(src);
    let kind = header_kind(&statements)?;
    if !kind.starts_with("classdiagram") {
        return None;
    }
    let mut graph = Graph::new(Dir::Down);
    let mut infos: Vec<ClassInfo> = Vec::new();
    let mut cur_class: Option<usize> = None;

    for raw in &statements[1..] {
        if let Some(c) = cur_class {
            if raw == "}" {
                cur_class = None;
            } else {
                push_member(&mut infos[c], raw);
            }
            continue;
        }
        let st = drop_style_tags(raw);
        let first = ascii_lower(first_word(&st));
        if first == "direction" {
            graph.dir = parse_dir(words(&st).get(1).copied().unwrap_or(""));
            continue;
        }
        if [
            "note",
            "callback",
            "click",
            "link",
            "style",
            "cssclass",
            "classdef",
            "namespace",
            "}",
        ]
        .contains(&first.as_str())
        {
            continue;
        }
        if first == "class" {
            let rest = trim(&st["class".len()..]);
            let open = rest.ends_with('{');
            let name = if open {
                trim(&rest[..rest.len() - 1])
            } else {
                rest
            };
            if name.is_empty() || has_space(name) {
                return None;
            }
            let idx = declare(&mut graph, &mut infos, name)?;
            if open {
                cur_class = Some(idx);
            }
            continue;
        }

        if let Some(after) = st.strip_prefix("<<") {
            let (annotation, name) = split_once(after, ">>")?;
            let name = trim(name);
            if name.is_empty() || has_space(name) {
                return None;
            }
            let idx = declare(&mut graph, &mut infos, name)?;
            infos[idx].annotation = Some(trim(annotation).to_string());
            continue;
        }

        if let Some(rel) = parse_class_relation(&st) {
            let f = declare(&mut graph, &mut infos, &rel.from)?;
            let t = declare(&mut graph, &mut infos, &rel.to)?;
            if graph.edges.len() >= MAX_EDGES {
                return None;
            }
            graph.edges.push(Edge {
                from: f,
                to: t,
                label: rel.label,
                head_to: rel.head_to,
                head_from: rel.head_from,
                line: rel.line,
            });
            continue;
        }

        if let Some((id, text)) = split_once(&st, ":") {
            let (id, text) = (trim(id), trim(text));
            if id.is_empty() || has_space(id) || text.is_empty() {
                return None;
            }
            let idx = declare(&mut graph, &mut infos, id)?;
            push_member(&mut infos[idx], text);
            continue;
        }
        return None;
    }

    if graph.nodes.is_empty() {
        return None;
    }
    sync_infos(&graph, &mut infos);
    Some(Boxed { graph, infos })
}

/// Adds a member to the attribute or method compartment, eliding past the cap.
fn push_member(info: &mut ClassInfo, raw: &str) {
    if let Some(after) = raw.strip_prefix("<<") {
        if let Some((annotation, _)) = split_once(after, ">>") {
            info.annotation = Some(trim(annotation).to_string());
        }
        return;
    }
    let member = decode_html_entities(&display_generics(trim(raw)));
    let list = if member.contains('(') {
        &mut info.methods
    } else {
        &mut info.attrs
    };
    if list.len() < MAX_MEMBERS {
        list.push(member);
    } else if list.len() == MAX_MEMBERS {
        list.push(crate::theme::glyphs::set().ellipsis.to_string());
    }
}

struct ClassRelation {
    from: String,
    to: String,
    head_from: Head,
    head_to: Head,
    line: LineKind,
    label: Option<String>,
}

fn parse_class_relation(st: &str) -> Option<ClassRelation> {
    let chars: Vec<char> = st.chars().collect();
    let mut found: Option<(usize, &'static str, Head, Head, LineKind)> = None;

    'outer: for pos in 0..chars.len() {
        let tail = collect(&chars, pos, pos + MAX_CLASS_OP);
        for &(op, head_from, head_to, line) in &CLASS_OPS {
            if !tail.starts_with(op) {
                continue;
            }
            // `o` is also an identifier character: skip a match glued to a name.
            if op.starts_with('o') && pos > 0 && is_id_char(chars[pos - 1]) {
                continue;
            }
            if op.ends_with('o')
                && let Some(&after) = chars.get(pos + op.chars().count())
                && is_id_char(after)
            {
                continue;
            }
            found = Some((pos, op, head_from, head_to, line));
            break 'outer;
        }
    }
    let (pos, op, head_from, head_to, line) = found?;

    let lhs_raw = trim(&collect(&chars, 0, pos)).to_string();
    let rhs_raw = trim(&collect(&chars, pos + op.chars().count(), chars.len())).to_string();

    let (lhs, card_from) = strip_cardinality_suffix(&lhs_raw);
    let (rhs, card_to) = strip_cardinality_prefix(&rhs_raw);

    let split = split_once(&rhs, ":");
    let to_id = trim(split.map_or(rhs.as_str(), |s| s.0)).to_string();
    let rel_label = split.and_then(|s| non_empty(decode_html_entities(trim(s.1))));

    if lhs.is_empty() || to_id.is_empty() || has_space(&lhs) || has_space(&to_id) {
        return None;
    }
    let parts: Vec<String> = [card_from, rel_label.unwrap_or_default(), card_to]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    Some(ClassRelation {
        from: lhs,
        to: to_id,
        head_from,
        head_to,
        line,
        label: non_empty(parts.join(" ")),
    })
}

/// `Class "1"`: a quoted cardinality trailing the left-hand name.
fn strip_cardinality_suffix(s: &str) -> (String, String) {
    let t = trim_end(s);
    if let Some(rest) = t.strip_suffix('"')
        && let Some(q) = rest.rfind('"')
    {
        return (trim_end(&rest[..q]).to_string(), rest[q + 1..].to_string());
    }
    (t.to_string(), String::new())
}

/// `"0..*" Class`: a quoted cardinality leading the right-hand name.
fn strip_cardinality_prefix(s: &str) -> (String, String) {
    let t = trim_start(s);
    if let Some(rest) = t.strip_prefix('"')
        && let Some(q) = rest.find('"')
    {
        return (
            trim_start(&rest[q + 1..]).to_string(),
            rest[..q].to_string(),
        );
    }
    (t.to_string(), String::new())
}

/// Mermaid writes generics as `List~T~`; shows them as `List<T>`.
fn display_generics(s: &str) -> String {
    let mut out = String::new();
    let mut open = false;
    for c in s.chars() {
        if c == '~' {
            out.push(if open { '>' } else { '<' });
            open = !open;
        } else {
            out.push(c);
        }
    }
    out
}

// ------------------------------------------------------------------------ ER

pub(super) fn parse_er(src: &str) -> Option<Boxed> {
    let statements = statements_of(src);
    if header_kind(&statements).as_deref() != Some("erdiagram") {
        return None;
    }
    let mut graph = Graph::new(Dir::Down);
    let mut infos: Vec<ClassInfo> = Vec::new();
    let mut cur_entity: Option<usize> = None;

    for st in &statements[1..] {
        if let Some(e) = cur_entity {
            if st == "}" {
                cur_entity = None;
            } else {
                push_er_attribute(&mut infos[e], st);
            }
            continue;
        }

        if let Some((rel, label)) = split_er_relationship(st) {
            let tokens = words(rel);
            if tokens.len() != 3 {
                return None;
            }
            let op = parse_er_op(tokens[1])?;
            let f = er_entity(&mut graph, &mut infos, tokens[0])?;
            let t = er_entity(&mut graph, &mut infos, tokens[2])?;
            if graph.edges.len() >= MAX_EDGES {
                return None;
            }
            let rel_label = label.map_or(String::new(), |l| clean_label(&l));
            let parts: Vec<String> = [op.card_l, rel_label, op.card_r]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect();
            graph.edges.push(Edge {
                from: f,
                to: t,
                label: non_empty(parts.join(" ")),
                head_to: Head::None,
                head_from: Head::None,
                line: op.line,
            });
            continue;
        }

        let open = st.ends_with('{');
        let decl = if open {
            trim(&st[..st.len() - 1])
        } else {
            st.as_str()
        };
        if decl.is_empty() || words(decl).len() != 1 {
            return None;
        }
        let idx = er_entity(&mut graph, &mut infos, decl)?;
        if open {
            cur_entity = Some(idx);
        }
    }

    if graph.nodes.is_empty() {
        return None;
    }
    sync_infos(&graph, &mut infos);
    Some(Boxed { graph, infos })
}

fn er_entity(graph: &mut Graph, infos: &mut Vec<ClassInfo>, token: &str) -> Option<usize> {
    let idx = if let Some(open) = token.find('[') {
        let id = &token[..open];
        let label = clean_label(token[open + 1..].trim_end_matches(']'));
        if id.is_empty() || label.is_empty() {
            return None;
        }
        graph.node_label(id, &label)
    } else {
        graph.node_index(token, None, Shape::Rect)
    }?;
    sync_infos(graph, infos);
    Some(idx)
}

fn split_er_relationship(st: &str) -> Option<(&str, Option<String>)> {
    let split = split_once(st, ":");
    let rel = split.map_or(st, |s| s.0);
    let label = split.map(|s| trim(s.1).to_string());
    words(rel)
        .iter()
        .any(|t| parse_er_op(t).is_some())
        .then_some((rel, label))
}

struct ErOp {
    card_l: String,
    card_r: String,
    line: LineKind,
}

/// A crow's-foot operator: two cardinality glyphs around `--` or `..`.
fn parse_er_op(tok: &str) -> Option<ErOp> {
    if tok.len() != 6 || !tok.is_ascii() {
        return None;
    }
    let line = match &tok[2..4] {
        "--" => LineKind::Solid,
        ".." => LineKind::Dotted,
        _ => return None,
    };
    Some(ErOp {
        card_l: er_card(&tok[0..2])?.to_string(),
        card_r: er_card(&tok[4..6])?.to_string(),
        line,
    })
}

fn er_card(tok: &str) -> Option<&'static str> {
    match tok {
        "|o" | "o|" => Some("0..1"),
        "||" => Some("1"),
        "}o" | "o{" => Some("0..*"),
        "}|" | "|{" => Some("1..*"),
        _ => None,
    }
}

/// ER attributes are `type name`; a trailing quoted comment is dropped.
fn push_er_attribute(info: &mut ClassInfo, raw: &str) {
    let parts: Vec<&str> = words(raw)
        .into_iter()
        .take_while(|tok| !tok.starts_with('"'))
        .collect();
    if parts.is_empty() {
        return;
    }
    let line = decode_html_entities(&parts.join(" "));
    if info.attrs.len() < MAX_MEMBERS {
        info.attrs.push(line);
    } else if info.attrs.len() == MAX_MEMBERS {
        info.attrs
            .push(crate::theme::glyphs::set().ellipsis.to_string());
    }
}

// ------------------------------------------------------------------ sequence

/// Message operators, longest-first so `-->>` wins over `-->`.
const SEQ_OPS: [(&str, bool, SeqHead); 8] = [
    ("-->>", true, SeqHead::Arrow),
    ("->>", false, SeqHead::Arrow),
    ("--x", true, SeqHead::Cross),
    ("-x", false, SeqHead::Cross),
    ("--)", true, SeqHead::Arrow),
    ("-)", false, SeqHead::Arrow),
    ("-->", true, SeqHead::Arrow),
    ("->", false, SeqHead::Arrow),
];

const MAX_SEQ_OP: usize = 4;

pub(super) fn parse_sequence(src: &str) -> Option<Sequence> {
    let statements = statements_of(src);
    if header_kind(&statements).as_deref() != Some("sequencediagram") {
        return None;
    }
    let mut seq = Sequence::default();
    let mut autonumber = false;
    let mut msg_count = 0;
    // One entry per open block; `true` when it draws a divider on `end`.
    let mut blocks: Vec<bool> = Vec::new();

    for st in &statements[1..] {
        let first = first_word(st);
        let lower = ascii_lower(first);

        if lower == "participant" || lower == "actor" {
            let rest = trim(&st[first.len()..]);
            if rest.is_empty() {
                return None;
            }
            let alias = split_once(rest, " as ");
            let id = trim(alias.map_or(rest, |a| a.0));
            let label = alias.map(|a| clean_label(a.1));
            seq.participant(id, label.as_deref())?;
            continue;
        }
        if lower == "autonumber" {
            autonumber = true;
            continue;
        }
        if [
            "activate",
            "deactivate",
            "create",
            "destroy",
            "title",
            "acctitle",
            "accdescr",
            "links",
            "link",
            "properties",
        ]
        .contains(&lower.as_str())
        {
            continue;
        }
        if lower == "note" {
            let (anchor, text) = parse_note_anchor(trim(&st[first.len()..]), &mut seq)?;
            if seq.items.len() >= MAX_SEQ_ITEMS {
                return None;
            }
            seq.items.push(SeqItem::Note { anchor, text });
            continue;
        }
        if [
            "loop", "alt", "opt", "par", "critical", "break", "else", "and", "option",
        ]
        .contains(&lower.as_str())
        {
            if ["else", "and", "option"].contains(&lower.as_str()) {
                // A continuation only divides a block that opened one.
                if blocks.last() != Some(&true) {
                    continue;
                }
            } else {
                blocks.push(true);
            }
            if seq.items.len() >= MAX_SEQ_ITEMS {
                return None;
            }
            seq.items.push(SeqItem::Divider {
                text: decode_html_entities(st),
            });
            continue;
        }
        if lower == "rect" || lower == "box" {
            blocks.push(false);
            continue;
        }
        if lower == "end" {
            if blocks.pop() == Some(true) {
                if seq.items.len() >= MAX_SEQ_ITEMS {
                    return None;
                }
                seq.items.push(SeqItem::Divider {
                    text: "end".to_string(),
                });
            }
            continue;
        }

        let msg = parse_seq_message(st, &mut seq)?;
        let mut text = msg.text;
        if autonumber {
            msg_count += 1;
            text = Some(match text {
                None => format!("{msg_count}."),
                Some(t) => format!("{msg_count}. {t}"),
            });
        }
        if seq.items.len() >= MAX_SEQ_ITEMS {
            return None;
        }
        seq.items.push(SeqItem::Message {
            from: msg.from,
            to: msg.to,
            text,
            dashed: msg.dashed,
            head: msg.head,
        });
    }

    (!seq.labels.is_empty()).then_some(seq)
}

fn parse_note_anchor(rest: &str, seq: &mut Sequence) -> Option<(NoteAnchor, String)> {
    let lower = ascii_lower(rest);
    // ASCII lowercasing keeps byte offsets, so the prefix lengths index `rest` too.
    let (kind, ids_and_text) = if lower.starts_with("over ") {
        (0, &rest["over ".len()..])
    } else if lower.starts_with("left of ") {
        (1, &rest["left of ".len()..])
    } else if lower.starts_with("right of ") {
        (2, &rest["right of ".len()..])
    } else {
        return None;
    };

    let (ids, text) = split_once(ids_and_text, ":")?;
    let text = decode_html_entities(trim(text));
    let parts: Vec<&str> = ids.split(',').map(trim).filter(|s| !s.is_empty()).collect();
    let first = parts.first()?;
    let a = seq.participant(first, None)?;

    match kind {
        1 => Some((NoteAnchor::Left { at: a }, text)),
        2 => Some((NoteAnchor::Right { at: a }, text)),
        _ => {
            let mut b = a;
            if let Some(second) = parts.get(1) {
                b = seq.participant(second, None)?;
            }
            Some((
                NoteAnchor::Over {
                    from: a.min(b),
                    to: a.max(b),
                },
                text,
            ))
        }
    }
}

struct SeqMessage {
    from: usize,
    to: usize,
    text: Option<String>,
    dashed: bool,
    head: SeqHead,
}

fn parse_seq_message(st: &str, seq: &mut Sequence) -> Option<SeqMessage> {
    let chars: Vec<char> = st.chars().collect();
    let mut found: Option<(usize, &'static str, bool, SeqHead)> = None;
    'outer: for pos in 0..chars.len() {
        let tail = collect(&chars, pos, pos + MAX_SEQ_OP);
        for &(op, dashed, head) in &SEQ_OPS {
            if tail.starts_with(op) {
                found = Some((pos, op, dashed, head));
                break 'outer;
            }
        }
    }
    let (pos, op, dashed, head) = found?;

    let from_id = trim(&collect(&chars, 0, pos)).to_string();
    if from_id.is_empty() {
        return None;
    }
    // `+`/`-` activate and deactivate the target; they carry no layout meaning.
    let after = collect(&chars, pos + op.chars().count(), chars.len());
    let rest = trim_start(&after).trim_start_matches(['+', '-']);

    let split = split_once(rest, ":");
    let to_id = trim(split.map_or(rest, |s| s.0));
    let text = split.and_then(|s| non_empty(decode_html_entities(trim(s.1))));
    if to_id.is_empty() {
        return None;
    }

    let from = seq.participant(&from_id, None)?;
    let to = seq.participant(to_id, None)?;
    Some(SeqMessage {
        from,
        to,
        text,
        dashed,
        head,
    })
}

#[allow(dead_code)]
const _CAPS: usize = MAX_NODES;
