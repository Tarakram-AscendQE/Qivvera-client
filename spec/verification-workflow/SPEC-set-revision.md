# Spec: set-revision (a new version of a frozen set, and new commits) — V1

Status: **draft, not approved** (2026-12-27). Missing from the module map until now.
Module map: [capability-map.md](capability-map.md).

## Objective

Give the flow a way out of a dead end, and a way back in after a fix.

## The two gaps (checked in code)

1. **Setting an obligation aside is impossible today.** D20 allows two ways to clear INDETERMINATE: the policy owner adds
   a policy, or "people set the obligation aside in a new version of the set and freeze again". The second is refused:
   after a freeze, the same commit answers `VERSION_LOCKED` (`backend/server/evaluation/runs.mjs`). On VP-184,
   13 of 24 obligations had no policy evidence, so today the change can only wait for new policies.
2. **After NOT READY and a fix, everything starts from nothing.** A new commit means a new evaluation: the agents write
   new obligations and every one is reviewed, frozen, mapped and covered again. Policy links carry over only between
   rounds of one set.

## To confirm before it is built

Changing obligations after a freeze was left open on 2026-12-22 (to ask the architect). D20 was decided by the user the
next day. **The user confirmed this route on 2026-12-27.**

## How it works

**New set version (same commit).**
- The Author starts it from a frozen set. The obligations are copied as they are; nothing is regenerated.
- The Author proposes which obligations to set aside, each with a reason. A Policy Authority decides each one; never
  their own proposal.
- **Only an obligation with no policy can be set aside** (D20), and never one that a run found VIOLATED at this commit.
  Otherwise setting aside would turn a broken rule into READY.
- A new freeze makes set version 2. Version 1 stays readable and unchanged.
- Policy check, coverage and plan run again for the new version. Confirmed policy links are offered as "unchanged".

**New commit.**
- The old set, plan and result are marked stale and kept.
- See the open question below for the obligations.
- Tests already on a Qivvera branch are offered again in the new plan; they run again and are approved again.

**A new or changed policy that applies (D32, decided by the user 2026-12-28).**
- "Check again" reads the policies at a newer commit. Code compares that commit with the last one read and lists every
  policy obligation that was added or changed. No model is used for the list.
- The Policy Analyst links them to the frozen obligations where they match. Each one without a match is shown to the Author
  with the agent's opinion. The Author must answer "doesn't apply to this change", with a reason, or "it applies". The round cannot be
  submitted while one is open.
- If one applies, the frozen set is incomplete for this change. A full evaluation runs at the same commit with the newer policies and
  gives a new version of the obligations, which is reviewed and frozen like any other. Verification starts again on it.
- If none applies, only the policy check was needed, as today.

## Rules

- No decision, approval, evidence or disposition transfers (AGENTS.md). Anything offered again is a draft or a hint that a
  person confirms.
- A set-aside obligation is listed in every later result of that set with who set it aside and why. It is never hidden.
- A violation is resolved only by a new commit and fresh evidence for the related obligation.

## Data and interfaces

- `frozen_obligation_sets` already has a version number; it gains the previous set it came from.
- New: `set_aside_decisions` (set, obligation, reason, proposed by, decided by).
- `POST /api/frozen-sets/:setId/new-version`, the set-aside and decide routes, and freeze as today.

## Success criteria

1. On VP-184, obligations with no policy can be set aside by two different people, and version 2 passes the policy check.
2. Version 1 and its digest are unchanged.
3. A Policy Authority cannot approve their own set-aside proposal.
4. Setting aside an obligation that has a policy, or one that failed a run on this commit, is refused.
5. A policy added to the policies repository between two rounds can never go unnoticed: it is linked, answered by the Author, or
   leads to a new version.

## Out of scope

Comparing obligation versions and replacing one during review (obligation versions, stage 2).

## Open question

**Q2. The developer pushes a fix after NOT READY. What happens to the obligations?**
a) The old accepted obligations are offered as drafts for the new commit, with what the agents now find next to them;
a person reviews them again (recommended: less work, nothing carried over silently). b) Start from nothing, as today.
