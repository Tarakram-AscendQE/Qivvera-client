# Spec: Obligation Quality Card — V1

Status: **approved by the owner on 2026-12-15 with the recommended answer to every open question (Q-tables below mark them as decided). Plan not yet written; no code.**
Module id: `obligation-quality` (see [capability-map.md](capability-map.md), addendum V2.1).
Depends on: `authority-review`, `frozen-set` (built) and [SPEC-speculated-obligations.md](SPEC-speculated-obligations.md).
Origin: the manager's "Obligation Quality card" idea (nine measures) and the owner's request to fit it into the
agent workflow, structured responses, data model and UI, not just draw it.

## 1. Objective

Give the **Author** and the **Policy Authority** one place that answers, for an evaluation: *how much of this
obligation set rests on evidence, what was and was not covered, and what is still open*, so they decide with the
facts in front of them. It must never make a guess look like proof.

Principles (each one is a rule, not a hope):

1. **Code measures, the model does not grade itself.** Evidence strength is computed by the backend from verified
   citations. Model-reported `confidence` and `suggestedSeverity` stay "suggestions only" (existing rule), shown
   only inside an obligation's detail, labelled "model's own estimate", and never aggregated.
2. **Speculation is never evidence.** A speculated obligation has strength `NONE`, is counted on its own line and
   never enters an evidence numerator.
3. **Honest denominators.** Every coverage figure says what it is measured against: "of what the agents found". It
   does not claim nothing was missed (`AGENTS.md`: no universal completeness).
4. **Counts, not scores.** Figures are shown as "7 of 9", with the list behind them. No overall grade, no pass/fail
   colour, no gate. The card informs; people decide.
5. **Frozen means recorded.** At freeze the card is saved inside the set (inside its digest), so the set always
   shows what the Authority could see when they froze it.

### Assumptions (correct me now)

1. The card is per evaluation (that is the unit that is reviewed and frozen), shown on the review page and the
   frozen set page, plus a small strength badge per obligation.
2. Viewers may see it (it is derived from data they can already read).
3. V1 uses data the system already stores, what the speculation module adds (the Speculator's ideas, the Critic's
   verdicts and the Author's decisions), and (only if Q1 = B) one small, code-verified addition to the Writer's answer. Measures that need links to policies or verification are deferred (section 9).
4. The manager's rule "coverage must be 100% for Critical changes" needs a change criticality that does not exist
   yet; V1 shows the numbers and lists the gaps but enforces nothing.

## 2. How quality is determined

### Origin and evidence strength (rule `strength/v1`)

Origin (existing and new): `AGENT` (`GENERATED`), `SPECULATED`, `MANUAL`. Origin is shown beside strength, never
folded into it: a hand-written obligation and a speculation are both `NONE` but are not the same thing.

For each obligation of the evaluation, using only its cited facts (`obligation_facts`) and their verified
citations (`fact_citations` → `evidence_items`):

```
no cited facts                                                      → NONE
else, a cited fact of kind REQUIREMENT or CONSTRAINT has a citation from
  an independent source   (JIRA_ISSUE, JIRA_SEARCH, XRAY_TEST, RAG_RESULT,
                           or GRAPH_RESULT found by agent.policy_analyst)   → STRONG
else (verified citations exist but only from the pull request's own code,
  or only behaviour/risk/gap/conflict facts)                        → WEAK
```

Why this shape: the pipeline already refuses a requirement that rests only on the PR's own code
(`CODE_IS_CONTEXT`, `CODE_EVIDENCE` = `PR_DIFF`, `CODE_FILE`, `CODE_SEARCH` in `runner.py`), so a requirement backed
by Jira, Xray, indexed API text or a policy is the case where someone other than the code's author said it must
hold. That is the manager's "independence" idea, made computable. **Weak** means "the code shows it, nobody else
said it".

Known gap (Q2): `GRAPH_RESULT` covers both the code graph and the policy graph. V1 separates them by the step that
found the fact. If a lens can read both graphs this is imperfect; the plan verifies it, and the cleaner fix is to
record the graph on the evidence row (deferred, needs schema).

The rule has a version string. A frozen card keeps the version it was computed with; a later rule change never
rewrites an old card.

### How the agents "communicate" quality

| Signal | Produced by | How it travels | Trust |
|---|---|---|---|
| Citations (evidence label + exact quote) | model proposes, **code verifies** | facts → candidates → `obligation_facts` | verified; the basis of strength |
| Evidence strength | **backend code only** | computed when the card is built | derived, versioned |
| `confidence` (fact, candidate) | model | stored as today | suggestion only; detail pane only |
| `suggestedSeverity` | model | stored as today | suggestion; the Authority sets criticality |
| Flags (`DUPLICATE`, `VAGUE`, `NOT_ATOMIC`, `CONFLICT`, `QUESTION`, `UNCOVERED_FACT`, `DROPPED_CITATION`) | code and the Critic | `validation_flags` | recorded as raised; counted in the card |
| Speculation: the Speculator's reasoning, the Critic's verdict (KEEP or DROP) with its reason, concern and "what it checked", "what would confirm it" | two models | `speculated_obligations` | unverified opinion; always labelled "Not evidence". A KEEP verdict is the Critic's judgement, never a quality level |
| Who dropped an idea (`CODE` or `CRITIC`) and why | code and the Critic | `speculated_obligations` | recorded as raised; counted in QM5 |

**What changes in the agents' structured answers (decision Q1).** Two kinds of change are possible. The rule that
decides is: the model may *name* things, code *verifies* the names against stored records, and the model never states
a quality level about itself, because it could inflate it (the design already treats model confidence and severity as advice).

| | Change | Verified by | Gives |
|---|---|---|---|
| Always | two new answers from the companion spec: the Speculator's `{"ideas": [...]}` (reasoning, what would confirm it, basis facts) and the Critic's `{"verdicts": [...]}` (KEEP or DROP, reason, concern, what it checked) | schema, caps, exactly one verdict per idea, duplicate check; labelled "not evidence" | the speculation funnel (QM5) |
| Q1 = B (recommended) | the Writer's `CandidateOut` gains optional `changes: ["X1", "X3"]`: which of the Change Analyst's **changed items** (routes, functions, tables) this obligation addresses. The Writer is given those items with labels `X1…` | code: each label must exist in the stored Change Analyst output (`evaluation_steps.output`, already saved with `changedRoutes`, `changedFunctions`, `changedTables`); unknown labels are dropped and noted | change coverage (QM7), measured against what the Change Analyst found, with no self-grading |
| Q1 = A | no change to the Writer or the Critic | | QM7 deferred |

The honest limit of B: code can check that "X3" is a real changed item, not that the obligation truly addresses it.
The card therefore says "named by an obligation", never "tested" or "verified". Nothing else about the Writer's answer, prompt rules or the
Critic changes, and the field is optional (empty means no claim), so evidence-backed obligations are accepted exactly as today.

## 3. The measures (V1)

Computed in one read transaction (a consistent snapshot, like the existing review view). `n of m` always carries
the list behind it.

| Id | Name | Question | Definition | Source |
|---|---|---|---|---|
| QM1 | Evidence mix | How much rests on evidence? | count of obligations by strength (`STRONG`, `WEAK`, `NONE`), split by origin (`AGENT`, `SPECULATED`, `MANUAL`) | `obligation_details`, `obligation_facts`, `facts`, `fact_citations`, `evidence_items` |
| QM2 | Requirement coverage | Is every requirement the agents found covered? | facts of kind `REQUIREMENT` or `CONSTRAINT` cited by at least one obligation of this evaluation ÷ all such facts; uncovered ones listed by statement and finder | `facts`, `obligation_facts`, `validation_flags` (`UNCOVERED_FACT`) |
| QM3 | Validation | What did the checks catch? | candidates proposed → dropped (duplicate, vague, other, with reasons) → published; flags by kind and raiser; claims discarded for a missing quote (`DROPPED_CITATION`) | `obligation_candidates`, `validation_flags` |
| QM4 | Review progress | Where is the decision? | obligations by review state; of the decided agent-origin ones, accepted vs rejected ("12 accepted of 14 decided") | `obligation_workflow`, `obligation_history` |
| QM5 | Speculation funnel | What happened to the guesses? | raised by the Speculator → dropped by code (duplicates) → dropped by the Critic (each with its reason) → kept for the Author → submitted (then accepted / rejected / still open) or dismissed, and **still untriaged**; whether both steps ran | `speculated_obligations`, `evaluation_steps` |
| QM6 | Open items | What is unresolved right now? | derived list: kept-but-untriaged speculations, uncovered requirement facts, uncovered changed items (if QM7), open `CONFLICT` / `QUESTION` flags, obligations awaiting a decision | the measures above |
| QM7 | Change coverage *(only if Q1 = B)* | Does every changed item the analyst found appear in an obligation? | changed routes, functions and tables listed by the Change Analyst that at least one obligation names (verified label) ÷ all listed; the unnamed ones listed | `evaluation_steps.output` of `agent.change_analyst`, `obligation_details.covers` |

Rules for the figures:
- QM2 counts a requirement as covered even if its obligation was later **rejected**: a rejection is a decision about
  the requirement, not a gap. QM6 does not list it.
- QM4's "accepted of decided" measures agreement, not truth. The card says so in its help text (rubber-stamping risk).
- Zero denominator shows "—" with the reason ("no requirements were found"), never `0%` or `NaN`.
- "Speculation did not run" (a step failed, off, or an older evaluation) is distinct from "none proposed" and from
  "the Critic dropped them all". The card shows these as different messages.
- QM5 counts each stage from stored rows, so the funnel adds up: `raised = droppedByCode + droppedByCritic + kept`,
  and `kept = submitted + dismissed + untriaged`. A test asserts the sums.
- A Critic's KEEP is shown as "kept by the Critic", never as a measure of how likely the idea is to be right. The card
  has no Critic score, because the Critic is a model and the card never grades a model with another model.

Left out of V1 with reasons in section 9: impact coverage, policy coverage, verifier readiness, agent benchmarks (and
change coverage unless Q1 = B).

## 4. Backend

- **One pure module** `backend/server/evaluation/quality.mjs`: `computeQuality({ obligations, facts, citations,
  candidates, flags, speculations, steps })` → the card object. No database access inside; unit-testable with
  tables of cases. A thin loader in `review.mjs` gathers the rows inside the existing read transaction.
- **Review payload** (`GET /api/evaluations/:id/review`, existing route): gains `quality` (card) and each obligation
  gains `strength` and `origin`. Additive.
- **Freeze** (`freeze.mjs`): computes the card inside the freezing transaction (after the obligations are locked)
  and stores it in the set body as `quality` with `rule: "strength/v1"` and `computedAt`; each body obligation gains
  `strength`. The digest covers it, so it cannot change later. A frozen read shows the snapshot, not a recomputation.
  Sets frozen before this module have no `quality`; readers treat that as "recorded before the card existed".
- **Migration:** strength is derived, not stored, so with Q1 = A this module needs none (the speculation figures read
  the speculation module's table). With Q1 = B, evaluation add-on schema, the next free number after the speculation module's (still
  additive) also adds `covers TEXT[] NOT NULL DEFAULT '{}'` to `obligation_candidates` and `obligation_details`, and
  re-creates the candidate immutability trigger function to include it. (This is separate from the notification kinds, which
  belong to `review-notifications`.) `publish.mjs` copies it from candidate to
  obligation. The agents side adds the labelled items to the Writer's input, the optional `changes` field to
  `CandidateOut`, one sentence to the Writer prompt, and a code check in `s_writer` (as it already checks fact labels).
- **No new routes.** Existing review, freeze and frozen-set reads carry the data, so the existing role and tenant
  checks apply. The cross-tenant negative tests of those routes are extended to assert the card is absent for another tenant.

Card shape (illustrative):

```json
{ "rule": "strength/v1", "computedAt": "2026-12-15T10:00:00Z",
  "evidence": { "STRONG": {"AGENT": 6, "SPECULATED": 0, "MANUAL": 0}, "WEAK": {"AGENT": 5, "SPECULATED": 0, "MANUAL": 0},
                "NONE": {"AGENT": 0, "SPECULATED": 2, "MANUAL": 1} },
  "changeItems": { "named": 7, "total": 8, "unnamed": [ {"kind": "route", "name": "POST /payments/schedule"} ] },
  "requirements": { "covered": 8, "total": 9, "uncovered": [ {"factId": "…", "statement": "…", "foundBy": "agent.business_analyst"} ] },
  "validation": { "proposed": 14, "dropped": {"duplicate": 1, "vague": 1, "other": 0}, "published": 12, "discardedClaims": 3,
                  "flags": {"CONFLICT": 1, "QUESTION": 2, "NOT_ATOMIC": 0, "VAGUE": 0, "DUPLICATE": 1} },
  "review": { "DRAFT": 0, "IN_REVIEW": 3, "CLARIFICATION_REQUIRED": 0, "ACCEPTED": 9, "REJECTED": 3, "agentDecided": 11, "agentAccepted": 8 },
  "speculation": { "state": "DONE", "raised": 6, "droppedByCode": 1, "droppedByCritic": 1, "kept": 4,
                   "submitted": 2, "dismissed": 1, "untriaged": 1,
                   "submittedOutcome": {"accepted": 1, "rejected": 0, "open": 1} },
  "open": [ {"kind": "UNTRIAGED_SPECULATION", "count": 1}, {"kind": "UNCOVERED_REQUIREMENT", "count": 1}, … ] }
```

## 5. UI behaviour

> **Wording change, 2026-12-15 (owner: "I do not understand these measures, how will a user?").** Same measures, same numbers, same rule `strength/v1`;
> only the words changed. The collapsed card now reads as sentences ("6 of 8 obligations from the agents have strong evidence, 2 weak.") plus one
> line for what needs a person ("Needs a person: 1 requirement without an obligation · 1 kept idea waiting for an Author."). The toggle reads
> "What do these numbers mean?". Each measure is a plain question with its answer first and what it means after (for example "Does every
> requirement have an obligation?"), flag codes are sentences ("joins more than one rule in one obligation"), the finder is named as the
> progress screen names it ("Company policies"), and the model's estimate reads "The AI's own estimate of how sure it is: 0.80 out of 1". The example
> strings below are the first version of the wording.

**Review page** (`#/evaluations/:id/review`): a card titled **Obligation quality** between the summary and the freeze
panel, collapsed to one line for everyone ("9 evidence-backed · 2 speculated · 1 added by hand · 1 requirement not
covered · 1 kept speculation not triaged"), expandable to the measures as a definition list (`<dl>`), each with its list.

- Standing note, never hidden: "Measured against what the agents found. It does not show that nothing was missed."
- The Authority sees the open items next to **Freeze**: "Before you freeze: 3 obligations undecided · 1 requirement
  not covered (listed) · 1 speculation the Critic kept but the Author has not triaged (it will not be in the set)". Informational
  only; freeze rules are unchanged.
- Per obligation (rail and detail): a strength badge with text, never colour alone: **Evidence: strong / weak /
  none**. A speculated item reads **Speculated · no evidence**, and its detail shows the Critic's reason, concern and what it checked as "AI opinion, not evidence". The detail pane explains the badge in one sentence
  ("Strong: a requirement cited from Jira, Xray, API text or a policy").
- Model `confidence` appears only in the detail pane as "Model's own estimate: 0.80 (not evidence)".
- Look: neutral tones and icons; no red/green verdict; speculation keeps the dashed treatment from its spec.

**Frozen set page and export:** the card from the snapshot, headed "As it stood when frozen", plus the strength per
obligation. Missing snapshot: "This set was frozen before the quality card existed."

**Accessibility:** card is a region with a heading; figures are text ("7 of 9"); the expand control is a button
with `aria-expanded`; lists are lists; no information by colour alone; reduced motion respected.

**Who sees what:** all roles with read access see the card; no new actions.

## 6. Edge cases

| Case | Behaviour |
|---|---|
| No obligations yet / all rejected | card shows zeros with "—" for ratios; open items say "nothing to decide" |
| Obligation cites facts but none has a verified citation | cannot happen for agent obligations (facts without citations are never saved); a hand-made fact link would be `WEAK` at best |
| Manual obligation | strength `NONE`, origin `MANUAL`, counted on its own line |
| Fact cited by only a rejected obligation | counts as covered (QM2) |
| Evaluation before the speculation module | `speculation.state = NOT_IN_THIS_EVALUATION`; no speculation figures |
| Speculator or Critic failed, or the feature is off | `state = FAILED` / `OFF`; never shown as "0 raised". Nothing was shown to the Author, and the card says so |
| Critic dropped every idea | `state = DONE`, `kept = 0`; the funnel shows what was raised and why each was dropped |
| Critic kept an idea that the Author never triaged | counted as untriaged in QM5 and listed in QM6; it is not in the set at freeze |
| Rule changes later (`strength/v2`) | old frozen cards keep `v1`; live cards use the current rule and say which |
| An obligation's version changes (every review action bumps it) | strength depends only on its facts, which never change after publish; the card reads versions in the same snapshot as the review |
| Two readers during a review | each read is one consistent transaction; no half-updated figures |
| Large evaluation (60 candidates, many citations) | six aggregate queries over one evaluation; no per-row queries |
| Text from models in lists (uncovered statements, reasons) | rendered as text; length-capped for display; never as markup |

## 7. Commands, structure, style

Commands as in the companion spec. Additions: `node --test backend/test/quality.test.mjs` (pure, no database) and
`npm --prefix frontend test -- quality`.

```
backend/server/evaluation/  quality.mjs (new, pure)  review.mjs (loader, payload)  freeze.mjs (snapshot)
backend/test/               quality.test.mjs (table-driven)  review/freeze http tests extended
frontend/src/registration/  QualityCard.tsx (new)  StrengthBadge.tsx (new)  ReviewPage.tsx  ReviewSummary.tsx  ObligationDetail.tsx  FrozenSetPage.tsx  review-model.ts
frontend/static/theme.css   docs: docs/obligation-workflow.md, DESIGN.md, DATA-MODEL.md (frozen body), PLAN.md
```

Style example (the rule as code reads best as a small table-driven function):

```js
export const INDEPENDENT = new Set(['JIRA_ISSUE', 'JIRA_SEARCH', 'XRAY_TEST', 'RAG_RESULT']);

export function strengthOf(facts) {            // facts: this obligation's cited facts with their verified citations
    if (!facts.length) return 'NONE';
    const independent = fact => fact.citations.some(c => INDEPENDENT.has(c.evidenceKind)
        || (c.evidenceKind === 'GRAPH_RESULT' && fact.step === 'agent.policy_analyst'));
    return facts.some(f => ['REQUIREMENT', 'CONSTRAINT'].includes(f.kind) && independent(f)) ? 'STRONG' : 'WEAK';
}
```

## 8. Testing strategy

- **Unit (`quality.test.mjs`, no database):** a table of obligations and facts → expected strength, including every
  evidence kind, the policy-analyst graph case, mixed facts, manual and speculated items; every measure with zero,
  one and many; "speculation is never in an evidence numerator" as an explicit property; the QM5 funnel sums
  (`raised = droppedByCode + droppedByCritic + kept`, `kept = submitted + dismissed + untriaged`); no `NaN`; deterministic output.
- **Backend integration (real PostgreSQL):** review payload carries `quality` and per-obligation `strength`;
  freeze stores the snapshot, its digest verifies, and a tampered body fails verification; a pre-existing frozen
  set without `quality` still reads; the card is consistent with the listed obligations; cross-tenant negative test.
- **Agents:** none needed for the card itself (no schema change); the companion spec's tests cover the new step.
- **Frontend:** collapsed and expanded states, lists, "—" for zero denominators, the four speculation states (done, failed, off, not in this evaluation) and the "Critic dropped all" message,
  badges with text, frozen snapshot view, missing-snapshot message, accessibility roles.
- **Native browser:** covered by the companion spec's path (open the card, freeze, read the snapshot).

## 9. Boundaries and deferred work

- **Always:** compute by code from verified records; say what a figure is measured against; keep model estimates out of aggregates; version the rule.
- **Ask first:** the strength rule; the frozen set body change; any new gate based on the card.
- **Never:** let a model supply strength or coverage; count a speculation as evidence; show one overall score or pass/fail; recompute a frozen card; hide the "what the agents found" note.

| Deferred measure (manager's list) | Why not V1 | What it needs |
|---|---|---|
| Change coverage | **moves into V1 if Q1 = B**; otherwise it needs obligation ↔ changed-item links, and `affected_components` is free text | the verified `changes` labels of Q1 = B |
| Impact coverage | "reviewed" is not defined; impacted-node list not stored per evaluation | store the Change Analyst's impact set, define "reviewed" |
| Policy coverage | needs obligation ↔ policy links (his bucket A) | policy match field, selector evaluation |
| Verifier readiness | verification for this flow is not built | the verification module |
| Independence as a separate figure | folded into QM1 (`STRONG` = independent source) | none |
| Agent benchmarks (recall, precision, stability, escapes, seeded faults) | need golden data, repeat runs on one commit | a benchmark harness; repeat runs depend on re-evaluation (next sprint) |
| "Must be 100% for Critical changes" | no change criticality exists | a change-level criticality decision |
| Authority-acceptance as an agent KPI over time | one evaluation is too small; needs history across evaluations | a reporting view |

## 10. Success criteria

1. For any evaluation the card's counts equal what a person gets by counting the listed obligations, facts and flags (tested by cross-check).
2. A speculated or hand-made obligation can never be `STRONG` or `WEAK`; no speculation appears in an evidence numerator.
3. The strength of every obligation is reproducible from stored records alone: same data, same rule version, same answer.
4. A frozen set stores its card inside the digest; a recomputation is never shown for a frozen set; old sets still read.
5. The card never shows a score, a verdict colour or a statement of completeness; its note about "what the agents found" is always present.
6. Existing review and freeze behaviour is unchanged: same states, same errors, same gating; the card adds no blocking rule.
7. All new UI text for lists of model-written strings is rendered as text; the strict CSP is unchanged.
8. The speculation funnel adds up from stored rows (`raised = droppedByCode + droppedByCritic + kept`; `kept = submitted + dismissed + untriaged`), and the card never shows a Critic score or any model-graded figure.
9. If Q1 = B: an obligation's `covers` can only contain names that exist in that evaluation's stored Change Analyst output (a test feeds an invented name and sees it dropped), and the card words it as "named", never "verified" or "tested".

## 11. Open questions (all answered 2026-12-15: the recommendation was accepted for every row)

| Id | Question | Recommendation |
|---|---|---|
| Q1 | **Does the Writer's answer change?** A: no, the card uses only what is stored (no change coverage). B: the Writer optionally names which changed items each obligation addresses, and code verifies the names (adds QM7 change coverage; one optional field, two additive columns, one prompt sentence; the model's mapping is checked for existence only). | B |
| Q2 | Is the `strength/v1` rule right (independent source = Jira, Xray, indexed API text, policy; `STRONG` needs a requirement or constraint fact)? Should `GRAPH_RESULT` be split by recording which graph on the evidence row? | Use v1; verify the policy lens during planning; record the graph later | **Checked 2026-12-15 (plan Q1):** the Policy Analyst's `query_graph` tool reads the code graph and the policy graph with one tool, so a `GRAPH_RESULT` it found is a proxy for "a policy said so", not proof; v1 keeps it as the owner approved, and recording the graph on the evidence row stays deferred. The rule's comments in `quality.mjs` say the same.
| Q3 | Freeze snapshot: store the card and per-obligation strength in the set body, with the `kind` bump decided in the speculation spec (its Q7)? | Yes |
| Q4 | May Viewers see the card? | Yes |
| Q5 | Advisory only, or should uncovered requirements or untriaged speculations ever block a freeze? | Advisory only |
| Q6 | Is the V1 measure list (QM1–QM6, plus QM7 if Q1 = B) the right first slice, with the manager's others deferred as in section 9? | Yes; confirm with the manager |
| Q7 | Show "accepted of decided" at all, given the rubber-stamping risk? | Yes, with the help text; no percentage |
| Q8 | Record the rule and the card as a new decision in `docs/blueprint/PLAN.md`? | Yes, after approval |
