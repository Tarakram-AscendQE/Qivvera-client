# Spec: agent-questions (how the Writer and Fixer ask the Author) — V1

Status: **draft, not approved** (2026-12-27). D27 decided the behaviour; this is the shared mechanism.
Module map: [capability-map.md](capability-map.md).

## Objective

The Test Writer or Test Fixer pauses, asks a question, waits for the Author, and carries on from where it stopped, as
myGenie does. Part 1 can resume a failed run by skipping finished steps, but it cannot pause in the middle of one.

## How it works

1. The agent calls its "ask" tool with a short question and, where possible, choices.
2. The run's state (the agent's messages, its files so far, the question) is saved **through the Node backend** (P-32).
   The run becomes WAITING_FOR_AUTHOR and the job ends.
3. The Author gets a notice, reads the question on the plan's page and answers.
4. Node starts the job again with the saved state and the answer, sending the AI key and tokens fresh.

Example: "The setup needs an approver account. Which user can approve a bank change? a) m.fernandes b) another."

## Rules

- The saved state carries its tenant and holds **no AI key, GitHub token or password**.
- Waiting does not time out (D27). A person can cancel.
- Only the Author on that application answers. One answer per question; a repeat changes nothing.
- If the plan goes stale while waiting, the run ends as STALE and the answer is refused with the reason.
- Question text is model text: shown as text, never as an instruction, a role or a decision.
- A run may ask at most a set number of questions (default 5), then it stops for a person.

## Data and interfaces

- New tables: `agent_checkpoints` (run, state, digest) and `agent_questions` (run, question, choices, answer, by, when).
- Internal: save and load routes for the agents service. Public: `GET` the question, `POST` the answer.

## Success criteria

1. A paused run resumes after a service restart and does not repeat finished work.
2. No credential appears in a saved state (tested).
3. Another tenant, or a user without the Author role, cannot read or answer.
