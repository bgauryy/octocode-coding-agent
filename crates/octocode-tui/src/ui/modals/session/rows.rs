//! The rows for the current search, sort and filters, and the fork tree.

use super::*;

impl SessionLayer {
    /// The rows for the current search, sort and filters, or the search error.
    pub(super) fn rows<'a>(
        &self,
        store: &'a Store,
        width: usize,
        now_ms: f64,
    ) -> Result<Vec<Row<'a>>, String> {
        let query = if self.query.trim().is_empty() {
            None
        } else {
            Some(parse_query(&self.query)?)
        };
        if self.awaiting || self.list_failed {
            return Ok(Vec::new());
        }
        let Some(sessions) = store.overlay.data.sessions.as_ref() else {
            return Ok(Vec::new());
        };
        let extras = &store.overlay.data.session_extras;
        // Marks from the host's search count while the box still holds that search.
        let marks_current = self.searched.as_deref() == Some(self.query.as_str());
        let transcript_only = |info: &SessionInfo| {
            marks_current
                && extras
                    .get(&info.id)
                    .is_some_and(|extras| extras.matched_transcript == Some(true))
        };
        // A row that matches only in its messages ranks after the rows its title matches.
        let matched = |info: &SessionInfo, query: &Query| {
            match_session(info, query).or_else(|| transcript_only(info).then_some(f64::MAX))
        };
        let mut list: Vec<Listed<'a>> = sessions
            .iter()
            .filter(|info| {
                self.only
                    .as_ref()
                    .is_none_or(|only| only.contains(&info.path) || only.contains(&info.id))
            })
            .filter(|info| !self.named_only || has_name(info))
            .map(|info| Listed {
                info,
                modified: parse_iso_ms(&info.modified).unwrap_or(0.0),
            })
            .collect();
        list.sort_by(|a, b| b.modified.total_cmp(&a.modified));
        let nodes: Vec<Node> = match (&query, self.sort) {
            (None, Sort::Threaded) => Self::threaded(&list),
            (None, _) => (0..list.len()).map(Node::flat).collect(),
            // Recency keeps the order and filters; the other sorts rank by score, then by recency.
            (Some(query), Sort::Recent) => (0..list.len())
                .filter(|index| matched(list[*index].info, query).is_some())
                .map(Node::flat)
                .collect(),
            (Some(query), _) => {
                let mut scored: Vec<(usize, f64)> = (0..list.len())
                    .filter_map(|index| {
                        matched(list[index].info, query).map(|score| (index, score))
                    })
                    .collect();
                scored.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
                scored
                    .into_iter()
                    .map(|(index, _)| Node::flat(index))
                    .collect()
            }
        };
        let by_path: HashMap<&str, &SessionInfo> = list
            .iter()
            .map(|listed| (listed.info.path.as_str(), listed.info))
            .collect();
        let make = |node: &Node, group: Option<String>| {
            let listed = list[node.index];
            let info = listed.info;
            Row {
                info,
                extras: extras.get(&info.id),
                transcript_only: query.as_ref().is_some_and(|query| {
                    match_session(info, query).is_none() && transcript_only(info)
                }),
                modified: listed.modified,
                prefix: tree_prefix(node, width),
                parent_title: info
                    .parent_session_path
                    .as_deref()
                    .and_then(|parent| by_path.get(parent))
                    .map(|parent| title_of(parent, 80))
                    .filter(|title| !title.is_empty()),
                group,
            }
        };
        Ok(match self.group_mode() {
            None => nodes.iter().map(|node| make(node, None)).collect(),
            Some(false) => {
                let mut last = "";
                nodes
                    .iter()
                    .map(|node| {
                        let bucket = day_bucket(list[node.index].modified, now_ms);
                        let label = (bucket != last).then(|| bucket.to_string());
                        last = bucket;
                        make(node, label)
                    })
                    .collect()
            }
            Some(true) => {
                // A folder's sessions gather under one label, folders in order of their newest session.
                let mut folders: Vec<(&str, Vec<&Node>)> = Vec::new();
                for node in &nodes {
                    let cwd = list[node.index].info.cwd.as_str();
                    match folders.iter_mut().find(|(folder, _)| *folder == cwd) {
                        Some((_, group)) => group.push(node),
                        None => folders.push((cwd, vec![node])),
                    }
                }
                let mut rows = Vec::with_capacity(nodes.len());
                for (cwd, group) in folders {
                    let checkout = group
                        .first()
                        .and_then(|node| worktree_of(extras.get(&list[node.index].info.id)))
                        .map(checkout_label);
                    for (position, node) in group.into_iter().enumerate() {
                        let label = (position == 0).then(|| {
                            if cwd.is_empty() {
                                "(unknown folder)".to_string()
                            } else {
                                folder_column(
                                    &plain(&home_tilde(store, cwd)),
                                    checkout,
                                    width.saturating_sub(2).max(10),
                                )
                            }
                        });
                        rows.push(make(node, label));
                    }
                }
                rows
            }
        })
    }

    /// The fork forest (`buildSessionTree`, `flattenSessionTree`): roots and children by their latest activity
    /// (their own or a descendant's), newest first.
    pub(super) fn threaded(list: &[Listed<'_>]) -> Vec<Node> {
        let by_path: HashMap<&str, usize> = list
            .iter()
            .enumerate()
            .map(|(index, listed)| (listed.info.path.as_str(), index))
            .collect();
        let mut children: Vec<Vec<usize>> = vec![Vec::new(); list.len()];
        let mut roots = Vec::new();
        for (index, listed) in list.iter().enumerate() {
            match listed
                .info
                .parent_session_path
                .as_deref()
                .and_then(|parent| by_path.get(parent))
                .filter(|parent| **parent != index)
            {
                Some(parent) => children[*parent].push(index),
                None => roots.push(index),
            }
        }
        // Latest activity per node, children before parents (an explicit stack: fork chains can be long).
        let mut latest: Vec<f64> = list.iter().map(|listed| listed.modified).collect();
        let mut ordered = Vec::with_capacity(list.len());
        let mut pending: Vec<usize> = roots.clone();
        let mut seen = vec![false; list.len()];
        while let Some(index) = pending.pop() {
            if std::mem::replace(&mut seen[index], true) {
                continue;
            }
            ordered.push(index);
            pending.extend(children[index].iter().copied());
        }
        for index in ordered.iter().rev() {
            let newest = children[*index]
                .iter()
                .map(|child| latest[*child])
                .fold(latest[*index], f64::max);
            latest[*index] = newest;
        }
        for kids in &mut children {
            kids.sort_by(|a, b| latest[*b].total_cmp(&latest[*a]));
        }
        roots.sort_by(|a, b| latest[*b].total_cmp(&latest[*a]));
        let mut out = Vec::with_capacity(list.len());
        let mut visited = vec![false; list.len()];
        let mut stack: Vec<Node> = roots
            .iter()
            .enumerate()
            .rev()
            .map(|(position, index)| Node {
                index: *index,
                depth: 0,
                last: position + 1 == roots.len(),
                ancestors: Vec::new(),
            })
            .collect();
        while let Some(node) = stack.pop() {
            if std::mem::replace(&mut visited[node.index], true) {
                continue;
            }
            let kids = &children[node.index];
            for (position, kid) in kids.iter().enumerate().rev() {
                let mut ancestors = node.ancestors.clone();
                ancestors.push(node.depth > 0 && !node.last);
                stack.push(Node {
                    index: *kid,
                    depth: node.depth + 1,
                    last: position + 1 == kids.len(),
                    ancestors,
                });
            }
            out.push(node);
        }
        out
    }
}
