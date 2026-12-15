# Spec: Two-way Review Notifications — V1

Status: **proposed, 2026-12-15. Awaiting review. No code until it is approved.**
Module id: `review-notifications` (see [capability-map.md](capability-map.md), addendum V2.1).
Depends on: `authority-review` (built). Used by [SPEC-speculated-obligations.md](SPEC-speculated-obligations.md) (one new kind).
Origin: the owner asked that Authors and Policy Authorities are told in **both directions**: when obligations go for
review, and when the Policy Authority's decision comes back.

## 1. Objective

Make the review loop two-way, so nobody has to open every evaluation to find out whether something is waiting for them.
The Author hears about every decision on what they sent. The Policy Authority hears about everything sent to them. Both
can see at a glance that something is unread.

### What exists today (checked in the code, 2026-12-15)

| Direction | Event | Notified | Kind | Where |
|---|---|---|---|---|
| system → Author | agents published the drafts | the person who asked for the evaluation | `REVIEW_WAITING` | `publish.mjs` |
| **Author → Policy Authority** | an obligation is submitted for review | every Policy Authority on the application, except the actor | `REVIEW_WAITING` | `review.mjs` (SUBMIT) |
| **Author → Policy Authority** | an obligation is re-submitted after a question | same | `CLARIFICATION_ANSWERED` | `review.mjs` (SUBMIT) |
| **Policy Authority → Author** | a question is asked | the obligation's proposer | `CLARIFICATION_ASKED` | `review.mjs` |
| **Policy Authority → Author** | the set is frozen | every Author on the application | `SET_FROZEN` | `freeze.mjs` |
| **Policy Authority → Author** | **an obligation is accepted or rejected** | **nobody** | — | **the gap** |

Two further gaps:
1. **The bell has no unread indicator.** `Frame.tsx` shows a bell link only. A notification that exists is easy to miss.
2. The existing notification is written in a *second* transaction after the decision is saved (`review.mjs`, after
   `transition`). If that second step failed, the decision would stand with no notification. Acceptable for a
   question; not for "your obligation was rejected".

So this module adds: the missing decision notifications, an unread count on the bell, and an atomic write.

### Assumptions (correct me now)

1. Notifications stay **in the app** (the Notifications page and the bell). Email, chat and live push are deferred.
2. "The Author" who is told about a decision is the obligation's **proposer** (the person responsible for it): the
   requester for agent drafts, the person who added it for manual ones, the Author who submitted it for speculated ones.
3. One notification per decision. A Policy Authority who decides 12 obligations produces 12 notifications for the
   proposer. Simple and traceable; grouping is deferred (Q3).
4. Notifications are information. They create no authority, evidence or disposition, and no action happens by reading
   or ignoring one.
5. The notification text carries the obligation's title and a short excerpt of the Policy Authority's reason. Both are
   already visible to anyone who can read that application.

## 2. The complete two-way picture (after this module)

| Event | Who acts | Who is told | Kind | State |
|---|---|---|---|---|
| Agents publish drafts | system | requester (Author) | `REVIEW_WAITING` | exists |
| Evaluation published with at least one idea the Critic kept | system (the publish step) | requester (Author) | `SPECULATION_READY` | **new** (written by the speculation module, in the publish transaction) |
| Obligation submitted (evidence-backed, manual, or speculated) | Author | all Policy Authorities except the actor | `REVIEW_WAITING` | exists; message wording extended for speculated ones |
| **Several drafts sent at once** ("Send all for review") | Author | all Policy Authorities except the actor, **one notice for the batch** | `REVIEW_WAITING` | **new** (stakeholder request, 2026-12-15; see "Wording for send all") |
| Question asked | Policy Authority | proposer | `CLARIFICATION_ASKED` | exists |
| Question answered (re-submitted) | Author | all Policy Authorities except the actor | `CLARIFICATION_ANSWERED` | exists |
| **Obligation accepted** | Policy Authority | proposer | `OBLIGATION_ACCEPTED` | **new** |
| **Obligation rejected** | Policy Authority | proposer | `OBLIGATION_REJECTED` | **new** |
| Set frozen | Policy Authority | all Authors on the application | `SET_FROZEN` | exists |
| **Obligation withdrawn** from review by its proposer or last editor | Author | all Policy Authorities on the application, except the actor | `OBLIGATION_WITHDRAWN` | **new** (owner decision 2026-12-15, overriding the first recommendation) |

## 3. Behaviour

### New decision notifications

- **When:** a Policy Authority accepts or rejects an obligation of an evaluation in review. Written in the **same
  transaction** as the decision (section 4), so a decision that is saved always has its notification, and a rolled-back
  decision has none.
- **Who:** the obligation's proposer (`obligation_workflow.proposed_by`) if that person is an active account **and still
  holds a role on the application**. The actor is never notified of their own action (the existing `notify` rule).
- **Message** (plain text, at most 500 characters in total, the database already enforces this):
  - `Accepted: "<title>" for pull request #<n>. Criticality: <HIGH>. Reason: <first 200 characters of the reason>` (the criticality the obligation has after the decision, whether the authority chose it or it stayed at the default)
  - `Rejected: "<title>" for pull request #<n>. Reason: <first 200 characters of the reason>`
  - For a speculated obligation: `Your speculated obligation "<title>" was accepted/rejected …`, so the Author is
    reminded that it was their decision to send an idea that had no evidence.
  - Title is cut at 120 characters, the reason excerpt at 200, with an ellipsis. The cuts are by characters, never in
    the middle of a surrogate pair.
- **Link:** `ref` = the evaluation id, as for every other kind. "Open" goes to the review page `#/evaluations/:id/review`
  (deep-linking to the one obligation is deferred).
- **Clarification requests are not decisions.** `REQUEST_CLARIFICATION` keeps its existing kind and message.

### New withdrawal notification

- **When:** an obligation in review is withdrawn (today's `WITHDRAW`: only from `IN_REVIEW` back to `DRAFT`, only by its
  proposer or last editor). Written in the **same transaction** as the withdrawal, like the decision notices.
- **Who:** every Policy Authority on the application who is active, except the actor. Nobody else: the Author who withdrew
  already knows.
- **Message:** `Withdrawn: "<title>" for pull request #<n> was taken back from review by <email> and is no longer waiting for you.`
  For a speculated obligation: `Withdrawn: the speculated obligation "<title>" …`. Title cut at 120 characters.
- **Why it matters:** the Policy Authority was told "waiting for your review" earlier. Notifications are never edited (only
  `read_at` changes), so a second notice is how the earlier one is corrected. If the Author submits it again, the normal
  `REVIEW_WAITING` is sent again.
- **Refused withdrawals** (wrong state, wrong person, evaluation no longer in review) send nothing.

### Wording for submit

The existing `REVIEW_WAITING` to Policy Authorities says `"<title>" is waiting for your review.` For a speculated
obligation it says `"<title>" is waiting for your review. It was speculated by an agent with no evidence, and submitted by <Author>.`
This is what the speculation spec requires ("the speculative nature stays visible throughout approval"). Nothing else
about the submit notification changes.

### Wording for send all

An Author can send every draft of an evaluation for review with one button (`POST /api/evaluations/:id/submit-for-review`). Each draft is
submitted through the ordinary submit, so every rule and every per-obligation history line and event (`OBLIGATION_SUBMIT`) is exactly what a
single submit writes; the batch adds one event, `OBLIGATIONS_SUBMITTED`. The Policy Authorities get **one** `REVIEW_WAITING` notice for the
batch, not one per obligation, written in the same transaction:

`<N> obligations are waiting for your review for pull request #<pull>, sent together by <Author>. <where they came from>.`

For one obligation it reads `1 obligation is waiting for your review for pull request #<pull>, sent by <Author>. It came from the agents.`
The last sentence counts origins only (`came from the agents`, `was written by hand`, `was speculated with no evidence`); it never names a
title or quotes anything. Text is flattened to one line, the person's address is cut at 80 characters, and the whole message stays within 500.
The notice opens the evaluation's review page (`ref` is the evaluation, as for every `REVIEW_WAITING`).

What it sends: every obligation of the evaluation in `DRAFT`, whoever or whatever wrote it (the agents, a person, or a speculated one an
Author took back). What it does not send:
- **An obligation the Policy Authority sent back with a question** (`CLARIFICATION_REQUIRED`). It is not a draft, and a bulk send would
  tell the authority "answered" when nothing was answered. The Author answers it on its own and sends it alone (`CLARIFICATION_ANSWERED`).
- **A kept speculated idea nobody has submitted.** An idea is not an obligation until an Author submits it with a note; ideas never reach the
  Policy Authority automatically (speculation spec, owner decision).

### Unread indicator

- The bell in the header shows the unread count from the existing `GET /api/notifications` (`unread`). The number is
  text inside the bell link, capped at "9+", and the link's accessible name is "Notifications, N unread" (no colour
  alone, no change to the strict CSP).
- Refreshed when the signed-in view loads, after every route change, when the browser tab becomes visible again, and
  after "Mark read". **No timer** in V1 (Q5).
- Sign-out and session expiry clear the count (the existing rule: old-session responses cannot restore the view).
  A response for a previous session is ignored.
- Shown only where the bell is shown today (the `obligationWorkflow` feature is on).

### Notifications page

- New labels: `OBLIGATION_ACCEPTED` "Accepted", `OBLIGATION_REJECTED` "Rejected", `SPECULATION_READY` "Speculation ready".
  Unknown kinds still fall back to the raw kind (as today), so a newer server never breaks an older page.
- Messages render as text (React escapes). Order, "New" marker and "Mark read" are unchanged.

## 4. Data flow, validation and interfaces

1. **Decision.** `review.act` calls the workflow repository's `transitionObligation`. That function runs in one database
   transaction. This module adds an **optional** `within(c, result)` argument to it: it runs on the same transaction after
   the state change is written, the pattern the repository already uses in `createApplication`, `createChange`,
   `addGeneratedObligations` and `createRevision`. When not passed, behaviour is byte-for-byte as today, so legacy routes
   and their tests are unaffected.
2. **`within` for ACCEPT, REJECT and WITHDRAW** reads the obligation's title, origin and the evaluation's pull request number in
   that transaction, looks up the recipients (the proposer for a decision; the Policy Authorities for a withdrawal; active and
   with a role on the application), and inserts the notifications.
   If any statement fails the transaction rolls back and the decision is not saved. The caller gets the existing error
   response, never a half result.
3. **The existing events and the existing question/submit notifications stay where they are** (the second transaction in
   `review.mjs`). Moving them into `within` is possible later; doing it now changes more than this request needs.
4. **Schema (evaluation add-on, additive, next free number).** `notifications.kind` has an unnamed inline `CHECK` in v6.
   The new file drops that constraint (found by catalogue lookup, not assumed by name) and re-adds it with
   `REVIEW_WAITING, CLARIFICATION_ASKED, CLARIFICATION_ANSWERED, SET_FROZEN, OBLIGATION_ACCEPTED, OBLIGATION_REJECTED,
   OBLIGATION_WITHDRAWN, SPECULATION_READY`. Existing rows stay valid. It includes `SPECULATION_READY` so the speculation module needs no second
   change to this constraint. `permissions.sql` needs no new grant (`qivvera_web` already has `INSERT` and `UPDATE (read_at)`
   on the table). The agents login cannot read `notifications` (`agents-permissions.sql` already revokes it) and that
   stays true.
5. **Numbering.** Schema files are numbered in build order. This module is built first and takes the next number (v7);
   `speculated-obligations` then takes the one after. Where the earlier specs say "schema v7" for the speculation
   table, read "the next free number".
6. **Routes.** No new route. `GET /api/notifications` and `POST /api/notifications/:id/read` are unchanged, and the new
   kinds ride on them. Both already filter by the signed-in account, so the tenant and person checks apply as they do now.
7. **Tenant identity** comes from the session only. The recipient lookup uses the application id taken from the stored
   evaluation, never from the request.

## 5. Edge cases

| Case | Behaviour |
|---|---|
| Two Policy Authorities accept the same obligation at once | the second gets the existing `VERSION_CONFLICT` / `INVALID_TRANSITION` (409); one notification only |
| A double click on Accept | same: one decision, one notification |
| Proposer's account was deactivated, or the person no longer holds a role on the application | no notification, decision still saved; the review page and the event log still show it |
| Proposer is the actor | cannot happen for a decision (proposer/reviewer separation); the actor is skipped anyway |
| Policy Authority gives a very long reason | cut to 200 characters in the message; the full reason stays on the obligation's history |
| Reason or title contains markup, quotes, newlines or instruction-like text | stored as text, shown as text; newlines collapsed to spaces |
| Evaluation is no longer in review (frozen, cancelled, superseded) | the decision is refused today (`EVALUATION_NOT_IN_REVIEW`), so no decision notification |
| The notification insert fails (constraint, connection) | whole decision rolls back; the caller sees the error and may try again (outcome is certain: nothing was saved). Lost-response uncertainty is unchanged from today |
| Author has hundreds of notifications | list is as today (newest first); the badge shows "9+" |
| Old evaluations and notifications | unchanged. A notification of an unknown kind (older server) still renders with its raw kind |
| Withdrawn, then submitted again | the Policy Authority gets `OBLIGATION_WITHDRAWN`, then a normal `REVIEW_WAITING` again; the earlier "waiting" notice stays as it was |
| Withdrawal refused (not in review, not the proposer or last editor, evaluation closed) | no notification; the existing error is returned |
| A Policy Authority is also the person withdrawing | not notified of their own action (the actor is skipped) |
| No Policy Authority is active on the application | nobody is notified; the withdrawal still saves |
| Speculated obligation withdrawn | same notice, worded "the speculated obligation"; the speculation row stays `SUBMITTED`, as the speculation spec says |
| Viewer role | gets no notifications of these kinds (not proposer, not an authority) |
| Send all: one draft cannot be submitted (no source, imported draft, stale revision) | the whole send stops with that obligation's own code and reason, its title named; nothing is sent, no event, no notice |
| Send all: the page is out of date, or a repeat after a lost response, or a double click | the drafts must be exactly the ones the page showed, with their versions: `409 OBLIGATIONS_CHANGED`, or `409 NOTHING_TO_SUBMIT` when none is left. At most once, proven with two simultaneous requests |
| Send all: no Policy Authority holds the application | still allowed (the same as submitting one alone); nobody is notified. The review page warns the Author instead (`reviewers.policyAuthorities` is 0) |
| Send all: the Author is also a Policy Authority | not told about their own send; the page says they are the only one when nobody else holds the role |
| Another tenant or another application | never notified: recipients come only from the evaluation's own application |

## 6. Commands, structure, style

```
Backend tests:   npm run test:backend  (real PostgreSQL via scripts/with-postgres.mjs)
Single file:     node --test backend/test/evaluation-review-http.test.mjs
Frontend tests:  npm --prefix frontend test -- Frame notifications
Browser:         npm run test:browser   (Node 22 and .venv-browser on PATH)
```

```
backend/server/evaluation/  schema-v7.sql (new, number decided at build)  migration.mjs (list)  review.mjs (within + wording)
backend/server/             workflow-repository.mjs (optional within on transitionObligation)
backend/test/               evaluation-review-http.test.mjs (extended)  evaluation-postgres.test.mjs (constraint, migration)
frontend/src/app/           Frame.tsx (bell badge)   frontend/src/registration/NotificationsPage.tsx (labels)
docs/                       obligation-workflow.md (notification table)
```

Style: the existing `notify(c, applicationId, { role | email }, kind, ref, message, actor)` helper is reused. The new
text is built by one small pure function, `decisionMessage({ action, title, origin, pull, criticality, reason, actor })` (action: `ACCEPT`, `REJECT` or `WITHDRAW`), so
the length and wording rules are testable without a database.

## 7. Testing strategy

- **Unit (no database):** `decisionMessage` for accept, reject, speculated, long and unusual text, surrogate pairs,
  newlines; never exceeds 500 characters.
- **Backend integration (real PostgreSQL), extend `evaluation-review-http.test.mjs`:**
  accept notifies the proposer with the criticality; reject notifies with the reason; withdraw notifies every other Policy
  Authority (and a refused withdraw notifies nobody); speculated wording; a question
  still produces `CLARIFICATION_ASKED` only; the actor is not notified; a deactivated or role-less proposer is skipped and
  the decision still saves; **atomic:** a forced failure of the notification rolls the decision back; a double decision
  yields one notification; the new constraint accepts the new kinds and still rejects an invented one; migration is idempotent
  and old rows survive. **Cross-tenant negative test:** a user of another tenant or application sees none of them,
  and cannot mark them read (404, as today). Legacy obligation routes and their tests are unchanged and green.
- **Frontend (vitest):** badge shows "N", "9+", nothing for zero; accessible name; refresh on route change and on tab
  visibility; sign-out clears it; an old-session response is ignored; page labels for new and unknown kinds.
- **Native browser:** one path: Author submits → Authority sees the badge and the notification → accepts and rejects →
  Author sees the badge and both notifications. (Some existing native suites are stale since the redesign, a separate
  known issue; this path is written fresh against the current screens.)

## 8. Boundaries

- **Always:** write the notification in the decision's transaction; derive recipients on the server from the stored
  evaluation; keep messages as plain text with fixed length limits.
- **Ask first:** emails or any outside channel; notifying people other than those named in sections 2 and 3; changing existing kinds or messages.
- **Never:** put secrets, evidence text or model reasoning into a message; notify across applications or tenants; let a
  notification be the only record of a decision (the history and event log stay the record); count a notification as approval.

## 9. Success criteria

1. After any accept or reject, the proposer (if active and still on the application) has exactly one new notification
   that names the obligation, the decision and the reason excerpt. Nobody else does.
1a. After a withdrawal, every active Policy Authority on the application except the actor has exactly one
   `OBLIGATION_WITHDRAWN` notification; a refused withdrawal sends none.
2. A decision and its notification are saved together or not at all (tested by forcing a failure).
3. The Policy Authority is still notified on submit and on re-submit, and a speculated obligation's notice says it was
   speculated with no evidence.
4. The bell shows the unread count with an accessible name, is cleared on sign-out, and never shows another session's count.
5. No behaviour of the legacy obligation routes changes (their tests pass unmodified).
6. Existing kinds, messages and the freeze notification are unchanged.
7. Cross-tenant negative test passes; the agents login still cannot read `notifications`.

## 10. Out of scope (deferred)

| Idea | Why deferred |
|---|---|
| Email, chat or push delivery | outside channels need the owner's approval and a provider decision (publication concern) |
| Live updates (socket.io) | the platform plan says polling first (D4); V1 refreshes on navigation and focus |
| A timer poll for the badge | adds load for little gain; revisit if people miss notices |
| Grouping 12 decisions into one notice | needs a different data shape (updates to rows); revisit after real use |
| Deep link to the one obligation | needs the review page to read a selection from the route |
| "Mark all read", per-person preferences | not asked for |
| Moving existing events and notifications into the same transaction | wider change than asked |

## 11. Open questions

| Id | Question | Recommendation |
|---|---|---|
| Q1 | Tell only the **proposer** about a decision, or every Author on the application? | The proposer only; everyone is told when the set is frozen |
| Q2 | Add the optional `within` to the shared `transitionObligation` so a decision and its notification are atomic? Touches the shared repository (additive, same pattern as four existing methods). | Yes; without it a rejection can be saved and the notice lost |
| Q3 | One notification per decision, or one per evaluation and person? | One per decision for V1; revisit after real use |
| Q4 | Tell the Policy Authority when an Author withdraws an obligation? | **Decided by the owner, 2026-12-15: yes** (this overrides the first recommendation of "no") |
| Q5 | Refresh the badge by a timer as well as on navigation and tab focus? | No timer in V1 |
| Q6 | Include a reason excerpt and the criticality in the message, or only the decision? | Include both; the excerpt is limited to 200 characters |
