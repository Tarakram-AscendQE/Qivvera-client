# Spec: discovery (digging deeper when rules are missing) — V2, deferred

Status: **outline only, deferred** until `disposition` works. Missing from the module map until now; it is in the agreed
flow (the INDETERMINATE path, and evidence on NOT READY).
Module map: [capability-map.md](capability-map.md).

## Objective

- **INDETERMINATE:** for an obligation with no policy, search the related requirements, stories, bugs and incidents, list
  what is missing, collect evidence and suggest solutions for the policy owner. Today the flow stops with a suggested
  policy (D22); this adds the evidence behind it.
- **NOT READY:** add the related requirements to the failed obligation's evidence. Evidence only, no suggestions.

## What exists to build on

The Jira and Xray indexes, the policy graph, and the Business and Policy Analysts.

## Rules

- Suggestions have no authority: they never change a link, a result or the policies repository (D20, D22).
- Each statement carries an exact quote that code checks.
- AI consent is asked for each run.

## To decide when it is picked up

Widen an existing agent or add one (prefer widening); what starts it; what the package for the policy owner looks like.
