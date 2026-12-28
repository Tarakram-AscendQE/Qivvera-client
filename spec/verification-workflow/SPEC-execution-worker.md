# Spec Delta: execution-worker (Qivvera runs the tests itself) — V1

Status: **approved** by the user, 2026-12-28 ("start building", after the flow diagram and the four changes it needs).
Changes [SPEC-test-execution.md](SPEC-test-execution.md); everything not named here stays as it is there.
Module map: [capability-map.md](capability-map.md). Decisions D12, D17, D18, D19, D31.

## Objective

The architect wants Qivvera's own execution agent, like mySDET's myVega, instead of GitHub Actions. Two reasons:

- With GitHub Actions, Qivvera's runner files sit in the customer's repository. "We cannot leak any of our information."
- The Test Writer and Test Fixer (next modules) change tests many times. Each try should not need a push to the customer's
  repository.

The pull request is not deployed anywhere, so Qivvera starts the application itself at the pull request's exact commit.

## What changes

| Before | Now |
|---|---|
| GitHub Actions in the automation repository runs the tests | An **execution worker** runs them in temporary containers |
| Runner files in the automation repository | Runner files stay with Qivvera and are copied into the test container for one run |
| The web server reads the results from a check run | The worker reads them from the container and is the only one that saves evidence |
| A workflow file knows how the application starts | Approved **start steps**, stored per application |
| The run's page asks GitHub how it is doing | The worker writes the stage and the log; the page reads them |

What stays exactly the same: which tests run, the check of the list before anything runs, what each test's outcome means,
when a run counts, one active run per frozen set, that a later pass never erases a failure, and the result rules.

## Three parts

1. **Execution worker** (code, one Node process next to the web server). Takes a waiting run, prepares both repositories,
   starts the containers, runs the tests, saves the evidence, cleans up. It is the only process that uses Docker.
2. **Start steps** (data). How one application is installed, built and started, and what its tests need. An Author
   approves each version. Without approved start steps no run can start, and the page says so.
3. **Execution Agent** (AI). Reads both repositories and proposes the start steps, so that nobody has to write them by hand;
   explains a run that could not start. It never picks tests, runs a command, or decides an outcome.

## The two repositories

- **Test repository: one clone, kept.** A bare clone in the worker's own folder, one per tenant, application and repository. Each
  run fetches new commits and checks out the plan's exact commit into the run's folder.
- **Development repository: nothing kept.** Each run fetches only the pull request's commit, without history, into the run's
  folder.
- The run's folder is deleted when the run ends. A run that crashed is cleaned up when the worker starts again.
- Git checks the content of a commit against its id, so the commit is proved by what Qivvera itself checked out. This
  replaces "the test job reports its own commit".
- A token is used only while fetching. It is never in an address, on a command line, in the clone, in a container or in a log.

## One run

| Stage shown | What happens | Internet |
|---|---|---|
| Getting the code | Fetch both commits; copy each into its own volume | the worker only |
| Installing the tests | The start steps' install commands for the tests | yes |
| Checking the list of tests | Playwright must list exactly the asked tests | no |
| Installing the application | Install and build commands | yes |
| Starting the application | A new empty database, then the prepare commands (tables, test data), then the start command. The version it reports must be the pull request's commit | no |
| Running the tests | One at a time, no retries | no |
| Saving the results | The worker reads the facts, checks them and stores them | - |

- Containers run without root, without extra rights, with limits on memory, processors and processes. The test container
  shares the application's network, so the tests reach it at `http://localhost:<port>`, as before.
- No Qivvera secret enters a container.
- Everything created for a run carries its label and is removed at the end. Nothing without that label is ever touched.
- One run at a time per worker.

## The worker and the run's record

- **Claim.** The worker visits each active tenant and claims the oldest waiting run, inside that tenant only. The claim
  gives it a lease it renews while it works.
- **Never twice.** A run whose worker disappeared ends as failed ("the worker stopped"); it is not started again by itself.
  A worker that lost its lease can save nothing.
- **Nobody is stuck.** A run that no worker takes in 30 minutes, or whose lease is over, is ended by the next worker or by
  the next person who opens the page. Otherwise it would block the frozen set.
- **Cancel** cannot hide a failure: when the tests have finished, their evidence is saved.
- Schema 18: who runs it (`GITHUB` for older runs, `WORKER`), lease, start steps used, image digests, a short cleaned log. The
  start steps in their own table, each version written once.
- The database role of the worker may save evidence. The web server's role may not.

## The Execution Agent

One job: propose the start steps of an application. Asked by an Author, answered once, never repeated by itself.

- **Asked from a frozen set's page**, because the set gives the pull request's commit and the AI model that was confirmed for its evaluation.
  The approved steps belong to the application and serve every pull request.
- **Two moments.** Before the first run: "propose the start steps". After a run that ended without results: "why could it not start?", and
  changed steps when that helps. Only the code `RUN_FAILED` counts (a worker had it and there is no evidence), and only when the steps have
  not changed since. A run with results, a cancelled run or one that no worker finished cannot be asked about, so the agent is never a way
  to make a failing test pass.
- **What it reads** is chosen by code, not by the model: the package file, Docker, compose and workflow files, the README, `.env.example`, the
  Playwright configuration, and the source files that read settings, listen on a port or answer a health or version address. Never a `.env`, a key or
  an `.npmrc`. What looks like a token is masked first. A file that does not fit is left out whole, and its name is told. After a failed run it also
  gets that run's steps, last stage, message and cleaned log. The page names all of this before the Author confirms it.
- **What it answers:** the steps (or none, when the fault is in the application or the tests), an explanation, where it read each thing with
  an exact quote, and what it is unsure of. Code looks every quote up again and drops what is not there; with none left the answer is refused.
- **Who decides the rules:** Node sends the versions and databases that can be chosen, and checks the proposed steps with the same code that checks an
  approval, tokens included. The agents service has no second copy of the rules.
- **Then the Author.** The page shows the proposal in the form, the Author can change it, and approving always sends the whole steps that are on the
  page. The proposal is kept as where they came from. A proposal starts nothing.
- It never picks tests, runs a command, decides an outcome, or sees Qivvera's tokens.

## If it cannot run

The run ends as failed with the stage and the last lines of the log. There is **no result**: a run that did not complete says
nothing about the application, so it is neither READY, NOT READY nor INDETERMINATE. The page says "could not be checked;
run again". (The first flow diagram said INDETERMINATE for an application that does not start. That was wrong.)

## Boundaries

- Always: tenant from the server side, a cross-tenant negative test for every route and for the worker's claim.
- Never: a shell on the worker's computer built from repository or model text; a run in the web server or agents service; an automatic
  second try; a container, network or volume that the run did not create.
- **Docker on one computer is for our own demo repositories only.** While installing, a container on this computer can still
  reach other services on it. Customers' code needs a separate machine for each run (AWS Fargate).
- Known limit: the test process reports on itself, so hostile test code could falsify its facts. Same as before.

## Success criteria

1. VendorPay pull requests #6, #7 and #8, run at their exact commits in our containers, give the results GitHub gave:
   2 broken rules, 1, and 0.
2. While the tests run, neither the internet nor this computer can be reached from the test container.
3. After every run, also a cancelled or crashed one, no container, network, volume or copy of the development repository is left.
4. A worker that is stopped during a run never blocks the frozen set and never causes a second run.
5. No token appears in a process list, file, container or log.
6. PR assurance is unchanged.

## The GitHub Actions runner is gone

Removed on 2026-12-28, after first runs had stored evidence through the worker: its code, its tests, `automation/`, its setting and the web
role's right to save evidence. An unfinished run from that time is ended by whoever looks at it next (`RUNNER_GONE`). The user can delete
Qivvera's files from the test repository.

## Out of scope

Tests written by AI (`test-generation`; it adds a working folder per plan to the same clone), applications that need more
than a PostgreSQL database, languages other than Node, AWS Fargate.
