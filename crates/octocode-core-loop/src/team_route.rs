//! Agent messages stay with their parent, children and peers under the same lead. Other branches use their leads.
use octocode_core_contracts::team_route::Facts;

pub fn reachable(facts: &Facts) -> Vec<String> {
    facts
        .members
        .iter()
        .filter(|m| {
            m.id != facts.from
                && (m.parent_id.as_deref() == Some(&facts.from)
                    || facts.parent_id.as_deref() == Some(&m.id)
                    || (facts.parent_id.is_some() && m.parent_id == facts.parent_id)
                    || facts.answering.as_deref() == Some(&m.id)
                    || (facts.parent_id.is_none() && m.parent_id.is_none()))
        })
        .map(|m| m.id.clone())
        .collect()
}
