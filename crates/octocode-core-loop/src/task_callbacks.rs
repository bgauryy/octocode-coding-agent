//! Ordered task prompts. The host persists the plan atomically with the task; the existing agent executes prompts.
use octocode_core_contracts::task_callbacks::{
    Facts, Next, Phase, Plan, Receipt, State, TaskCallbacks,
};

fn next(callbacks: &TaskCallbacks, state: State) -> Option<Next> {
    let (phase, queue) = match state {
        State::Todo | State::Ongoing => (Phase::Before, &callbacks.before),
        State::Done => (Phase::After, &callbacks.after),
        State::Dropped => return None,
    };
    queue
        .iter()
        .position(|p| p.completed.is_none())
        .map(|index| Next {
            phase,
            index,
            prompt: queue[index].prompt.clone(),
        })
}

pub fn plan(facts: Facts) -> Result<Plan, String> {
    let mut callbacks = facts.callbacks;
    if let Some(configure) = facts.configure {
        if facts.state != State::Todo
            || callbacks
                .before
                .iter()
                .chain(&callbacks.after)
                .any(|p| p.completed.is_some())
        {
            return Ok(Plan {
                next: next(&callbacks, facts.state),
                callbacks,
                refusal: Some("already_started".into()),
            });
        }
        callbacks = configure;
    }
    if callbacks
        .before
        .iter()
        .chain(&callbacks.after)
        .map(|p| p.prompt.len())
        .sum::<usize>()
        > 65_536
    {
        return Err("task callback prompts total at most 65536 bytes".into());
    }
    for queue in [&callbacks.before, &callbacks.after] {
        if queue.len() > 32 {
            return Err("at most 32 prompts per phase".into());
        }
        let mut pending = false;
        for callback in queue {
            if callback.prompt.trim().is_empty() || callback.prompt.len() > 16_384 {
                return Err("callback prompt must contain 1..16384 bytes".into());
            }
            if pending && callback.completed.is_some() {
                return Err("non-contiguous callback receipts".into());
            }
            pending |= callback.completed.is_none();
        }
    }
    if matches!(facts.state, State::Done | State::Dropped)
        && matches!(facts.next_state, State::Todo | State::Ongoing)
    {
        for callback in callbacks.before.iter_mut().chain(&mut callbacks.after) {
            callback.completed = None;
        }
    }
    let mut refusal = None;
    if let Some(ack) = facts.ack {
        if facts.state != facts.next_state || !matches!(facts.state, State::Ongoing | State::Done) {
            refusal = Some("not_running".into());
        } else if ack.result.trim().is_empty() || ack.by.trim().is_empty() {
            return Err("callback acknowledgement needs result and actor".into());
        } else if next(&callbacks, facts.state)
            .is_some_and(|n| n.phase == ack.phase && n.index == ack.index)
        {
            let queue = if ack.phase == Phase::Before {
                &mut callbacks.before
            } else {
                &mut callbacks.after
            };
            queue[ack.index].completed = Some(Receipt {
                result: ack.result,
                by: ack.by,
                at: ack.at,
            });
        } else {
            refusal = Some("out_of_order".into());
        }
    }
    if facts.next_state == State::Done && callbacks.before.iter().any(|p| p.completed.is_none()) {
        refusal = Some("before_pending".into());
    }
    let state = if refusal.is_some() {
        facts.state
    } else {
        facts.next_state
    };
    Ok(Plan {
        next: next(&callbacks, state),
        callbacks,
        refusal,
    })
}

#[cfg(test)]
mod tests;
