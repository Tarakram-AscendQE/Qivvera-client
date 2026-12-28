# Qivvera design system

Qivvera is an **Operate** surface: Authors, Policy Authorities and Viewers come to finish a task
(propose, review, plan, check, fix) and to see where a change stands. Clarity and honest status beat
decoration. The approved mockups for this system: https://claude.ai/artifact/Tv2Sd4imQhq7LAYNGRcUVz

Styles live in `frontend/static/theme.css`, loaded after the legacy sheets (`app.css`, `workflow.css`,
`assurance.css`, `resolution.css`). New components belong in `theme.css`; legacy sheets shrink over time.

## Product rules the UI must keep (AGENTS.md)

- Accepting a requirement is never shown as proof. Only a **current, completed** assessment shows
  Ready / Not ready / Can't decide yet, always for the exact commit.
- A failed result stays red; a later pass on the same commit never hides it.
- A fix needs a new revision, a fresh check and an independent verifier — the fix path says so.
- These rules are stated once per screen where they matter ("How Qivvera decides" links to the guide),
  not repeated as banners and footers.

## Tokens

| Token | Value | Use |
|---|---|---|
| `--ink` / `--ink-2` | `#0f172a` / `#334155` | Text, secondary text |
| `--muted` / `--faint` | `#526075` / `#64748b` | Meta text (≥4.5:1 on white) |
| `--paper` / `--white` | `#f6f8fa` / `#fff` | Page / surfaces |
| `--line` / `--line-soft` | `#e2e8f0` / `#eef2f6` | Borders, row dividers |
| `--navy` | `#0f2347` | Sidebar, selected filter chip (a navy leaning toward the logo's blue) |
| `--brand` / `--brand-strong` / `--brand-soft` | `#2449d8` / `#1a38ad` / `#e9eefc` | Brand, primary action, done steps, links: the wordmark's blue accent. `--teal*` is the legacy name, now an alias |
| `--brand-wash` | `#f4f6fd` | The lightest brand fill: the Application summary cards' resting background |
| `--radius` / `--radius-sm` | 12px / 8px | Surfaces / controls |
| `--shadow` | 1px+4px soft, offset | Surface lift |

**Status tones** (same five everywhere: pills, step bars, banners). Each differs in lightness, so
status still reads without colour:

| Class | Meaning | Background / text |
|---|---|---|
| `tone-ready` | Ready | `#dcfce7` / `#14532d` |
| `tone-not-ready` | Not ready (failed) | `#fee2e2` / `#991b1b` |
| `tone-waiting`, `tone-gap` | Waiting on someone / can't decide / re-check | `#fef3c7` / `#854d0e` |
| `tone-active` | Check queued or running | `#dbeafe` / `#1e40af` |
| `tone-draft` | Draft, nothing yet, in progress | `#f1f5f9` / `#334155` |

**Dark theme** (`html.dark`, the "Dark theme" section at the end of `theme.css`). The same tokens with new values;
new styles should use tokens so they follow both themes. Every text pair is at least 5:1.

| Token | Dark value | Note |
|---|---|---|
| `--ink` / `--ink-2` | `#e3e8f0` / `#c7cedb` | Pale slate text |
| `--muted` / `--faint` | `#9aaac1` / `#8e9fb7` | ≥6:1 on cards |
| `--paper` / `--white` | `#0e1522` / `#161e2c` | Page / cards: cards stand above the page |
| `--line` / `--line-soft` | `#364a63` / `#262e3d` | Borders, dividers |
| `--brand` / `--brand-strong` / `--brand-soft` | `#7ba1fc` / `#a1bdfc` / `#1d2c51` | Lightened so links and rings read on navy |
| `--brand-wash` | `#18223a` | Summary cards' resting fill on navy |
| `--brand-fill` / `--brand-fill-strong` | `#2449d8` / `#3a64e4` | Dark only: brand fills that carry white text (primary button, avatar, current page, selected chip) |
| Status tones | dark tint / light text | ready `#14361d`/`#96e7a7`, not ready `#4d1c1a`/`#fdb5b2`, waiting `#422b06`/`#f5cf7d`, active `#1c2f53`/`#add1fe`, draft `#232933`/`#c7cedb` |

The sidebar keeps its navy in both themes. Sign-in keeps its light design (it restores the light tokens), and the
theme toggle's sky, sun and moon use fixed colours so they look the same in both themes. Colours that older rules write
as values rather than tokens get generated dark equivalents, kept below the hand-written dark rules.

## Type

Inter (variable, self-hosted `frontend/static/inter.woff2`, SIL OFL — `INTER-LICENSE.txt`); the strict
CSP allows no font CDN. Base 15px / 1.55. Page title 30px bold, −0.025em. Section titles 13px
semibold muted. No eyebrow labels above headings. Tabular numerals in tables and counts.
Monospace only for commits and digests.

## Layout and components

- **Frame**: 248px navy sidebar in three groups (Work · Connect · Help), one distinct stroke icon per
  item; top bar with the breadcrumb, then (`app/TopbarParts.tsx`; no search field) "How Qivvera decides" with an
  info icon, a bell linking to Notifications (dynamic flow only) with the unread
  count in text ("9+" from ten; the link's name says the real number, `app/NotificationBell.tsx`; the badge pops in and the
  bell rings once when the count rises, both stopped by reduced motion; asked on load, page change, tab focus and after
  "Mark read", never on a timer), and the account button (brand avatar, email, roles, chevron) opening a menu: "Signed in as …", Theme
  (Light/Dark, remembered under `qivvera-theme`) and Sign out. Switching the theme spreads the new one as a wave: a
  view transition reveals it in a circle growing from the top-right corner over 0.75s (`transitionTheme` in
  `shared/theme/stored-theme.ts`, the "Theme wave" keyframes in `theme.css`, CSS only); instant with reduced motion or in
  a browser without view transitions. Under 1120px the guide keeps its icon only; on phones
  the account shows its avatar only and the guide is left to the sidebar. Below 900px the sidebar is a
  drawer behind a 44px menu button. The sidebar opens with a brand row as tall as the top bar (64px, 60px on
  phones) whose hairline continues the top bar's border: the wordmark straight on the navy in white (no plate),
  linking to the Workspace, its left edge on the nav icons' line, and the collapse button (34px quiet square, a
  panel icon whose chevron points the way the sidebar will move) at the far end. On desktop the sidebar collapses to a
  72px icon rail and opens again, remembered under `qivvera-sidebar`: the wordmark is cropped to its Q with the button
  under it, group names give way to hairlines, each link keeps its name for assistive technology and shows it as a
  tooltip, the release line hides. Phones keep the drawer (always full width, no collapse button). The theme is chosen
  in the account menu. Nav items
  are 40px, 15px/550, active `#1f3a78`; labels and the release line use the navy-tinted `#7f8fc0` (4.8:1). Sidebar
  focus is a 2px cyan `#5fd4ff` ring, since the brand blue does not show on navy.
- **Sign-in** (`app/SignInPage.tsx`, `app/SignInStory.tsx`, the "Sign-in" section of `theme.css`): two columns,
  one under 900px. Left, the brand side on deep navy: the wordmark, the headline with
  "green pipeline." struck through in amber, the lede, a sample change card whose four requirements are checked
  one by one, and the workflow line (change → obligations → evidence → gaps → disposition)
  lit in step; behind it an evidence network on a canvas that brightens around the pointer. The card, the line and
  the canvas are decoration (aria-hidden). Right, the form card with a blue light orbiting its border: floating
  labels, a green tick on a valid email, an eye toggle for the password, a Caps Lock hint, and the "Open
  workspace" button, then the access and password note (no release announcement). All motion is CSS (or canvas
  pixels), never inline styles; reduced motion shows the finished state. The page fits the window without
  scrolling, and side by side it always shows everything (headline, lede, sample card, workflow line): spacing and
  the headline scale with the window's height, and windows under 760px tall (a laptop with its browser bars) get a
  compact story with tighter rows and smaller workflow nodes. In one column (under 900px wide) the brand is a header
  without the sample card; the workflow line sits under the headline (nodes only on phones) and takes the place of
  the lede under 860px tall; on phones the line goes under 700px tall, then the welcome line, the headline under
  600px, and under 480px the form stands alone. Checked from 1920×1080 down to 320×568 (including 1366×614 and
  1280×540) and phones on their side. Nothing is clipped, so it still scrolls at high zoom.
- **Home ("Your turn")** (redesign 2026-12, from the workspace prototype; `workspace/OverviewPage.tsx`, the cards in
  `RegistryPages.tsx`, styles in the "Workspace home" section of `theme.css`). Existing tokens only, so dark follows.
  - *Hero*: a greeting for the hour ("Good afternoon", muted), "Your turn", and one line counting the changes waiting
    for the signed-in roles and their applications, counts in bold ("**4 changes** are waiting for you across
    **3 applications**."; the old empty-state sentences when none). Primary "Register application" with a plus icon.
  - *Summary cards* (four across; two under 1100px; on phones two across without notes): Total applications, With
    changes, Archived, No Policy Authority. Each: an icon tile, the server's count (`applicationSummary`) at 34px with
    its unit ("registered", "of 9", "hidden from lists", "need an owner"), an SVG meter of its share of all
    applications (widths are attributes: no inline styles under the CSP; it grows in once), and a note (Total's is a
    legend: N active · N archived). Each is a filter button named in full for assistive technology ("Applications
    with no Policy Authority: 7"); brand wash with a 1px brand border, hover lifts 2px, pressed is brand-soft with a
    ring. No Policy Authority, when above zero, takes the waiting tone (amber border, wash and count, "Show which
    ones →"). A card without a count is disabled and says why.
  - *Applications*: the title (no count) with a "Filter by name" field beside it, and at the far end a view switch
    (All · Needs attention · Nothing waiting, each with a count, `aria-pressed`); stacked on phones. The switch and the summary cards share one filter, so
    choosing either replaces the other; a summary-card filter is said in words ("Showing 2 archived applications.",
    a polite live region) beside Clear filter. "Needs attention" means at least one active change (recorded, not yet
    Ready). Cards fill columns of at least 260px. Each card: a two-letter tile (brand-soft), the name (the whole card
    links to the application), its description or, for an Author, "Add a description" (opens the edit form) else "No
    description yet.", and the ⋯ menu; chips for the status (dot + Not ready / Ready / In progress / No changes /
    Archived) and, with per-application roles, Policy Authority set (Ready tone) or No Policy Authority (waiting
    tone); at the foot "You have 1 active change." / "You have N active changes awaiting attention." in a brand-soft
    band with an arrow, or "Nothing waiting right now." on paper; then the change count and the source (GitHub
    connected / Source not connected / Archived date). After the cards, for Authors in the default view on the last
    page, a dashed "Register application" tile. Eight a page past eight (`shared/pagination`); a new filter or name
    starts on page one. There is no separate Applications page; `#/applications` opens the Workspace.
  - *Recent activity*: a rail (380px; 340px up to 1440px wide; below the applications under 1120px) that stays in view
    while the list scrolls. A timeline grouped by day (Today, Yesterday, then the date): each entry has a mark on the
    rail (plus in the Ready tone for things added, a list mark in brand otherwise), its label and time, the text clamped to
    three lines (an endpoint it opens with, such as "GET /api/payments/:id", is left out), and who did it ("Qivvera agents"
    for agent drafts). "Full log →" opens the activity log.
  - One entrance on first paint (hero, cards, applications and activity rise in a short stagger); none with reduced
    motion.
- **Register Application** (`registration/RegistrationPage.tsx`, `RegIcons.tsx`, the "Register and Edit application" section at the
  end of `theme.css`): one form, not a wizard, so every field stays mounted and every secret stays in its password input. A title,
  one line, and three trust chips (read-only access · stored encrypted, never shown again · checked before saving). Then section
  cards (Application · Repositories · Jira Cloud · Xray Cloud · OpenRouter · Processing consent), each with an icon badge, a hint
  and a status chip: To do / Ready to check (from the required fields' validity, as booleans only) → Checked / Needs attention /
  Check again (from the access check). Repositories is one card with three sub-blocks, each with its own chip. Fields sit two
  across when the column is 620px wide or more (a container query), and one across below that. Secret fields carry a quiet lock.
  Xray (optional) and the Jira issue-type mapping start collapsed with their defaults named; a block opens when a row jumps to it,
  when a field inside it is reported invalid, or when it already holds saved values. From 1240px a sticky "Review and register"
  card sits on the right (under the form on narrower screens): a progress bar ("4 of 6 required sections filled in"), one row per
  integration (its name jumps to the section and focuses its heading; Passed / Failed / Not connected and the server's message), then
  Check access and Register Application. The statuses in the sections use different words from the check results, so each word
  appears once. Motion only follows state: colour and border changes of 150–250ms, a 200ms fade when a block opens or a result
  arrives, a quiet pulse on the "Checking" pills while a check runs, and one 0.8s ring when Register Application becomes
  available. All of it is off under reduced motion. No reveal-password control, by design.
- **Edit application** (`registration/EditApplicationPage.tsx`, from the card's ⋯ menu, Authors only, not on archived
  applications): the registration form's sections (`ApplicationFields`, the same cards, stacked in one column up to 920px with no side card) filled in with the saved
  details; saved connections show a Connected chip. Token and key fields start empty with "Leave empty to keep the saved …";
  the kept API description and Xray key are named in a brand-soft note. One "Save changes" button checks and saves only what changed; check results list under it.
- **Capture new change** (`registration/CapturePage.tsx`, with `CaptureJira.tsx`, `CaptureForm.tsx`, `capture-model.ts`, the
  "Capture new change" section at the end of `theme.css`): a back link to the application, then two tabs as a segmented
  control (From Jira · Form; arrow keys, Home and End move between them, only the selected tab is in the Tab order).
  From Jira, from 1000px up: the search and its results on the left, the preview of the chosen issue on the right,
  sticky, its body scrolling and its Cancel / Create buttons pinned when the issue is long. Under 1000px they stack, and
  opening a preview moves focus to its heading and scrolls it into view; Cancel returns focus to the issue. Before a
  search the left card explains the three steps (find · check the preview · create); while searching it shows a skeleton;
  results say where they came from in a note under the heading: a "From the index" pill with "Index updated 3 hours ago",
  "Matched by words and meaning" when meaning was used, "Preview reads the issue live from Jira" and a "Search Jira
  directly" link button (hidden once Jira answered); a "Live from Jira" pill says why Jira answered when the index could
  not (never when Jira was asked for). The submit button is "Search", not "Search Jira", because the index answers first;
  a result is one whole-row button (type icon, key, two-line summary, status pill, "Updated 3 days ago") named
  "Preview KEY", with the chosen issue marked. The live result count is announced in a polite status line. The list says
  "Best match first" for the index or "Most recently updated first" for Jira (the order the server asks Jira for) and, at
  20 results, that more may exist.
  One request runs at a time. The Form tab is two cards (What is changing · Optional details) with character counters.
  Creating the change (either tab) opens the change, which opens on choosing its pull request (below).
  The page keeps one `role="alert"` for errors. It never states a Jira key that may not exist in a customer's Jira.
- **Change page**: header, step bar, then the assessment and next-step cards. The main section opens on
  "Pull requests" (when PR assurance is on and the application is connected to GitHub): the application's
  imported pull requests as PR assurance cards on the page background, three across (two under 1500px, one on
  phones), the revision's own commit marked. The header's Pull requests button (pressed while shown) returns to
  them and reads them again. In the dynamic flow the header has neither Run assurance nor (with PR assurance on) a Pull
  requests button: a change without a pull request opens on the chooser, and one with it shows it in the hero. Without
  PR assurance the dynamic flow keeps a primary Pull requests link to the separate pull-request page.
  "Acceptance is not verification" and "Review boundary" sit side by side at the foot of every section.
- **Changes page**: filter chips (All, Needs my action, In progress, Ready, Not ready) with counts, then one
  section per application in workspace order, built like the application page's Changes section: the
  application name (a link to it) as the heading with a count, the "N changes are waiting for you" band, and
  the change rows one below another (yours first; step tracker, status pill, whose turn). A change whose
  application is not in the workspace list goes under "Other changes"; a filter hides sections it empties.
  There is no "+ New change" button here: a change starts from its application's page, and an empty list points to the Workspace.
- **Change page**: a step tracker (Describe → Requirements → Plan & check → Result → Resolutions) where
  each step is a button named after its section, status text beside it; Records (Revisions, History) at
  the end; this is the older flow only. In the dynamic flow (`obligationWorkflow`) there is no step card: the pull
  request hero, then the requirements. A change with no pull request yet (no commit on any revision:
  `change/pull-gate.ts`, PR assurance on) opens instead on the header's **Pull requests** view as a chooser
  (`PullsTab.tsx` WorkflowPulls, the "Choose the pull request" section of `theme.css`): "Choose the pull request for
  this change", the repository and the one-pull-request rule, "N available · N used by other changes", and Refresh. One full-width row per pull request (not a card grid): a PR mark tile, "#7 title" (two lines at most),
  author · branch · commit, the status, and the action. The change's own pull request leads (brand border and wash,
  filled mark, Open / Open evaluation); free ones follow with a primary **Select** (Authors only; it keeps the page:
  `ShellState.selectedPull`, cleared on leaving the change) and a brand-wash hover; the chosen row turns brand and its
  button reads Selected (pressed). The hero then shows the chosen pull request (#, "Selected for this change", title,
  author · branch · commit, Open on GitHub, Choose another pull request) and, below a hairline in the same card, the
  existing evaluation start (`EvaluatePanel` from `registration/ChangePullPage.tsx`: commit, the consent checkbox,
  Start evaluation disabled until consent, its errors), which starts the evaluation for this change and opens it. When
  this change's evaluation of its pull request was cancelled, failed or interrupted at the current commit, the hero's
  pill reads "Evaluation cancelled" (or "Evaluation failed") and, instead of Open pull request, a line says the restart
  reuses the consent the person gave for the model, then a primary **Restart evaluation** (the same start request,
  `useStartEvaluation`) and View the cancelled evaluation; when the consent was someone else's, the model changed or the
  stopped evaluation already published requirements, Open pull request asks again. Under "In use by other changes", quieter
  rows (no shadow, grey mark) say "Used by another change", which change and its status, with View, never Select. Once
  the change has its pull request a notice says so and no other row offers Select. Rows settle in once, in order. Under
  1100px the status moves under the title; on phones the action is full width. The hero then says "Choose it from the open
  pull requests below."; on any other section its Choose a pull request button opens this view. Then the selected section (no assessment banner or "What to do next" card: the step bar carries the status;
  only when the assessment details cannot be read does a warning line say no readiness claim can be made, with
  Reload). In the dynamic flow the requirements section waits for the evaluation: it is drawn once this change's pull
  request awaits review or is frozen, or when the revision already holds obligations (`requirementsShown`). Requirements is an accordion, closed by default: its head (a chevron + "What needs to be established?" as
  the toggle, the counts, Draft from source, and Add obligation outside the dynamic flow, where obligations come only from the evaluation) stays in view, and the list stays open across the redraws
  after each decision until closed or the person leaves the change (`ShellState.obligationsOpen`).
- **Not ready**: the Result section adds "How to get to Ready" (track fix → corrected commit → re-check →
  independent verification).
- **Theme toggle** (`shared/theme/SunMoonThemeToggle.tsx`, the "Theme toggle" section of `theme.css`): a round
  button whose moon sets and sun rises along one arc. Night sky is the sidebar navy (`--navy` → `--navy-3`), day sky
  the brand blue fading to `--brand-soft`, the moon `--wait-bg` cream and the sun `--wait-strong` amber. It sets the
  `dark` class on `<html>` and remembers it under `qivvera-theme`, which `shared/theme/stored-theme.ts` reads at
  start-up so a reload does not flash light. It is no longer drawn (the account menu's Theme item switches the theme);
  the component stays in `shared/theme/` unused.
- Stage logic is in `frontend/src/workspace/stage.ts` (lists) and `steps()` in
  `frontend/src/change/ChangePage.tsx` (change page). Both derive state only from recorded data.
- Evaluation page (`registration/EvaluationPage.tsx`, `AgentPipeline.tsx`; theme.css "Evaluation page", classes `ev-*`):
  a light header card (progress ring of finished steps, "Evaluating / Evaluation of pull request #N", the status pill,
  the short commit as a copy button with the full hash in its name, started time, who, model; Cancel evaluation, or Run
  again after a stop, which opens the change's Restart), then a dark stage in both themes: a gradient progress bar,
  "Evaluation progress" with a Live / Finished / Stopped pill and "Usually 2–3 minutes" (then the real finished time; no
  estimate), the steps as a flow of HTML nodes in seven columns with the parallel lenses stacked (edges are SVG measured
  from the nodes; a beam runs round a working node; flowing edges carry a comet), each step in its own colour family
  (`.k-*`) beside its name; "now" chips and sentence; the activity log (time, step, message; a node click filters it) and
  four totals (Steps, Lookups, Obligations found once known, Elapsed). Once obligations exist a result card shows how
  many, the statements behind them by source (bar and legend) and Review N obligations (or, once frozen, the reviewed
  obligations and the frozen set): the page's only way into the review, with no "What happens next" card under it. Step times are the recorded ones;
  nothing on the page is simulated. Under 1240px the flow stacks top to bottom with the lenses two by two. The flow
  ends `validate → Raise ideas → Check the ideas → publish`; a switched-off step says "Switched off", a failed one
  "Failed · attempt N · run continued" with a dashed outline, and neither is drawn as an error of the whole run.
- Speculated obligations (`registration/SpeculationSection.tsx`, `SpeculatedBasis.tsx`; theme.css `.sp-*`): ideas the agents
  could not back with evidence. They are **opinion, never evidence**, so every mark is neutral or dashed and never the green
  of "Accepted": a dashed panel on the review page ("Agent-Speculated Obligations", an h2) with one card per kept idea, a
  grey "No evidence" pill, the label "AI opinion. Not evidence. Not checked against any source.", the Critic's four answers
  as a definition list, and two folds (why it was raised; what submitting it would create) that are `inert` while closed.
  Submit and Dismiss open an inline form under the card: the textarea takes focus, a 10-character meter (blue, not green)
  and hint, Cancel returns focus to the button that opened it, a refusal is a `role="alert"`, and the other cards' buttons
  are disabled while one request runs. The button names carry the idea ("Submit to Policy Authority: <title>"), because
  several cards share the same words. After a submit the new obligation is selected in the list; after a dismissal focus
  goes to the next kept idea (else the section heading). In the list a speculated obligation is hatched, marked
  "Speculated" (aria-hidden; its accessible name says ", speculated, no evidence"), with a "Speculated N" filter chip that
  appears only when there are some. Its detail replaces the Facts panel with the Critic's words and the Author's note
  (name and time), and the decision panel warns above Accept, tied to it with `aria-describedby`. The frozen page tags it
  "Speculated" and "No evidence", folds "What it rested on: no evidence", and says how many kept ideas were never
  triaged. Motion is a short fade-in; `prefers-reduced-motion` turns it off.
- Obligation quality (`registration/QualityCard.tsx`, `StrengthBadge.tsx`; theme.css `.ql-*`): a card between the review summary and the freeze panel. It is
  counts and lists only: **no score, no percentage, no pass/fail colour**. It is a region with an h2; the one-line summary and the standing note ("Measured
  against what the agents found. It does not show that nothing was missed.") are always visible, and the measures sit behind a button with `aria-expanded` (the folded
  part is `inert`). The measures are a definition list (evidence, requirements covered, what the checks caught, review progress, speculation, change coverage,
  still open), each with the list behind it; a zero denominator shows "—" and why, and the speculation states (done, off, failed, not in this evaluation, the Critic dropped
  all) read differently. All model-written strings are text. Strength is words, never colour alone: "Evidence: strong / weak / none" in the list and the detail (with one
  sentence saying what it means); a speculated obligation keeps its own "Speculated · No evidence" marking and gets no second badge. "Before you freeze" is an advisory
  line in the freeze panel (uncovered requirements, open conflicts and questions); the freeze rules are unchanged. The frozen page shows the stored card headed
  "as it stood when frozen", open, and says "This set was frozen before the quality card existed." when a set has none.
  Change coverage reads "named by an obligation" with the unnamed items listed (kind and name, as text), or "Not recorded for this evaluation" when the Writer was not asked.
  In the detail, an obligation that names changed items lists them under "Changes it names" with one line saying only the names were checked, and an agent-proposed
  obligation shows "The model's own estimate: 0.80. It is not evidence and is not counted anywhere." as plain muted text: no bar, no colour, no total.
- Verification of a frozen set (`registration/Verification*.tsx`, `PolicyLinkParts.tsx`; theme.css `.vf-*`): a panel on
  the frozen set page. Three steps (`ol`, not clickable: Read the policies, Author confirms the links, Result; the step
  reached has `aria-current="step"`, a stop is red with "!" and never a tick), then one banner holding the `role="status"`
  sentence and what to do next. A running round shows an indeterminate bar only: the API reports no sub-steps, so none are
  drawn. Each obligation sits beside the policy's own words (stacked under 680px of panel width), joined by a wire: dashed
  while undecided, drawn solid on Confirm, broken off on Remove. Confirm and Remove are real radios drawn as one segmented
  control, with a mark as well as colour. Cards are grouped by whether a link was proposed and never move while deciding.
  A bar sticks to the window's foot with "N of M decided", one cell per link, what will stop the round, **Next to decide**
  (scrolls and moves focus; it decides nothing) and Submit; `scroll-margin` keeps the focused control clear of it, and in a
  window under 520px tall the bar stays in the page instead. A
  finished round lists obligations without a policy first. A suggestion shows its rule and Copy text; its reasons and file
  text are folded. There is no bulk confirm except "Confirm all unchanged". Motion is CSS only, every base style is the
  finished state, `prefers-reduced-motion` turns it off, and forced colours outline the chosen answer.
- The result of a frozen set (`registration/Result*.tsx`; `.rs-*`): below the test runs, in the same banner and card style. The
  answer (READY, NOT READY, INDETERMINATE) and its reason are one `role="status"` sentence. Obligations that stand in the way come
  first, each with its state, what found it and one "What to do" line; those that hold are folded. Out of date is said first and is
  never green; a failed result stays red. Earlier runs and results share `EarlierRecord.tsx`: read once, when opened.

## States

Every control has hover, focus-visible (2px brand-blue ring), disabled (grey, with a title saying why where
the reason is not visible). Empty states say what happens next and who does it. Motion: 150ms colour
transitions and the 250ms drawer slide; `prefers-reduced-motion` turns them off.
