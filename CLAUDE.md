# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Layout

```
apps/tui/       # the stage TUI (Bun + OpenTUI) — primary product
apps/website/   # marketing + Starlight docs (Astro)
```

Root `package.json` is a thin orchestrator (scripts + husky). Each app has its own
deps and lockfile. Prefer root scripts (`bun start`, `bun run test`) so paths stay
stable; work inside `apps/tui` when editing the product.

The website's terminal screenshots are **generated, never hand-written**:
`apps/website/scripts/mockups` boots the real binary in a seeded fixture repo,
drives keys, and dumps the terminal cells as HTML (committed under
`apps/website/src/generated/mockups/`). A mockup can only show a state the app
actually produced — never edit those fragments, re-capture them.

## Commands

```bash
# from repo root (preferred)
bun install                # root: husky/lint-staged only
bun install --cwd apps/tui # TUI deps (required for start/test/lint)
bun start                  # run the TUI (must be inside a git repository)
bun run dev                # watch mode
bun run lint               # oxlint: lint rules + full type checking (replaces tsc --noEmit)
bun run build              # standalone binary → apps/tui/dist/stage
bun run fmt                # oxfmt --write (fmt:check to verify; config in apps/tui/.oxfmtrc.json)
bun run test               # all tests, sharded across 5 processes;
                           # NOT `bun test --parallel` — its isolate mode
                           # breaks opentui/fff native init (see script)
bun run website:dev        # Astro site
bun run website:build
bun run website:mockups    # re-capture the landing-page terminal screenshots
                           # from the REAL binary, ~70s (needs apps/tui deps);
                           # see apps/website/scripts/mockups/README.md

# equivalent from apps/tui/
bun test                   # bun's builtin runner (sequential)
# git commit runs .husky/pre-commit: lint (incl. type check) + oxfmt on staged files
bun test src/core/patch.test.ts                    # one file (cwd apps/tui)
bun test --test-name-pattern "whole hunk"          # one test by name
```

Tests are real-thing tests, never mocks (all under `apps/tui/`):
- `src/core/*.test.ts` — **golden tests against real git**: throwaway repos under the
  OS temp dir, engine output run through actual `git apply`/`git rebase`, assertions
  on the resulting index/worktree. New patch-engine or rebase behavior needs one.
- `src/ui/keys.test.ts` includes the **table↔handler exhaustiveness test**: every
  binding id must have a handler and vice versa — a typo'd id fails CI. Footer
  truthfulness (dedupe of claimed keys) is also asserted there.
- `src/core/patch.fuzz.test.ts` — a **seeded fuzzer**: random mutations + random
  line selections, applied via real `git apply`, checked against an independently
  computed expectation. If it fails, the seed reproduces it exactly.
- `test/pty/smoke.test.ts` — **true-PTY smoke tests** via terminal-control: the
  compiled binary (built in beforeAll with the `bun run build` flags) in a real
  pseudo-terminal, guarding the shipped artifact — bootstrap, alternate-screen
  lifecycle, crash teardown. Keep this layer thin (process/terminal concerns
  only); note the 0.3.1 quirks documented at the top of the file.
- `test/app.test.tsx` + `test/flows.test.tsx` — **end-to-end TUI tests**: the real `<App>` rendered through
  `@opentui/react/test-utils` against real fixture repos (`test/harness.tsx`), keys
  fed through the real parser, assertions on the captured character frame *and* on
  git's actual state afterwards. New keybindings, footer changes, or flow changes
  need one — these exist precisely so behavior regressions fail in CI instead of
  needing another review pass.

## Architecture

TUI lives under `apps/tui/`. Paths below are relative to that package.

Three layers; the boundary rules matter more than the file list:

- **`src/core`** — everything git. Shells out to the git binary (never a git library)
  through `gitRunner.ts`. Parsers wrap stable plumbing formats (`status
  --porcelain=v2 -z`, `log --format` with `%x1f`/`%x1e`, `for-each-ref`,
  `rev-list --parents`). `patch.ts` is the staging engine; `rebase.ts` plans todo
  lists injected via `GIT_SEQUENCE_EDITOR`; `mutations.ts` holds every write.
- **`src/ui`** — React on `@opentui/react` (JSX intrinsics: `box`, `text`, `span`,
  `scrollbox`, `input`, `textarea`). Three sub-layers:
  - `App.tsx` is the **shell**: it owns state (data, selection, focus, the single
    `ActiveModal` slot, main-pane content), the keyboard dispatch loop, and layout.
  - `controllers/` are the **domains**: `useStagingController`, `useCommitController`,
    `useFileActions`, `useBranchActions`/`useStashActions`, `useHistoryActions`, plus
    the pure `buildMainContent` loader. Each receives the shared `ControllerContext`
    (see `controllers/context.ts` for the full member list — notice/error reporting,
    `runAction`, `conflictInterceptor`, `confirm`, `openModal`/`closeModal`). Most
    return a `BindingHandlers` subset the shell merges; `useCommitController` instead
    exposes open/submit functions the shell wires to `staging.commit`/`global.commit`.
    Cross-domain wiring (`staging.commit`, `files.editHunks`, `log.pick`) lives in the
    shell. New git features go in a controller, not the shell.
  - `panels.ts` is the **panel registry**: every per-panel fact that is data
    (title, jump badge, flexGrow, empty text, selection identity key) plus the
    selection-restore logic. Adding a list panel touches typed sites that each
    fail the build if missed: `PanelId`/`PANEL_ORDER` (keys.ts), `PanelItems` +
    `PANEL_DEFS` (panels.ts), the `panelItems` map + JSX (App.tsx), a row
    renderer (SidePanels), a `buildMainContent` case, and its own key rows if
    it has panel-specific actions.
  - `components/` are **presentation-only** (never import mutations). All modals
    render inside the shared `ModalFrame`. ALL diffs — read views and the
    staging editor (`StagingPane`) — render through `src/hunkdiff`; the staging
    cursor/selection map positionally onto its row stream (see the invariant
    below). The four list panels are thin wrappers (row renderer only) around
    the registry-driven `ListPanel`. `PaneErrorBoundary` (the one class
    component) wraps the sidebar, main slot, and modal group: crashes degrade
    to an inline fallback, `resetKey` retries on content change, and keyboard
    dispatch lives outside every boundary (the modal gate's escape closes a
    crashed commit/input modal). The Footer is unwrapped — it renders the
    error surface itself.
  Modals are one discriminated-union slot (`ActiveModal` in `controllers/context.ts`)
  — two modals at once is unrepresentable, and the keyboard has exactly one gate.
- **`src/hunkdiff`** — the diff renderer, based on hunk v0.17.0 (@059dd13)
  with patch parsing and terminal rendering updates from v0.25.0 (@03f7ea4).
  Source headers record provenance and `// STAGE:` marks local changes where
  maintained. Its tests run in our suite. It sits outside the three-layer rule:
  core/diffs.ts uses its patch parsing, src/ui renders its components.
- **`src/lib`** — pure helpers. The terminal-cell text and color modules
  delegate to the vendored renderer's implementations (single source of width
  and color truth); `src/lib` adds stage's single-line policy (tab expansion)
  on top. Dependency direction is `src/lib → src/hunkdiff`, never the reverse.
- **`src/search`** — the fff boundary (`@ff-labs/fff-bun`, Rust engine via
  bun:ffi; powers the file palette, later live grep). fff is a SEARCH ENGINE
  only: its watcher stays off (App's watcher calls `reindex` on the refresh
  debounce), its libgit2 git status is never read — git truth stays in
  `src/core`. `src/ui` may import it; it imports nothing of ours except
  `src/lib`. Availability is a value: missing dylib / unsupported platform /
  `STAGE_NO_FFF=1` → null clients, features degrade, boot never depends on
  it. **Queries are hard-capped at 1024 chars before FFI** — a ≥5460-char
  needle panics in the native matcher and a Rust panic aborts across the FFI
  boundary, killing the process uncatchably (probed; see fffClient.ts).

## Invariants that span files

- **Every patch-producing git call includes `DIFF_PREFIX_ARGS`** (gitRunner.ts):
  the parsers assume `a/`/`b/` prefixes and unquoted paths. (`--numstat -z` is
  exempt — no prefixes, `-z` already emits literal paths.)
- **A REV that could be a ref NAME goes through `revArgs`** (gitRunner.ts):
  `--` separates revs from PATHS only, so a ref named `--output=<path>` reaches
  git as an OPTION and writes there — on `rebase`, `--exec=<cmd>` and it RUNS.
  `revArgs` refuses a leading-dash ref and puts revs behind `--end-of-options`,
  so anything emitted after them must move ahead (`--follow` did); a rev
  composed into `${base}...${rev}` checks its endpoints with `checkedRev`
  instead. Sha-sourced revs are exempt in principle but cheap to guard, so
  most are. Ref names that AREN'T revs (`tag -d`, `branch -d`) take plain `--`,
  which is what keeps a hostile ref deletable. Enforced by
  `core/hostileRef.test.ts`, which drives a real hostile repo.
- **Every repo mutation goes through `enqueue`** (mutations.ts) — one serialized
  chain, so writes can't race into `index.lock` failures. Reads bypass it.
- **Patch engine directionality** — see the `patch.ts` header: stage = keep-old,
  unstage/discard = keep-new. Selections emitting a mid-hunk `\ No newline` marker
  are rejected (git accepts them but silently corrupts the staged blob).
- **No `%x1f`-style separators near commit-message fields** — messages may contain
  those bytes. Records are NUL-separated, fields newline-separated. Detect git
  outcomes via plumbing (`push --porcelain`, `merge-base --is-ancestor`), never
  stderr prose.
- **Conflict detection reads `.git` marker files** (`readRepoActivity`), never
  stderr text. Sole exception: `isAutostashConflictResult` (App.tsx) — autostash
  reapply conflicts exit 0 with no marker file, so its message is matched, safe
  only because `runGit` pins `LC_ALL=C`.
- **Keyboard**: `KEY_BINDINGS` + `contextChain` (keys.ts) are the single source of
  truth. Each row's `keys: KeySpec[]` is data that compiles to matcher, display,
  footer, and help — never write a matcher closure. New key = one table row + one
  `bindingHandlers` entry. Config overrides (`"keybinding"` in config.json, lazygit
  notation, `<disabled>`) go through `setKeyOverrides` before render:
  all-or-nothing validation, applied to every row sharing the id, curated
  `display` cleared so hints stay truthful. `staging` is deliberately isolated
  (only `conflict` precedes it while an operation is paused); mouse handlers
  honor this via `modeOpenRef`. A focused `/` filter input isolates the
  chain to the `filter` context the same way (printable keys belong to the
  input), and all panel actions operate on the NARROWED lists. Action-bearing
  `onMouseUp` handlers must gate on `paneResizing() || (event.isDragging &&
  selectionDragged(renderer))` (ui/lib/mouseDrag.ts) — drag-select-copy makes
  drag-ends land on rows/backdrops routinely, and the isDragging flag alone
  is true for plain clicks on selectable text; the sidebar divider's drag adds
  a second source of drag-ends, whose mouse-up OpenTUI delivers to the captured
  pane AND to the row under the release point. Shifted letters are `{ char, shift: true }`;
  matchKeySpec keeps them distinct from their plain twins. Modal-local keys
  (confirm y/n, help close) stay fixed matchers by design.
- **Set `language` on every `HunkDiffFile`** (`patchToDiffFiles` does); the
  renderer doesn't infer it. All highlighting — read views and the staging
  editor — happens inside the vendored renderer's async `useHighlightedDiff`
  hook, silently falling back to plain text when the language is unknown.
- **Staging row alignment**: the staging cursor operates on `PatchRow[]`
  (ui/lib/patchLayout.ts), mapped positionally onto `buildStackRows` with
  `collapsed` rows filtered. `stackHunkContent` groups adjacent change blocks
  so stack rendering and search follow Git's order while split rendering
  uses Pierre's similarity-based pairing. Enforced by stagingRowMap.test.ts,
  fuzzer assertions, and a load-time check in ui/lib/stagingView.ts — never
  bypass the guarded mapping.
- **Split row map**: a stack row IS a line; a split row is two, one possibly an
  `empty` filler, and the row is as tall as its TALLER column. The select model
  therefore addresses `(row, side)` and reaches text through
  `sideCell(row, side).textSide` handed to `renderCodeOnlyPlannedRowText` —
  never off `row.type === "stack-line"`. Enforced by
  `src/ui/lib/splitRowMap.test.ts` (geometry ↔ `buildSplitRows` alignment, and
  `sideCell` ↔ rendered text per column, wrapping fixture included). Every new
  diff-row feature now satisfies both layouts.
- **The layout is per FILE, not per pane** (`hunkdiff/ui/diff/fileLayout.ts`):
  a created or deleted file has no counterpart column, so inside a SPLIT pane it
  renders stacked — under an explicit `split` setting too, since the setting asks
  for a comparison there is nothing to make. Separately and at every width, such
  a file takes a SINGLE gutter carrying the side it has: `old` for a deletion,
  which the file-view style's own new-side rule would print as a column of
  blanks (mainContent forces that view on a whole-file deletion). Rows and
  geometry call `resolveFileLayout` themselves — it is idempotent, so passing the
  pane's layout stays safe — but three things must resolve PER FILE on their own:
  column arithmetic (which pane an x lands in: `StreamFile.layout`, or the row's
  own `textSide` in `codeNavClickTarget`; which column a drag copies; whether
  `tab` has anywhere to go), the search→select handoff (a file with only an old
  side must be ADDRESSED on it — its `newAnchor` names line 0 of a `+0,0` hunk
  and resolves no row, so `v` opens wherever the viewport sits), and the
  scroll-follow height of a composer (cards dock only in split). Covered by
  `hunkdiff/ui/diff/fileLayout.test.ts` (rules, gutters, geometry),
  `test/oneSidedDiff.test.tsx` (render, explicit split), `flows.mainsearch`
  (the handoff), `codeNav` (click mapping), `selectionCopy` (a drag crossing both
  shapes) and `review` (the composer).
- **The renderer never drives focus** — `autoFocus: false` (main.tsx) and
  `focusable: false` in `scrollboxChrome` (ui/lib/scroll.ts). OpenTUI
  scrollboxes are focusable by default, and a focused renderable gets its own
  keypress listener BEHIND the app's dispatch (a focused scrollbox scrolls
  viewport/5 on j/k/arrows, ignoring the modal gate). All focus is app state;
  inputs focus via their `focused` prop. Guarded by mouse.test.tsx.
- Theme ids are hunkdiff's Shiki ids; the chrome palette derives in `theme.ts`
  from `themeData.ts` tables ported from hunk (MIT — keep the attribution
  comments).

## Conventions

- **Dependencies are deliberately few.** `@ff-labs/fff-bun` is pinned exactly
  for its native FFI. Stage pins `@pierre/diffs` to Hunk v0.25.0's version
  because the parser controls the staging row map. `vscode-jsonrpc` is the LSP
  transport.
  Don't add one — devDependencies included — without asking first.
- **A new feature is a fixed shape**: a function in the owning controller, a
  `KEY_BINDINGS` row, a `bindingHandlers` entry, and a TUI test. The footer and
  help modal update themselves from the table; never hand-write hint text.
- **Keys follow lazygit's map.** Where lazygit has the action, its key wins and
  stage's old one goes UNBOUND — no aliases. lazygit spends every lowercase
  letter, so a stage-only feature may take one only in a context lazygit leaves
  free (its normal main view, and the plan / review / resolve / explorer modes);
  anything globally reachable must come from uppercase, ctrl or punctuation
  lazygit never binds (`~` and `^` are dead keys on French/German/Spanish/
  Portuguese layouts — not options). Never give a lazygit key a different
  DESTRUCTIVE action in a context lazygit binds it: that is what made `s` mean
  stash-all or skip-a-commit depending on repo state.
- **Destructive actions go through the confirm modal** (`ctx.confirm`) — no
  mutation that loses work runs on a bare keypress.
- **Notices are terse and lowercase** ("staged src/app.ts", "conflict — resolve
  files, then m for continue/abort"); errors show git's own fatal:/error:
  line (falling back to the first line) prefixed with "✗" — a failing
  pull/fetch front-loads transfer noise before the real failure.
- **Comments state constraints the code can't express** — which git behavior
  forced a branch, why a flag must be present — never what the next line does.
- Beyond tests, **verify UI changes with terminal-control** (the
  `terminal-control` skill; `termctrl` is in `node_modules/.bin`) — run the app in
  a scratch repository, drive keys, read or screenshot the real screen.
