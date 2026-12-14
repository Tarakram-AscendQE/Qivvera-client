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
  item; top bar with breadcrumb, "How Qivvera decides", identity, sign out. Below 900px the sidebar is a
  drawer behind a 44px menu button. The sidebar opens with a brand row as tall as the top bar (64px, 60px on
  phones) whose hairline continues the top bar's border: the wordmark straight on the navy in white (no plate),
  linking to the Workspace, its left edge on the nav icons' line, and the collapse button (34px quiet square, a
  panel icon whose chevron points the way the sidebar will move) at the far end. On desktop the sidebar collapses to a
  72px icon rail and opens again, remembered under `qivvera-sidebar`: the wordmark is cropped to its Q with the button
  under it, group names give way to hairlines, each link keeps its name for assistive technology and shows it as a
  tooltip, the release line hides. Phones keep the drawer (always full width, no collapse button). The theme toggle
  sits in the top bar at the start of the identity group (34px), before the avatar and Sign out. Nav items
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
- **Home ("Your turn")**: the heading counts the changes waiting for the signed-in roles (from
  `workspace/stage.ts`); they are not listed on this page. Top: "Application summary" as four cards across
  the page (two under 1100px): Total applications, Applications with changes, Archived applications, Applications
  without a Policy Authority. Each shows the server's count (`applicationSummary`), large, and is a button that
  filters the Applications below. Each sits on the brand wash (`--brand-wash`, #f4f6fd) with a 1px brand border; hover
  lifts its shadow; the pressed card deepens to the brand-soft tint with a 2px brand ring, the head of Applications
  says what is shown ("Showing 2 archived applications.", a polite live region) beside Clear filter, and clicking
  the pressed card again also clears. With no filter, Applications lists the active applications. A card with no
  count (no per-application roles) is disabled and says why. Below, two columns: "Applications" (the registered
  applications as cards three across; each card's top-right pill is its status from its changes: Not ready if any
  failed its check, Ready once all passed, In progress otherwise, No changes, or Archived) and
  "Recent activity" as a 360px rail on the right, its card running down to the foot of the Applications grid and
  its top level with the cards (both column heads one height), reasons clamped to three lines (full text in the
  activity log).
  A card whose application has active changes (recorded and not yet Ready, for every role) carries one brand-soft
  line above its meta row with a brand dot: "You have 1 active change." or "You have N active changes awaiting
  attention." No change titles, pills or action links on the card: the changes are on the application's page.
  Cards with none, and archived cards, show no line; the meta row stays at each card's foot. Past six
  applications the list is paged, six a page (`shared/pagination`): under the grid, "Showing 1–6 of 8 applications"
  on the left and Previous · page numbers · Next on the right (the current page filled with the brand colour,
  aria-current; centred under the range on phones). A new filter starts on page one. The grid
  drops to two across under 1500px; under 1100px the rail moves below and phones get one card per row. There is
  no separate Applications page; `#/applications` opens the Workspace, and an application's page links back.
- **Register application** (`registration/RegistrationPage.tsx`, `RegIcons.tsx`, the "Register and Edit application" section at the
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
  Check access and Register application. The statuses in the sections use different words from the check results, so each word
  appears once. Motion only follows state: colour and border changes of 150–250ms, a 200ms fade when a block opens or a result
  arrives, a quiet pulse on the "Checking" pills while a check runs, and one 0.8s ring when Register application becomes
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
  The page keeps one `role="alert"` for errors. It never states a Jira key that may not exist in a customer's Jira.
- **Change page**: header, step bar, then the assessment and next-step cards. The main section opens on
  "Pull requests" (when PR assurance is on and the application is connected to GitHub): the application's
  imported pull requests as PR assurance cards on the page background, three across (two under 1500px, one on
  phones), the revision's own commit marked. The header's Pull requests button (pressed while shown) returns to
  them and reads them again. In the dynamic flow it is the header's primary button, last in the row where Run
  assurance stands in the older flow (Run assurance is hidden there, and PR assurance leaves the sidebar); pressed,
  it stays solid blue; the Requirements step opens the requirements list in the same place.
  "Acceptance is not verification" and "Review boundary" sit side by side at the foot of every section.
- **Changes page**: filter chips (All, Needs my action, In progress, Ready, Not ready) with counts, then one
  section per application in workspace order, built like the application page's Changes section: the
  application name (a link to it) as the heading with a count, the "N changes are waiting for you" band, and
  the change rows one below another (yours first; step tracker, status pill, whose turn). A change whose
  application is not in the workspace list goes under "Other changes"; a filter hides sections it empties.
- **Change page**: a step tracker (Describe → Requirements → Plan & check → Result → Resolutions) where
  each step is a button named after its section, status text beside it; Records (Revisions, History) at
  the end. Then the assessment banner and "What to do next", then the selected section.
- **Not ready**: the Result section adds "How to get to Ready" (track fix → corrected commit → re-check →
  independent verification).
- **Theme toggle** (`shared/theme/SunMoonThemeToggle.tsx`, the "Theme toggle" section of `theme.css`): a round
  button whose moon sets and sun rises along one arc. Night sky is the sidebar navy (`--navy` → `--navy-3`), day sky
  the brand blue fading to `--brand-soft`, the moon `--wait-bg` cream and the sun `--wait-strong` amber. It sets the
  `dark` class on `<html>` and remembers it under `qivvera-theme`, which `shared/theme/stored-theme.ts` reads at
  start-up so a reload does not flash light. It sits in the top bar, at the start of the identity group (34px).
- Stage logic is in `frontend/src/workspace/stage.ts` (lists) and `steps()` in
  `frontend/src/change/ChangePage.tsx` (change page). Both derive state only from recorded data.

## States

Every control has hover, focus-visible (2px brand-blue ring), disabled (grey, with a title saying why where
the reason is not visible). Empty states say what happens next and who does it. Motion: 150ms colour
transitions and the 250ms drawer slide; `prefers-reduced-motion` turns them off.
