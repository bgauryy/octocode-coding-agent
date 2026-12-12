use crate::{task_callbacks, team_route};
use serde::{Serialize, de::DeserializeOwned};

fn roundtrip<T: DeserializeOwned + Serialize>(text: &str) {
    for line in text.lines() {
        let decoded: T = serde_json::from_str(line).unwrap();
        assert_eq!(
            serde_json::to_value(decoded).unwrap(),
            serde_json::from_str::<serde_json::Value>(line).unwrap()
        );
    }
}

#[test]
fn typescript_coordination_contracts_roundtrip() {
    roundtrip::<task_callbacks::Facts>(include_str!("../fixtures/coordination/facts.ndjson"));
    roundtrip::<task_callbacks::Plan>(include_str!("../fixtures/coordination/plans.ndjson"));
    roundtrip::<team_route::Facts>(include_str!("../fixtures/coordination/routes.ndjson"));
}
