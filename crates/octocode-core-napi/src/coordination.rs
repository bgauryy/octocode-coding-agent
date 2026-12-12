//! Pure coordination rules; TypeScript supplies data and persists results.
use napi_derive::napi;

#[napi]
pub fn task_callback_plan(facts_json: String) -> napi::Result<String> {
    let facts =
        serde_json::from_str(&facts_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let plan = octocode_core_loop::task_callbacks::plan(facts).map_err(napi::Error::from_reason)?;
    serde_json::to_string(&plan).map_err(|e| napi::Error::from_reason(e.to_string()))
}

#[napi]
pub fn team_route_scope(facts_json: String) -> napi::Result<String> {
    let facts =
        serde_json::from_str(&facts_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    serde_json::to_string(&octocode_core_loop::team_route::reachable(&facts))
        .map_err(|e| napi::Error::from_reason(e.to_string()))
}
