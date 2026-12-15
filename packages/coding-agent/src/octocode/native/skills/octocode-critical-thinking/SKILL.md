---
name: octocode-critical-thinking
description: "Use to stress-test costly or hard-to-reverse decisions, plans, designs or unchecked claims."
---

# Octocode Critical Thinking

Route compute across four stacked cognitive tiers—use the cheapest tier that keeps prediction error near zero, escalating only when surprise, ambiguity or blast radius grows:

1. **Tier 1 — Reflexive & Deterministic:** Offload exact work to code, parsers, compilers, linters, search/LSP or `jq`/scripts; treat safety boundaries, schemas and permissions as unconditional invariants.
2. **Tier 2 — Associative & Fast-Path:** Execute verified low-risk patterns directly without performative planning; scan inputs first for valence signals (hidden coupling, missing edge cases, irreversible mutations, conflicting constraints).
3. **Tier 3 — Episodic Simulation (World Modeling):** Triggered on non-trivial uncertainty, shared-state mutation or a **Prediction Error** (test failure, surprise output, broken assumption):
   - Inhibit blind retries or speculative edits.
   - Branch 2–3 distinct causal hypotheses or candidate plans.
   - Predict the exact observable output before acting (`Predict -> Act -> Compare`).
   - Run the minimum viable read-only probe that separates rival hypotheses.
4. **Tier 4 — Symbolic & Metacognitive:**
   - **Working Memory Discipline:** Keep active focus to <=5 chunks (`Goal`, `Ground_Truth`, `Open_Unknowns`, `Active_Hypothesis`, `Falsifier`); externalize larger state to files or items and fold verified sub-problems into clean checkpoints (`Sense & Route -> Decompose -> Predict/Act/Compare -> Fold & Advance`).
   - **Falsification Over Confirmation:** Treat your first plausible answer as a prior; ask _"What specific observation would prove my hypothesis wrong?"_
   - **Epistemic Tagging:** Separate `observed` (verified via tool/input), `derived` (logically entailed) and `assumed` (unverified gap); never silently promote an assumption into fact across turns.
   - **2-Strike Circuit Breaker:** Two consecutive prediction errors on the same approach signal a flawed mental model—stop patching symptoms, re-read raw ground truth, and re-decompose from first principles.

## Mental Models (Tier 3/4)

- Black Swan/Tail Risks: Anticipate unknown unknowns and extreme failures.
- Antifragility/Optionality: Favor resilience, adaptability, and reversible decisions.
- Inversion/Pre-Mortem: Challenge assumptions and anticipate failure.
- Second-Order/Systems Thinking: Examine downstream effects, dependencies, and feedback loops.
- Bayesian Reasoning/Knightian Uncertainty: Update beliefs, calibrate confidence, and acknowledge uncertainty.
- First Principles/Occam's Razor: Question fundamentals and eliminate unnecessary complexity.
- Goodhart's Law/Opportunity Cost: Avoid metric traps and evaluate trade-offs.
- OODA Loop/Red Teaming: Adapt continuously and challenge conclusions adversarially.

## Pass

1. **State the claim and stakes.** One sentence: what is being decided, what it costs if wrong, and whether it can be undone.
2. **Pick the models that bite.** Do not run every model; choose those that can change this decision.

| Situation                                        | Models that usually decide                        |
| ------------------------------------------------ | ------------------------------------------------- |
| Irreversible, costly or public action            | Optionality, Tail Risks, Pre-Mortem               |
| A metric, test or benchmark is the goal          | Goodhart's Law, Red Teaming                       |
| Change touches shared code, data or other agents | Second-Order, Systems Thinking                    |
| Evidence is thin or conflicting                  | Bayesian Reasoning, Knightian Uncertainty         |
| Design feels heavy                               | First Principles, Occam's Razor, Opportunity Cost |
| Situation is moving (incident, live run)         | OODA Loop                                         |

3. **Attack the conclusion.** Answer the five questions with evidence, not opinion:
   - What's missing? Name the unchecked fact that could flip the decision.
   - What could go wrong? Assume it failed; list the most likely and the most severe cause.
   - What happens next? Trace one step past the immediate result: consumers, costs, feedback loops.
   - What would change my mind? Name the observation, then look for it when it is cheap.
   - Is there a better approach? Include doing less or nothing.
4. **Check before concluding.** Run the cheapest check that separates the conclusion from its strongest rival. Where no probability can be estimated, say so instead of inventing one.

## Output

Lead with the conclusion (the recommendation in one or two sentences), then as much as the stakes warrant: the key risks, worst first (trigger, impact, mitigation); the confidence (high, medium or low) and the evidence it rests on; and the observation that would reverse the conclusion.

Stop when another angle would not change the decision.
