//! The rows for the current search, sort and filters, and the fork tree.

use super::*;

#[derive(Default)]
pub(super) struct Ordered<'a> {
    pub(super) list: Vec<Listed<'a>>,
    pub(super) nodes: std::rc::Rc<Vec<Node>>,
}

impl SessionLayer {
    // Navigation and painting share one ordering. Only painting needs labels and fork art.
    pub(super) fn ordered<'a>(
        &self,
        store: &'a Store,
        levels: usize,
    ) -> Result<Ordered<'a>, String> {
        let group = self.group_mode();
        let sessions_rev = store.overlay.data.sessions_rev;
        let removal_rev = store.overlay.data.session_removal_rev;
        let sessions_len = store.overlay.data.sessions.as_ref().map_or(0, Vec::len);
        let extras_len = store.overlay.data.session_extras.len();
        let mut cache = self.order_cache.borrow_mut();
        let hit = cache.as_ref().is_some_and(|cached| {
            let k = &cached.key;
            k.sort == self.sort
                && k.group == group
                && k.named_only == self.named_only
                && k.levels == levels
                && k.awaiting == self.awaiting
                && k.list_failed == self.list_failed
                && k.sessions_rev == sessions_rev
                && k.removal_rev == removal_rev
                && k.sessions == sessions_len
                && k.extras == extras_len
                && k.query == self.query
                && k.searched == self.searched
                && k.only == self.only_sorted
        });
        if !hit {
            let key = OrderKey {
                query: self.query.clone(),
                sort: self.sort,
                group,
                named_only: self.named_only,
                levels,
                awaiting: self.awaiting,
                list_failed: self.list_failed,
                searched: self.searched.clone(),
                sessions_rev,
                removal_rev,
                sessions: sessions_len,
                extras: extras_len,
                only: self.only_sorted.clone(),
            };
            let result = self.compute_order(store, levels).map(|order| {
                let list = order
                    .list
                    .iter()
                    .map(|listed| (listed.slot, listed.modified, listed.transcript_only))
                    .collect();
                (list, order.nodes)
            });
            *cache = Some(CachedOrder { key, result });
        }
        let cached = cache.as_ref().ok_or_else(String::new)?;
        let (listed, nodes) = cached.result.as_ref().map_err(Clone::clone)?;
        let sessions = store.overlay.data.sessions.as_deref().unwrap_or_default();
        let list: Vec<Listed<'a>> = listed
            .iter()
            .filter_map(|&(slot, modified, transcript_only)| {
                Some(Listed {
                    info: sessions.get(slot)?,
                    slot,
                    modified,
                    transcript_only,
                })
            })
            .collect();
        // A key that missed a change would leave the order pointing past the sessions: order them again instead.
        if list.len() != listed.len() || nodes.iter().any(|node| node.index >= list.len()) {
            drop(cache);
            *self.order_cache.borrow_mut() = None;
            return self.compute_order(store, levels);
        }
        Ok(Ordered {
            list,
            nodes: std::rc::Rc::clone(nodes),
        })
    }

    fn compute_order<'a>(&self, store: &'a Store, levels: usize) -> Result<Ordered<'a>, String> {
        let query = if self.query.trim().is_empty() {
            None
        } else {
            Some(parse_query(&self.query)?)
        };
        if self.awaiting || self.list_failed {
            return Ok(Ordered::default());
        }
        let Some(sessions) = store.overlay.data.sessions.as_ref() else {
            return Ok(Ordered::default());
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
        let mut list: Vec<Listed<'a>> = sessions
            .iter()
            .enumerate()
            .filter(|(_, info)| {
                self.only
                    .as_ref()
                    .is_none_or(|only| only.contains(&info.path) || only.contains(&info.id))
            })
            .filter(|(_, info)| !self.named_only || has_name(info))
            .map(|(slot, info)| Listed {
                info,
                slot,
                modified: parse_iso_ms(&info.modified).unwrap_or(0.0),
                transcript_only: false,
            })
            .collect();
        list.sort_by(|a, b| b.modified.total_cmp(&a.modified));
        let mut nodes: Vec<Node> = if let Some(query) = query {
            // Transcript hits follow title matches. Keep the reason without matching twice.
            let mut scored: Vec<_> = list
                .iter_mut()
                .enumerate()
                .filter_map(|(index, entry)| {
                    let score = match_session(entry.info, &query).or_else(|| {
                        entry.transcript_only = transcript_only(entry.info);
                        entry.transcript_only.then_some(f64::MAX)
                    })?;
                    Some((index, score))
                })
                .collect();
            if self.sort != Sort::Recent {
                scored.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
            }
            scored
                .into_iter()
                .map(|(index, _)| Node::flat(index))
                .collect()
        } else if self.sort == Sort::Threaded {
            Self::threaded(&list, levels)
        } else {
            (0..list.len()).map(Node::flat).collect()
        };
        if self.group_mode() == Some(true) {
            // First occurrence is the folder's newest session. Preserve that order.
            let mut indices = HashMap::new();
            let mut folders = Vec::new();
            for node in nodes.drain(..) {
                let cwd = list[node.index].info.cwd.as_str();
                let index = *indices.entry(cwd).or_insert_with(|| {
                    folders.push(Vec::new());
                    folders.len() - 1
                });
                folders[index].push(node);
            }
            nodes.extend(folders.into_iter().flatten());
        }
        Ok(Ordered {
            list,
            nodes: std::rc::Rc::new(nodes),
        })
    }

    /// The rows for the current search, sort and filters, or the search error.
    pub(super) fn rows<'a>(
        &self,
        store: &'a Store,
        width: usize,
        now_ms: f64,
    ) -> Result<Vec<Row<'a>>, String> {
        let Ordered { list, nodes } = self.ordered(store, width.saturating_sub(24) / 3)?;
        let extras = &store.overlay.data.session_extras;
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
                transcript_only: listed.transcript_only,
                modified: listed.modified,
                prefix: tree_prefix(node),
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
                let mut last = None;
                nodes
                    .iter()
                    .map(|node| {
                        let info = list[node.index].info;
                        let cwd = info.cwd.as_str();
                        let label = (last != Some(cwd)).then(|| {
                            if cwd.is_empty() {
                                "(unknown folder)".to_string()
                            } else {
                                let checkout =
                                    worktree_of(extras.get(&info.id)).map(checkout_label);
                                folder_column(
                                    &plain(&home_tilde(store, cwd)),
                                    checkout,
                                    width.saturating_sub(2).max(10),
                                )
                            }
                        });
                        last = Some(cwd);
                        make(node, label)
                    })
                    .collect()
            }
        })
    }

    /// The fork forest (`buildSessionTree`, `flattenSessionTree`): roots and children by their latest activity
    /// (their own or a descendant's), newest first.
    pub(super) fn threaded(list: &[Listed<'_>], levels: usize) -> Vec<Node> {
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
                // Only the visible suffix is rendered, even in a very deep fork chain.
                let mut ancestors = Vec::with_capacity(levels.min(node.depth + 1));
                if levels > 0 {
                    let start = node.ancestors.len().saturating_sub(levels - 1);
                    ancestors.extend_from_slice(&node.ancestors[start..]);
                    ancestors.push(node.depth > 0 && !node.last);
                }
                stack.push(Node {
                    index: *kid,
                    depth: node.depth + 1,
                    last: position + 1 == kids.len(),
                    ancestors,
                });
            }
            out.push(node);
        }
        // A parent cycle has no root. Keep its entire component selectable in recency order.
        out.extend(
            visited
                .into_iter()
                .enumerate()
                .filter(|(_, seen)| !seen)
                .map(|(index, _)| Node::flat(index)),
        );
        out
    }
}
