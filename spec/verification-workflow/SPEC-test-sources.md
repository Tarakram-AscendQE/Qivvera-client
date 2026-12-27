# Spec: test-sources — V1

Status: **started on the user's instruction, 2026-12-27** ("start implementing the next steps"). Decisions come from
the capability map (D10, D11).

## Objective

Before Qivvera can say which obligations are already tested (step 3), it must be able to read the tests. Xray test
cases are already imported (`rag_xray_tests`). What is missing is the **automation repository**: its scripts, its test
names and tags, and its helpers.

## Behaviour

- A new index source, `AUTOMATION_GRAPH` ("Automation code and tests"), beside the five that exist.
- It reads the automation repository's default branch with the application's stored automation token. **Read only.**
- It builds the same code graph as the development repository (TypeScript/JavaScript, same limits), and also records
  every test: title, the titles of the `describe` blocks around it, tags, annotations, whether it is marked `skip`,
  `fixme` or `fail`, file and lines.
- Only the current commit's graph is kept. An unchanged commit is not read again.
- It runs when an application is registered and from the Index panel. It does **not** run during Evaluate: part 1 must
  not see tests (P-36).
- No automation connection, or no Neo4j: recorded as SKIPPED with a reason. It never blocks the other sources.
- Nothing from the automation repository is sent to an AI or embedding provider.

## Isolation (P-36)

The automation graph uses its own labels (`AutoFile`, `AutoCallable`, `AutoTest`, …) and carries `automationOf`, not
`applicationId`. So the filter every agent query must use (`applicationId: $app`) cannot match it, and a query that
names these labels or that property is refused. The limit already recorded as P-30 stays: a query with no filter at all
that returns bare property values is not caught by code.

## Data

Schema 12 adds `AUTOMATION_GRAPH` to the allowed targets of `index_cursors` and `index_runs`. Schema 11 is not edited.

## Success Criteria

1. Indexing an application with an automation repository records DONE, the commit, and the number of files and tests.
2. Each test is stored with its full title, tags, file and lines; `test.describe` blocks are part of the title.
3. The same commit again is not rebuilt; a new commit replaces the graph.
4. An agent query with `applicationId: $app` returns nothing from the automation graph, and one naming its labels is
   refused.
5. The token is never written to a log, a row or a graph node. Another tenant's application is not found.
6. An Evaluate run does not index the automation repository.

## Out of Scope (Deferred)

Matching tests to obligations (`test-coverage`); UI test flows; test data; languages other than TypeScript/JavaScript.
