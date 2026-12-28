# Capability Map: Frozen Obligation Set to Disposition (part 2 of the Qivvera flow) — V1

Status (2026-12-28): decisions D1–D32 are answered. **Built** on `feat/verification-workflow`, not merged or deployed:
`policy-mapping`, `test-sources`, `test-coverage`, `verification-plan`, `test-execution` and `disposition`, with the question that is
asked when a test and its obligation disagree (D30). The last four have not been run on real data yet. **Specs written:** all the
others, listed under "Specs" below. On 2026-12-27 the user approved the build order, the set-aside route (D20) and trial runs before test approval
(D2), and told me to build `verification-plan`. The other drafts are approved one at a time, when their turn comes.

The user chose option A for the MVP on 2026-12-23 (a Qivvera branch
in the automation repository, tests run by GitHub Actions; see "Repositories and running new tests"). The user makes
the decisions in this map and asks the architect only about big questions. This map and its decisions are approved; each later module still needs its own approved spec before any code.
Part 1 (change to frozen set) is described in [../obligation-workflow/capability-map.md](../obligation-workflow/capability-map.md).
The target flow is steps 8 to 14 of the "Qivvera Flow After the 1 Dec Call" artifact.

In this document **verifier** means a test case plus its test script.

## The flow in plain steps

0. **Start.** After the set is frozen, the Author gets the existing "set frozen" notice, checks the frozen set by
   hand, and clicks **Start verification** (D26). Nothing in part 2 starts by itself.
1. **Policy check.** After the Author starts verification, look at every accepted obligation. If an obligation is not mapped to a
   **real** policy (one in the policies repository), mark it **INDETERMINATE**, show it with a **suggested** policy
   and tell people (D22). **The flow stops here** while any obligation is INDETERMINATE (D8). Qivvera never writes to
   the policies repository. The obligation stays INDETERMINATE until a "Check again" finds a real policy for it
   (added by the company's policy owner, outside Qivvera), or until it is set aside in a new version of the set
   (D20). Meanwhile the Author may start a **trial run** against the suggested policy, which never gives a result
   (D23).
2. **Coverage check.** For each mapped obligation, look for its test cases (in Xray, through the application's Xray connection)
   and its test scripts (in the automation repository). Each obligation gets one of three results: **covered**,
   **needs an update** or **missing**.
3. **Plan.** Show the Author one plan:
   - for each update, which test case or step and which script file and place change, and why;
   - for each missing obligation, the new test case and script to generate.
4. **Approval.** Nothing is written until a person approves the plan.
5. **Generate and update.** Write the approved test cases and scripts. Scripts go on a Qivvera branch in the automation
   repository. They become a pull request only at the end, and only if the user agrees.
6. **Run.** Run the scripts against the pull request's exact head commit. If a script breaks for a reason that is not
   the application's fault (a moved locator, setup, timing), diagnose it and repair it, with approval.
7. **Result.** Evidence, gaps and a disposition: **READY**, **NOT READY** or **INDETERMINATE**.

## Modules

| Module id | Responsibility | Depends on |
|---|---|---|
| `policy-mapping` | After the freeze, decide by code, for each accepted obligation, which policy obligation it maps to. Unmapped means INDETERMINATE: the flow stops, the Policy Analyst suggests a policy for each one, and the right people are told. "Check again" re-reads the policies and re-checks. Needs an **exact** obligation-to-policy link, which is not stored today (see D6). | `frozen-set` |
| `test-sources` | Make the test sources readable: the **Xray index** (built: imports the application's Xray tests into the `rag_xray_tests` RAG table, so agents can find the tests related to a change; it needs the application's Xray connection) and a **code graph of the automation repository** (new: built with the existing code-graph builder that indexes the dev repository, plus each test's name and tags; P-21 had deferred it, D11). No uploaded test-case file: Xray is the only test-case source for now (D10). | `app-registration`, `indexing` |
| `test-coverage` | For each mapped obligation, find its existing test cases and scripts and classify it as covered, needs an update or missing, with the place and the reason. Code first (links and names), then one agent for what code cannot match. | `policy-mapping`, `test-sources` |
| `verification-plan` | Turn the coverage result into one plan the Author can read, approve or reject. The plan is stored and never edited. Approval is tied to the exact plan the person saw. | `test-coverage` |
| `test-execution` | Run the scripts against the PR's exact head commit, through the automation repository's fixed workflow: trial runs of new scripts on the Qivvera branch, and runs whose results are evidence (existing scripts, and new ones after approval). | `verification-plan` |
| `disposition` | Combine policy mapping and run results into evidence, gaps and READY / NOT READY / INDETERMINATE, under fixed rules. | `test-execution`, `policy-mapping` |
| `test-generation` | After approval, generate or update the test cases and the scripts named in the plan. Scripts are committed to a Qivvera branch in the automation repository and run through `test-execution`. At the end, after people approve them, Qivvera asks the user whether to raise a pull request. | `verification-plan` |
| `test-repair` | When a script fails because of the script itself, diagnose it and propose a repair. A repair never changes what the test checks. The failure before the repair stays recorded. | `test-execution` |
| `set-revision` | A new version of a frozen set, to set aside an obligation that has no policy (D20), and what happens after a new commit. Missed earlier: today a frozen commit cannot be revised. | `policy-mapping` |
| `agent-questions` | The pause, question, answer and resume used by the Test Writer and Test Fixer (D27). | `verification-plan` |
| `test-publishing` | After the result, on a yes: the pull request in the automation repository and the test cases in Xray (D3, D4). | `test-generation`, `disposition` |
| `discovery` | Deferred. Evidence behind an INDETERMINATE obligation, and requirements added to a NOT READY result. | `disposition` |

## Build order

```
frozen-set ─► policy-mapping ─┬──────────────► set-revision
                              ├─► test-coverage ─► verification-plan ─► test-execution ─► disposition
indexing ───► test-sources ───┘                                                │
                                        agent-questions ─► test-generation ─► test-repair ─► test-publishing
                                                                                          (later) discovery
```

1. Finish `test-coverage`: the fixes listed in its task file, then run it on VP-184.
2. `verification-plan`.
3. `test-execution`, then `disposition`, with tests that **already exist**. This proves the whole path, from the frozen
   set to READY / NOT READY, before any AI writes a test.
4. `set-revision`, as soon as the architect has confirmed it. It can be built beside 2 and 3.
5. `agent-questions`, `test-generation`, `test-repair`. These are the riskiest: running AI-written code needs the
   AGENTS.md change (D2).
6. `test-publishing`.
7. `discovery`, later.

## Where each flow step and decision is specified

| Flow (artifact) | Spec |
|---|---|
| 8 Update or create a verifier? | test-coverage, verification-plan |
| 9 Test cases | verification-plan, test-generation, test-publishing |
| 10 myGenie writes | test-generation |
| 11 myVega runs, myAstra repairs | test-execution, test-repair |
| 12 Evidence, 13 Gaps, 14 Disposition, merge allowed or blocked | disposition (blocking a merge needs a branch rule the repository owner sets) |
| INDETERMINATE path | policy-mapping (built), discovery |
| Accepted policy, run again | policy-mapping "Check again" (built; D20 replaced "from step 1") |
| Fix, new commit | set-revision |

| Decisions | Spec |
|---|---|
| D6–D9, D22, D26 | policy-mapping |
| D10, D11 | test-sources |
| D25 | test-coverage |
| D5, D15, D21, D23 | verification-plan |
| D12, D16–D19, D31 | test-execution, execution-worker |
| D13 | disposition |
| D20, D32 | policy-mapping, set-revision |
| D27 | agent-questions |
| D1, D2, D24 | test-generation |
| D14, D28, D29 | test-repair |
| D3, D4 | test-publishing |

## Agents: what mySDET has and what Qivvera would add

mySDET (in myDiya, read-only for us) has myNova (finds the real UI, flows and locators), myNexa (test data), myGenie
(writes automation code and raises a PR), myVega (runs tests and is the source of execution evidence) and myAstra
(analyses failures and heals scripts). Qivvera would copy their **design** into its own agents service. It would not
import, run or call myDiya's code (D1).

| Job | mySDET name | In Qivvera | New model agent? |
|---|---|---|---|
| Match obligations to policies | — | Code, from the exact link (D6). For an unmapped obligation, the **Policy Analyst** (widened, not a new agent) writes a suggested policy (D22) | No |
| Find existing test cases and scripts | — | Code first, then the **Test Coverage Analyst**, which exists but was switched off for part 1 (P-36: test cases must not shape how obligations are written). It comes back for part 2 only, after the freeze (D25) | No (re-enabled, agreed) |
| Write the plan | — | Code, from the coverage result | No |
| Generate or update test cases and scripts | myGenie | **Test Writer**, one deep agent | **Yes, agreed (D24)** |
| Run the scripts, and the existing suites the agents suggest in the approved plan | myVega | Code: start the automation repo's fixed GitHub Actions workflow and read its report (as PR assurance does today). For the MVP, GitHub Actions stands in for myVega. | No |
| Diagnose and repair a failing script | myAstra | **Test Fixer**, one deep agent, separate from the Test Writer | **Yes, agreed (D24)** |
| UI flows and locators | myNova | Deferred | — |
| Test data | myNexa | Deferred | — |
| Discovery for INDETERMINATE obligations | myClara | Deferred | — |

That adds two model agents, plus one that already exists. **The user agreed to both on 2026-12-23 (D24).** The Policy Analyst is also widened to write suggested policies (D22).

**Workflow, not orchestrator (confirmed with the user, 2026-12-23).** mySDET's main orchestrator is a model: it reads
the request and decides which agent to call next (myGenie, myVega, myAstra). Qivvera is a workflow: code fixes the
order of the steps and the approval points, and each agent does one job inside its step. Part 1 already works this
way (`agents/qivvera_agents/runner.py`). Part 2 keeps the same chain as mySDET, generate → run → repair, but the
order is fixed in code. A model can never skip an approval or run something that is not in the approved plan.

## What already exists to build on

- **Policy graph:** each policy obligation node already stores `verifier` and `check`. The policies repository
  already says which verifier proves which policy obligation (`agents/qivvera_agents/policygraph.py`).
- **Xray index:** `rag_xray_tests` holds each test's key, steps, linked Jira keys and last run status, with an
  embedding for search (`agents/qivvera_agents/indexing.py`, `sources.py`). It is read-only today. It is empty for
  VendorPay because VendorPay has no Xray connection: every Xray index run since 16 Dec was skipped with
  `XRAY_NOT_CONFIGURED`. Linked keys
  point at Jira issues, not at Qivvera obligations, so matching them is a real step, not a lookup.
- **Frozen set:** each obligation carries its facts and citations (evidence kind, external reference, digest), but not
  the policy it comes from as a field. The quality card admits that a policy read is only a proxy today
  (`backend/server/evaluation/quality.mjs`).
- **Running checks:** PR assurance already runs checks for real in the automation repository's GitHub Actions against
  a PR's exact commit (`spec/SPEC-pr-assurance-demo.md`, `backend/server/pr-assurance/`). Registration already
  stores the automation repository and its token.
- **Evidence, gaps and disposition:** the older assurance engine (Increments 2 to 10) has them, under the invariants
  in AGENTS.md. The frozen set does not feed it yet.

## Repositories and running new tests (option A, chosen for the MVP)

The user chose this on 2026-12-23 (D3, D12). Changing the AGENTS.md rule it needs is D2.

| Repository | What Qivvera may do |
|---|---|
| Dev repository (for example `vendorpay-app`) | Read only. The existing optional commit status and PR comment stay as they are. |
| Automation (verifiers) repository (for example `prcheck-verifiers`) | Read it; write only to its own branch `qivvera/<tenant>/<plan id>`; open a pull request only when the user says yes. Never push to `main`, never merge. |

Option B was considered and not chosen for the MVP: clone both repositories and run the tests on a Qivvera server.
It writes nothing before the end, but it needs a new worker with Docker (Vercel cannot run a browser, an application
and PostgreSQL for minutes), and it runs untrusted code (the PR's code and AI-written tests) next to Qivvera's
secrets.

1. **Pin.** The plan is tied to the dev PR's full head commit, the automation repository's `main` commit at plan time,
   and the plan id. A new PR head makes the plan stale; it starts again for the new commit.
2. **Copy to read.** The agents service reads the automation repository at the pinned commit through the GitHub API,
   as it reads the dev repository for the code graph today, into a temporary folder that is deleted afterwards.
   Nothing in it is installed or run.
3. **Write.** The generator writes only in test folders. It may not change `.github/`, `package.json`, the lock file,
   the Playwright configuration or the reporters, so it cannot add libraries.
4. **Save on the branch.** Qivvera writes one commit on a new branch, starting from the pinned `main` commit, through
   GitHub's API: no git program on the server and no token in a URL. No pull request.
5. **Safety check before every run.** GitHub runs the workflow file found on the branch it is asked to run. So Qivvera
   compares the branch with `main` first: only test files may differ, and the workflow file and the evidence reporter
   must be identical. Otherwise there is no run.
6. **Trial run.** The PR-assurance dispatch that exists today, with `ref` set to the Qivvera branch and `app_sha` to
   the PR head. GitHub's throwaway machine checks out both, starts the application with a throwaway database and runs
   the planned checks. Trial results are shown to people and never decide a disposition.
7. **Read the trial (D16, decided).** Passed: review. Failed at its check, with expected and received values: the application
   is broken; keep it as a finding, then review. Failed before reaching its check (does not compile, login, element not
   found, test data): repair (D14), a new commit on the same branch, at most 3 tries, then a person takes over.
8. **Review.** A person reads the code (GitHub's compare page, `main...<branch>`) and the trial results, and approves
   each test (D5). Approval is tied to the exact branch commit; a new commit needs a new approval. Qivvera then runs
   once more at that commit, and that run is evidence (D17).
9. **Ask about the pull request.** "Raise a pull request from `qivvera/...` to `main`?" Yes: Qivvera opens it, naming
   the obligations and linking the plan and the runs; the automation team reviews and merges. Not now: the branch
   stays, because the result points at its commit, and is deleted only when someone asks. After a merge, the next
   coverage check finds the tests on `main` as covered.

## Decisions needed (recommended answer first)

Items D2, D3, D4, D5 and D18 conflict with AGENTS.md or touch outside systems. The user decides them and forwards to the architect any they want a second opinion on.

| # | Decision | Recommended | Other options |
|---|---|---|---|
| D1 | How do we use mySDET? | Copy the design into Qivvera's own agents service (as was done with myDiya) **Decided by the user, 2026-12-23.** | Call mySDET as a running service |
| D2 | May Qivvera run AI-written scripts? AGENTS.md allows only "fixed approved adapters. No arbitrary scripts". | Yes, but only after a person approves the generated script, and only inside the automation repo's fixed workflow, never on Qivvera's servers. AGENTS.md is updated first. **Decided by the user, 2026-12-23 (option A):** AGENTS.md is changed, when test generation is built, to allow exactly this: write tests to Qivvera's own branch, run them and the existing suites the agents suggest in the approved plan, and open a pull request when the user says yes. | Do not generate scripts in V1; plan only |
| D3 | Where do generated and updated scripts go? AGENTS.md and the part-1 map say read-only. | A Qivvera branch in the automation repository. A pull request only at the end, after the user agrees. Never a direct commit to `main`. **Decided by the user for the MVP (option A), 2026-12-23.** | Pass the files into the run itself (no write until the pull request; needs a workflow change); direct commit; the Author copies them by hand |
| D4 | Where do generated and updated test cases go? | **Decided by the user, 2026-12-23: back into Xray**, through the application's Xray connection. At the end, together with the pull-request question, Qivvera asks (for example) "Create 1 new test case and update 1 test case in Xray?" On yes it writes them and links each to the change's Jira issue (for example VP-184), so the next Xray import finds them. The Xray API key must belong to a Jira user who may create and edit Test issues in that project. | Write right after the Author approves the tests, without asking again; or store in Qivvera with an export file (not chosen) |
| D5 | Who approves the plan and the generated tests? | **Decided by the user, 2026-12-23: the Author (the assurance engineer) approves both** the plan and each generated or updated test, before its result counts. A Policy Authority does not approve tests: they do not have the testing knowledge. The record says "approved by the Author" and never claims independent approval. | A Policy Authority approves the tests (not chosen) |
| D6 | What does "mapped to a policy" mean exactly? | The Policy Analyst names the policy id and the policy obligation id. Code checks that they exist in the policy graph at the frozen commit and stores the link with the obligation. The reviewer sees the link on the review page and can correct it. **Decided by the user, 2026-12-23.** | The Policy Authority picks the policy during review; or keep today's proxy (a cited policy read) |
| D7 | An obligation backed by a Jira requirement but by no policy: INDETERMINATE? Speculated and hand-made obligations have no policy behind them by definition. | **Decided by the user, 2026-12-23: yes, INDETERMINATE.** No policy means INDETERMINATE, even when a Jira story backs the obligation (example: "Limit rejection to Finance Approvers and require a note", from VP-9). People are told. | Check it with tests anyway because a Jira story backs it (not chosen) |
| D8 | When some obligations are INDETERMINATE, does the run stop? | **Decided by the user, 2026-12-23: yes, stop.** Show the INDETERMINATE obligations with their suggested policies and stop. Nothing gives a result until each is fixed (D20); only a trial run is allowed meanwhile (D23). Confirmed knowing that in VP-184 PR #7, 13 of 24 obligations have no policy evidence today. | Carry on for the mapped ones; the final result cannot be READY while any obligation is INDETERMINATE (not chosen) |
| D9 | Who is told about INDETERMINATE obligations? | The Author and the application's Policy Authorities, through the existing notices. **Decided by the user, 2026-12-23.** | Author only |
| D10 | An uploaded test-case file? | **Decided by the user, 2026-12-23: no.** Test cases come only from Xray for now: imported from Xray into the RAG index, and written back to Xray (D4). | CSV file upload (not chosen) |
| D11 | How are automation-repo scripts found? | **Decided by the user, 2026-12-23: a full code graph of the automation repository**, built with the same code-graph builder as the dev repository (TypeScript/JavaScript), plus each test's name and tags, so the Test Writer can reuse existing helpers. Today the code graph covers only the dev repository; P-21 had deferred this. | A light index of file and test names only (not chosen) |
| D12 | Where do scripts run? | GitHub Actions in the automation repository, as PR assurance does today. **Replaced by D31, 2026-12-28.** Before that: **The user chose this for the MVP (option A), 2026-12-23.** **Confirmed for the MVP, 2026-12-28**, knowing that whoever can read the automation repository can read Qivvera's runner files there, and that the run counts on that repository's GitHub account. | Clone and run on a Qivvera server (option B: a new Docker worker, a hosting change); myVega's local CLI on a person's laptop |
| D13 | Which result engine? | Reuse the existing evidence, gaps and disposition rules, fed from the plan and the runs **Decided by the user, 2026-12-23.** These are the rules PR assurance uses today: passed → SUPPORTED, failed at its check → VIOLATED, could not run properly → NOT_ASSESSED, no test → INSUFFICIENT, then the profile rules. | Write a new one for this flow |
| D14 | myAstra repair limits | A repair may change locators, waits and setup, never an assertion. Every repair is shown and approved. The failure before the repair stays recorded. **Decided by the user, 2026-12-23.** The Author approves every repair (D5). | — |
| D15 | Which kinds of test in V1? | API tests in TypeScript/JavaScript (Playwright), matching part 1's TS/JS-only scope; UI flows (myNova) later **Decided by the user, 2026-12-23.** | API and UI together |
| D16 | What does "the test works" mean before the pull request is offered? | **Decided by the user, 2026-12-23:** the test is correct when it reaches its check. A test that fails because the application is broken counts as working, and is offered in the pull request. | Only passing tests (not chosen: pushes toward weaker checks, against D14) |
| D17 | When does a generated test's result count? | Once a person approves the test at its exact commit (with D31: a commit in Qivvera's own clone), from a run made after that approval, without waiting for the pull request to merge **Decided by the user, 2026-12-23.** | Only after the automation team merges the pull request |
| D18 | The automation repository's token | **With D31, write access is needed only when the user says yes to a pull request, and Actions access not at all.** **Decided by the user, 2026-12-23: yes.** Add Contents: write (branch) and Pull requests: write (pull request), and change the registration checks. Someone with admin rights on the automation repository switches on a GitHub rule on `main` that blocks direct pushes, because a fine-grained token cannot be limited to one branch. Qivvera does not change that setting itself. | — |
| D19 | Workflow hardening | **D31 keeps the aim another way:** no container holds any token. **Decided by the user, 2026-12-23: two jobs ("two computers").** Tests run in a separate job from the one that writes the check run, so an AI-written test never holds the token that writes results | Keep one job |
| D20 | What fixes an INDETERMINATE obligation? | **Decided by the user, 2026-12-23.** Qivvera never adds anything to the policies repository. The obligation stays INDETERMINATE until either (1) the company's policy owner adds the policy to the repository themselves, outside Qivvera, and the Author clicks "Check again": Qivvera re-reads the policies at the new commit, the Policy Analyst proposes the link, code checks the policy exists, the Author confirms, a new mapping record is written (the old one stays), and the normal flow runs again from the start; or (2) people set the obligation aside in a new version of the set and freeze again. | Nobody may add policies; only setting aside (not chosen) |
| D21 | A suite the agents suggest (for example the bank-change regression suite) has a failing test that belongs to no obligation | **Decided by the user, 2026-12-23:** shown as a warning; READY / NOT READY comes only from the obligations' own tests, as PR assurance treats the team's own tests today. Suggested suites go into the plan and run only after the Author approves it. | Any failure makes the result NOT READY (not chosen) |
| D22 | Suggested policies | **Decided by the user, 2026-12-23.** For each INDETERMINATE obligation the Policy Analyst writes a suggested policy with its reasons. It is labelled `SUGGESTED-<n>`, never a real-looking id. Any suggested severity is shown only, and never feeds the profile rules. Shown to the Author and the Policy Authorities, with copy-ready text in the policies repository's format for the policy owner. A suggestion has no authority (AGENTS.md: model text cannot supply authority, evidence or a disposition). | Author only (not chosen) |
| D23 | A trial run against a suggested policy | **Decided by the user, 2026-12-23: allowed.** The Author may choose it. It goes through the same plan, approval, Qivvera branch and GitHub Actions path. It is labelled trial, gives no READY / NOT READY and never clears INDETERMINATE. A failure is still shown as a finding about the application (D16). Trial results do not carry over when the real policy arrives, because its wording may differ; the tests written for the trial are reused and run again. | Suggest only (not chosen) |
| D24 | One or two agents for writing and fixing tests | **Decided by the user, 2026-12-23: two**, as in mySDET: a Test Writer and a separate Test Fixer, so every fix gets an independent second look ("we can't afford to make mistakes"). Code still checks that a fix never changes expected values (D14), and the Author approves it. | One Test Engineer agent with two jobs (not chosen) |
| D25 | Bring the Test Coverage Analyst back for part 2? | **Decided by the user, 2026-12-23: yes, for part 2 only.** After the freeze it finds each obligation's existing Xray test cases and scripts and says covered, needs an update or missing. It never sees obligations while they are written, so P-36 still holds. | Code-only matching by direct links (not chosen: tests that are not linked would be marked missing by mistake) |
| D26 | When does part 2 start? | **Decided by the user, 2026-12-23: by hand.** The Author gets the existing "set frozen" notice (`backend/server/evaluation/freeze.mjs`), checks everything, then clicks Start verification. | Automatically right after the freeze (not chosen) |
| D27 | How do the Test Writer and Test Fixer ask the Author a question? | **Decided by the user, 2026-12-27: human in the loop, inside the run.** The agent pauses, shows the question, waits for the Author's answer and carries on from where it stopped, as myGenie does. The `test-generation` and `test-repair` specs must say where the paused run is saved. It goes through the Node backend (P-32), carries its tenant, holds no AI key or GitHub token (they are sent again when it resumes), and does not time out while it waits for a person. | The agent finishes, lists its questions and runs again after the answers (not chosen) |
| D28 | A repair too big for one test file (for example a renamed helper that breaks many tests): who makes it? | **Decided by the user, 2026-12-27: the Test Fixer makes every repair**, whatever its size. The Test Writer's work still gets an independent second look (D24). | Big repairs go back to the Test Writer, as mySDET sends them to myGenie (not chosen) |
| D29 | Which tests may the Test Fixer repair? | **Decided by the user, 2026-12-27: only tests in the approved plan** (new, or marked needs update). Any other failing test, including the team's older ones, is reported and never changed. | Any failing test, with approval each time (not chosen) |
| D30 | A test and its obligation disagree: who finds it, and who decides? | **Decided by the user, 2026-12-28:** as in myGenie. The agent identifies the conflict, a person clarifies which one to follow, and the work changes accordingly. Details: [SPEC-disposition.md](SPEC-disposition.md). | An Author raises it and a second person confirms (dropped) |
| D31 | Who runs the tests, if not GitHub Actions? | **The architect and the user, 2026-12-28:** Qivvera's own execution worker, in temporary containers, with an Execution Agent like myVega that works out how an application starts. One clone of the test repository is kept; the development repository is downloaded for one run and deleted. Docker on our own computer for our demo repositories, AWS Fargate later. Details: [SPEC-execution-worker.md](SPEC-execution-worker.md). | GitHub Actions in the customer's or in Qivvera's own GitHub account |
| D32 | "Check again" reads newer policies. What if a new policy asks for something no frozen obligation covers? | **Decided by the user, 2026-12-28:** a full evaluation, only when a new or changed policy applies to this change. Code lists every policy that was added or changed. Each one without a matching obligation is shown to the Author, with the agent's opinion, and the Author must say "doesn't apply to this change" or "it applies". If one applies, the obligations get a new version to review and freeze. Details: [SPEC-set-revision.md](SPEC-set-revision.md). | A full evaluation at every "Check again" |

## Deferred

| Item | Why |
|---|---|
| myClara discovery loop for INDETERMINATE (Requirements RAG, digging deeper, suggested solutions, policy authority, run again) | Needs the result path working first |
| Requirements RAG gathering evidence on NOT READY | Same |
| myNova (UI flows and locators), myNexa (test data) | V1 is API tests (D15) |
| Uploading a test-case file | The user, 2026-12-23: Xray is the only test-case source for now (D10) |
| Live push of run progress | Polling, as in part 1 |
| **AWS Fargate for test runs** (needed before the first real customer) | D31 starts with Docker on our own computer, which is not a safe wall around strangers' code. Fargate gives each run its own small virtual machine. |

## Specs

One spec per module, `SPEC-<module id>.md` in this folder. "Draft" means waiting for the user's approval.

| Module | Spec | State |
|---|---|---|
| policy-mapping | [SPEC-policy-mapping.md](SPEC-policy-mapping.md) | Built |
| test-sources | [SPEC-test-sources.md](SPEC-test-sources.md) | Built, spec not reviewed |
| test-coverage | [SPEC-test-coverage.md](SPEC-test-coverage.md) | Built, spec not reviewed, fixes open |
| verification-plan | [SPEC-verification-plan.md](SPEC-verification-plan.md) | Approved and built; not yet run on real data |
| test-execution | [SPEC-test-execution.md](SPEC-test-execution.md) | Approved and built; the first real run is open |
| execution-worker (part of test-execution) | [SPEC-execution-worker.md](SPEC-execution-worker.md) | Approved, being built |
| disposition | [SPEC-disposition.md](SPEC-disposition.md) | Approved and built; conflicts between a test and its obligation (D30) are built too; not yet run on real data |
| set-revision | [SPEC-set-revision.md](SPEC-set-revision.md) | Draft, needs the architect |
| agent-questions | [SPEC-agent-questions.md](SPEC-agent-questions.md) | Draft |
| test-generation | [SPEC-test-generation.md](SPEC-test-generation.md) | Draft |
| test-repair | [SPEC-test-repair.md](SPEC-test-repair.md) | Draft |
| test-publishing | [SPEC-test-publishing.md](SPEC-test-publishing.md) | Draft |
| discovery | [SPEC-discovery.md](SPEC-discovery.md) | Deferred outline |
