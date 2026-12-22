# Versions of obligations (stage 1)

Naming: a **version** here is one run of the agents for a change at one commit ("Version 2"). It is not the obligation's own version number (its edit counter), a frozen set's version, or a change revision.

Status: stage 1 (MVP) built on `feat/generations-ui` (stacked on `feat/generations-data` and `feat/generations-api`), not merged. Stage 2 (replacement with a diff) is not built.

## What it is

Each time the agents run for a change at one commit, they write one **version** of obligations. A version is an existing
`evaluation`; nothing new is stored per version except one flag. The Author can generate again, keep every version, choose which one
is **active**, and send the active one for review. The Policy Authority only ever sees what the Author sent.

## Rules (stage 1)

- **Before anything is sent** the Author can generate again as often as they like (a fresh AI confirmation each time) and keep every version.
- **One run at a time** per change. Starting another while one is running is refused (`EVALUATION_IN_PROGRESS`).
- **One active version** per change. It is the one the Author edits, adds obligations to and sends. A new version does not take over: it
  is set aside until the Author makes it active (slice 2). It becomes active at once only if the change has no active unfinished version
  (the first one, or after the active one failed or was replaced).
- **Only the active version** takes review actions, new obligations, speculation decisions or a freeze (`409 VERSION_NOT_ACTIVE`; the review payload carries `evaluation.isActive` and the page shows no buttons for a set-aside one).
  Others can be read by anyone with access.
- **Once the active version was sent for review** (its evaluation is `IN_REVIEW`) no other version can be generated
  (`409 VERSION_LOCKED`) and the active one cannot change. This is the MVP rule; stage 2 replaces it with a replacement and a diff.
- After a **freeze** no further version can be started or made active for that commit (`VERSION_LOCKED`) until the architect decides.
- A **newer commit** still supersedes every unfinished version of the older commit, as before.
- Manual obligations belong to the version they were added to. Nothing is carried between versions.

## API

- `GET /api/changes/:changeId/versions` — `{ changeId, headSha, llmModel, locked, versions: [{ id, number, status, isActive, requestedBy,
  createdAt, obligations, sent }] }` for the change's newest commit. `llmModel` is what the application is set to use now: the model the next
  version would send to and the confirmation must name (null when none). Any role on the application.
- `POST /api/evaluations/:evaluationId/activate { expectedActiveId }` — makes that version the active one (Author). `expectedActiveId` is the
  version the page showed as active, or null: if it changed meanwhile, `409 ACTIVE_CHANGED`. Refused when the active one was sent for review
  or a set for this commit is already frozen (`VERSION_LOCKED`), when the target is not awaiting review (`VERSION_NOT_READY`) or is finished
  (`VERSION_NOT_AVAILABLE`). Both versions get a timeline event (`VERSION_ACTIVE`, `VERSION_SET_ASIDE`). Going back is the same call.

## Screen

The review page (`#/evaluations/:id/review`) has a **Versions** section (`VersionsPanel.tsx`) above the obligations: every version of this commit
with its status, how many obligations and how many were sent, an **Open** link, **Make active** (Authors, for a version that is ready, while the
active one is unsent) and **Generate again** (Authors; needs the AI confirmation that names the model; hidden while one runs, after a send, and after a
freeze). A Policy Authority or Viewer sees the list (only when there are two or more) and no buttons. A server without the list shows nothing.

## Data

Schema v10 of the add-on (`schema-v10.sql`): `evaluations.is_active` (default true), and the unique index "one open evaluation per change"
becomes "one active unfinished" plus "one running" per change. The version number shown to people is the evaluation's place among the change's
evaluations at that commit in creation order, counted when read.

## Known limit

Obligations of versions that are not active stay on the change's revision as DRAFT rows. Screens and checks that list or copy "every
non-rejected obligation of a revision" (the older assurance plans, impact, copying to a new revision) do not know about versions and would
include them. The review, send and freeze flow is per evaluation and is not affected. To be decided with the architect before stage 2.

## Not decided (architect)

- Whether anyone can generate again after a freeze.
- Stage 2: sending a replacement while one is in review, shown to the Policy Authority as a diff (identical / only in the old / only in the new,
  matched by exact text only), with Keep as a new decision recorded on the new version.
