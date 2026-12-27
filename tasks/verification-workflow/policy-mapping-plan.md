# Implementation Plan: policy-mapping (part 2, module 1)

Source spec: [spec/verification-workflow/SPEC-policy-mapping.md](../../spec/verification-workflow/SPEC-policy-mapping.md)
(approved by the user 2026-12-24). Map: [capability-map.md](../../spec/verification-workflow/capability-map.md).
Task details: [policy-mapping-todo.md](policy-mapping-todo.md).
Status: **approved by the user; tasks 1–11 done (2026-12-25). Checkpoint D is outstanding.** Branch: `feat/verification-workflow` (local commits only).

## Overview

After a set is frozen, the Author starts verification. In rounds, the Policy Analyst proposes a real policy for each
accepted obligation, code checks each proposal, and the Author confirms, removes or adds links. Then:
- if every accepted obligation has a link, the round passes;
- otherwise it stops, shows "Indeterminate: no policy" with a suggested policy, and tells the Author and the Policy
  Authorities.

"Check again" repeats this at the policies repository's current head.

## Architecture decisions (from the spec)

- **Rounds after the freeze.** Part 1 is unchanged: review, freeze and versions are not touched.
- **Policies are read at one pinned commit through the GitHub API** (`read_policies`), not from Neo4j. The Neo4j graph
  keeps one commit only and is replaced when the repository moves on.
- **The round stores its own pinned policy list** (`policy_mapping_policies`). Every link, by the AI or by the Author,
  must be one of those rows.
- **Python has no database login** (P-32). The agents service posts proposals to new internal Node routes, and Node
  checks them again.
- **The Policy Analyst is widened**, with a new no-tools job. No new agent.
- **Evaluation add-on schema 11.** A new file; published SQL never changes. An older build refuses a newer add-on
  schema (`EVALUATION_SCHEMA_NEWER_THAN_APPLICATION`), so schema 11 and this build are deployed together.

## Slices, in order

Each task: failing test first → implement → focused tests, then `npm run check` → commit locally.

### Phase 1: Foundation (riskiest logic first)
- [x] Task 1: Schema 11: tables, forward-only round status, insert-only rows, notice kinds, grants
- [x] Task 2: The pure checks in Python: pinned list labels, checking the AI's answer, suggested-policy YAML

### Checkpoint A
- [ ] PostgreSQL and agents tests pass; `npm run check` passes

### Phase 2: Start verification, through to proposals (scripted agents service)
- [x] Task 3: Start verification and read it (Author, bound to the set's digest, at most once per request key)
- [x] Task 4: Internal routes: save checked proposals (→ AWAITING_AUTHOR, notice) and fail a round (→ FAILED)
- [x] Task 5: The agents-service job: read the policies at the pinned commit, ask the Policy Analyst, check, save

### Checkpoint B
- [ ] Start → proposals saved works end to end with a scripted model, and every new route has a cross-tenant
      negative test
- [ ] Review with the user

### Phase 3: The Author decides
- [x] Task 6: Submit a round: confirm, remove, add by hand; LINKED/NO_POLICY; PASSED/STOPPED; notice
- [x] Task 7: Check again: a new round at the policies head; "unchanged since round N"

### Checkpoint C
- [x] The whole flow works through the API (start → submit → STOPPED → Check again → PASSED)

### Phase 4: Screens and proof
- [x] Task 8: Verification section, part 1: not started, running, failed, Start verification
- [x] Task 9: Verification section, part 2: confirm, remove, add, submit, stopped, passed, Check again, rounds
- [x] Task 10: Native browser suite for the whole flow
- [x] Task 11: Documentation and the graphify refresh

### Checkpoint D: complete
- [ ] All the spec's success criteria met; `npm run check`, `test:agents` and the new browser suite pass
      (2026-12-27: criteria 1–7 are backed by passing tests. `test:agents` 352 passed; browser suite 8 of 8; frontend 627 of 627; backend 1234 of 1240. The 6 backup and restore tests fail here because `pg_dump` is not installed, so this stays open until they run.)
- [x] A run by hand on VP-184 with a real model (needs a frozen set in the local database; ask the user first)
- [x] Review with the user (2026-12-27: asked for a clearer screen, which was redesigned and accepted)

## Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| The AI's proposals are poor or miss policies | Med | Code checks every proposal; the Author can add links by hand (26a); a run by hand on VP-184 at checkpoint D |
| A big policies repository makes the prompt too large | Med | Batches of at most 30 obligations. A pinned list over 500 policy obligations fails with `POLICIES_TOO_LARGE`, never a cut-down list |
| No frozen set exists in the local database | Med | Tests build their own sets. The run by hand at checkpoint D needs VP-184's obligations decided and frozen locally: ask the user before changing local data |
| Several existing native browser suites already fail on old steps since the redesign | Low | The new suite must pass on its own; the report lists which old suites still fail and says it is not caused by this module |
| The browser suites need Node 22 (the default is 24) and `.venv-browser` | Low | Run with `PATH=<node22>:<.venv-browser>/bin:$PATH` |
| Schema 11 on a database with an older build running | High | Deploy the build together with schema 11; noted in the docs (task 11) |

## Not in this plan

Test coverage, the plan, trial runs and everything after: their own specs, in the map's build order.
