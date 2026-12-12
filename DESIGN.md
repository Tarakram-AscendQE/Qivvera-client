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
  linking to the Workspace, its left edge on the nav icons' line, and the theme toggle at the far end. Nav items
  are 40px, 15px/550, active `#1f3a78`; labels and the release line use the navy-tinted `#7f8fc0` (4.8:1). Sidebar
  focus is a 2px cyan `#5fd4ff` ring, since the brand blue does not show on navy.
- **Sign-in** (`app/SignInPage.tsx`, `app/SignInStory.tsx`, the "Sign-in" section of `theme.css`): two columns,
  one under 900px. Left, the brand side on deep navy: the wordmark, an "Increment" badge, the headline with
  "green pipeline." struck through in amber, the lede, a sample change card whose four requirements are checked
  one by one (hidden under 1100px), and the workflow line (change → obligations → evidence → gaps → disposition)
  lit in step; behind it an evidence network on a canvas that brightens around the pointer. The card, the line and
  the canvas are decoration (aria-hidden). Right, the form card with a blue light orbiting its border: floating
  labels, a green tick on a valid email, an eye toggle for the password, a Caps Lock hint, and the "Open
  workspace" button. All motion is CSS (or canvas pixels), never inline styles; reduced motion shows the finished
  state.
- **Home ("Your turn")**: the changes waiting for the signed-in roles (from `workspace/stage.ts`) are not
  listed apart: each is a notice on its own application's card. Top: "Application summary" as four cards across
  the page (two under 1100px): Total applications, Applications with changes, Archived applications, Applications
  without a Policy Authority. Each shows the server's count (`applicationSummary`), large, and is a button that
  filters the Applications below; the pressed card has a brand-soft tint and a brand ring, the head of Applications
  says what is shown ("Showing 2 archived applications.", a polite live region) beside Clear filter, and clicking
  the pressed card again also clears. With no filter, Applications lists the active applications. A card with no
  count (no per-application roles) is disabled and says why. Below, two columns: "Applications" (the registered
  applications as cards three across; each card's top-right pill is its status from its changes: Not ready if any
  failed its check, Ready once all passed, In progress otherwise, No changes, or Archived) and
  "Recent activity" as a 360px rail on the right, its card running down to the foot of the Applications grid and
  its top level with the cards (both column heads one height), reasons clamped to three lines (full text in the
  activity log).
  A card with waiting changes carries a brand-soft band above its meta row: "N changes waiting for you", then up
  to three changes (title, stage pill, the action in brand colour), each a link to its change page, and "N more on
  <application>" past three. Cards without any keep their design; the meta row stays at each card's foot. Past six
  applications the list is paged, six a page (`shared/pagination`): under the grid, "Showing 1–6 of 8 applications"
  on the left and Previous · page numbers · Next on the right (the current page filled with the brand colour,
  aria-current; centred under the range on phones). A new filter starts on page one. The grid
  drops to two across under 1500px; under 1100px the rail moves below and phones get one card per row. There is
  no separate Applications page; `#/applications` opens the Workspace, and an application's page links back.
- **Change page**: header, step bar, then the assessment and next-step cards. The main section opens on
  "Pull requests" (when PR assurance is on and the application is connected to GitHub): the application's
  imported pull requests as PR assurance cards on the page background, three across (two under 1500px, one on
  phones), the revision's own commit marked. The header's Pull requests button (pressed while shown) returns to
  them and reads them again. In the dynamic flow it is the header's primary button, last in the row where Run
  assurance stands in the older flow (Run assurance is hidden there, and PR assurance leaves the sidebar); pressed,
  it stays solid blue; the Requirements step opens the requirements list in the same place.
  "Acceptance is not verification" and "Review boundary" sit side by side at the foot of every section.
- **Changes table**: filter chips (All, Needs my action, In progress, Ready, Not ready); columns
  Change · Stage (4-segment bar + text) · Status pill · Waiting on.
- **Change page**: a step tracker (Describe → Requirements → Plan & check → Result → Resolutions) where
  each step is a button named after its section, status text beside it; Records (Revisions, History) at
  the end. Then the assessment banner and "What to do next", then the selected section.
- **Not ready**: the Result section adds "How to get to Ready" (track fix → corrected commit → re-check →
  independent verification).
- **Theme toggle** (`shared/theme/SunMoonThemeToggle.tsx`, the "Theme toggle" section of `theme.css`): a round
  button whose moon sets and sun rises along one arc. Night sky is the sidebar navy (`--navy` → `--navy-3`), day sky
  the brand blue fading to `--brand-soft`, the moon `--wait-bg` cream and the sun `--wait-strong` amber. It sets the
  `dark` class on `<html>` and remembers it under `qivvera-theme`, which `shared/theme/stored-theme.ts` reads at
  start-up so a reload does not flash light. It sits at the end of the sidebar's brand row (`.sidebar-head`, 34px, with a pale
  ring so the night sky reads on the navy). Reduced motion switches at once.
- Stage logic is in `frontend/src/workspace/stage.ts` (lists) and `steps()` in
  `frontend/src/change/ChangePage.tsx` (change page). Both derive state only from recorded data.

## States

Every control has hover, focus-visible (2px brand-blue ring), disabled (grey, with a title saying why where
the reason is not visible). Empty states say what happens next and who does it. Motion: 150ms colour
transitions and the 250ms drawer slide; `prefers-reduced-motion` turns them off.
