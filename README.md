# stage

**A lazygit-style git TUI with review-grade diffs.** stage puts lazygit's daily
workflow — staging, committing, branching, history editing — behind
[hunk](https://github.com/modem-dev/hunk)'s diff renderer, so every diff you act on is
syntax-highlighted, word-diffed, and split-view. Built with Bun, React, and
[OpenTUI](https://github.com/anomalyco/opentui).

```
┌──────────────────┬────────────────────────────────────────────────┐
│ [1] Status       │  src/core/patch.ts                    +34  -6  │
│  main ↑1         │ ┌──────────────────────┬─────────────────────┐ │
│ [2] Files   2/5  │ │ 12  const old = ...  │ 12  const new = ... │ │
│  MM src/patch.ts │ │ 13 -  return null;   │ 13 +  return plan;  │ │
│ [3] Branches     │ │        · · · 8 unchanged lines · · ·        │ │
│ [4] Commits      │ └──────────────────────┴─────────────────────┘ │
│ [5] Stash        │                                                │
├──────────────────┴────────────────────────────────────────────────┤
│ space stage · d discard · c commit · enter edit hunks · ? help    │
└────────────────────────────────────────────────────────────────────┘
```

## Features

- **Five-panel layout** — status, files, branches, commits, stash — with a main pane
  that previews whatever you select, and watch-based auto-refresh (linked worktrees
  included).
- **Staging at every granularity**: whole files, hunks, or individual lines via the
  staging editor (`enter` on a file) with vim-style cursor and range selection. The
  patch engine builds minimal patches for `git apply --cached` and is golden-tested
  against real git, including the no-newline-at-EOF cases that silently corrupt
  naive implementations.
- **Commit, amend, and reword any commit**; **squash / fixup / drop / reset / revert /
  cherry-pick** — history edits run as todo-injected interactive rebases
  (`GIT_SEQUENCE_EDITOR`) with `--autostash`, and refuse to flatten merge commits.
- **Branches & remotes**: checkout, create, delete, rename, merge, pull, push
  (publishes with `-u` on first push; offers `--force-with-lease` on reject), fetch,
  stash push/apply/pop/drop.
- **Conflicts are a state, not an error**: a banner pointing at `m`'s
  continue/abort/skip menu, and you resolve + stage the conflicted files without
  leaving the app.
- **Drift-proof keys**: one declarative keymap table drives dispatch, the footer
  hints, and the `?` help modal — the UI cannot advertise a key that does something
  else.
- **Search** (powered by [fff](https://github.com/dmtrKovalenko/fff), embedded in
  the binary): `/` in the explorer is a whole-repo, typo-tolerant fuzzy file
  finder (`wathcer` finds `watcher.ts`); `ctrl+g` opens live content grep. Without the fff engine the filter falls
  back to plain substring matching and grep says so honestly; `STAGE_NO_FFF=1`
  forces that mode.

## Install

```bash
curl -fsSL https://github.com/nikok6/stage/raw/main/install.sh | sh
```

The script reads your platform, downloads the matching binary from the newest
[GitHub Release](https://github.com/nikok6/stage/releases), verifies its SHA-256
against that release's `checksums.txt`, and installs to `~/.local/bin` — no
`sudo`, no daemon, no package manager. `stage update` re-runs it in place;
`--uninstall` removes it. Binaries ship for darwin and linux, x64 and arm64;
the linux ones are glibc-only.

`git` is the only runtime requirement — stage shells out to it for everything.

## Build from source

Requires [Bun](https://bun.sh) and git. The TUI lives in `apps/tui/`; root scripts
forward there.

```bash
bun install --cwd apps/tui
bun start                                # inside any git repository
bun start -- --theme catppuccin-mocha    # one-off theme override
bun run build                            # standalone binary → apps/tui/dist/stage
```

## Keys

Press `?` in the app for the always-current reference. Highlights:

The keymap follows lazygit's wherever both tools have the action, so most of it
should already be in your fingers.

| Context | Keys |
|---|---|
| Global | `1–6` panels · `tab`/`shift+tab` cycle · `c` commit · `A` amend · `ctrl+g` grep · `R` refresh · `m` merge/rebase options · `z`/`Z` undo/redo · `+`/`_` screen mode · `;` settings · `?` help · `q` quit |
| Panels | `j/k` move · `,`/`.` page · `h`/`l` prev/next panel · `enter` focus diff (`0` when a panel claims enter) · `J`/`K` scroll the diff without leaving the panel · `v` select range · `shift+↓/↑` extend · `ctrl+o` copy · `/` filter · `esc` clear |
| Explorer (`E`) | `h`/`l` collapse/expand one level (`h` from a file walks out to its directory) · `enter` open/toggle · `-`/`=` collapse/expand all · `e` edit the file · `ctrl+v` cycle view · `]`/`[` search tab · `1`-`5` back to the git panels |
| Files | `space` stage/unstage · `a` toggle all · `d` discard · `s` stash · `enter` edit hunks · `ctrl+v` cycle file view · `` ` `` tree view · `i` ignore · `r` refresh · `D` discard options · `S` stash options |
| Staging editor | `j/k` move · `v` select range · `space` apply · `d` discard · `y` yank selection · `]/[` hunk · `tab` staged side · `e` edit at line · `esc` back |
| Branches | `space` checkout · `c` checkout by name · `n` new · `d` delete · `R` rename · `M` merge · `r` rebase onto · `p`/`P` pull/push · `f` fast-forward · `U` browse tree at this ref · `enter` browse log |
| Branch log | `j/k` move · `space` cherry-pick · `esc` back |
| Commits | `y` copy menu (sha/subject/message/author) · `A` amend staged changes into · `r` reword · `s` squash · `f` fixup · `d` drop · `t` revert · `g` reset · `i` rebase plan · `e` rebase stopping here · `n` branch off this commit · `T` tag · `y` yank sha |
| Stash | `space` apply · `g` pop · `d` drop · `r` rename |
| Conflicts | `m` → menu: `c` continue · `a` abort · `s` skip |

## Configuration

`~/.config/stage/config.json`:

The shape follows lazygit's config as closely as the two feature sets allow —
same `gui` / `git` / `refresher` grouping, and lazygit's own field names wherever
the meaning matches:

```json
{
  "gui": {
    "theme": "catppuccin-latte",
    "diffLayout": "auto",
    "wrap": true,
    "sidePanelWidth": 0.3,
    "sidebarSide": "left",
    "screenMode": "normal",
    "scrollHeight": 2,
    "showFileTree": false,
    "showCommandLog": false,
    "transparentBackground": false
  },
  "git": {
    "diffContextSize": 3,
    "renameSimilarityThreshold": 50,
    "localBranchSortOrder": "recency",
    "autoFetch": true,
    "log": { "showGraph": true },
    "pull": { "mode": "auto" }
  },
  "refresher": { "fetchInterval": 60 },
  "confirmOnQuit": false,
  "keybinding": {
    "files.stage": "x",
    "global.quit": "<c-q>",
    "staging.down": "j,<down>",
    "files.stash": "<disabled>"
  }
}
```

Three fields keep stage's own name because lazygit's would misdescribe them:
`gui.wrap` covers diff views, the staging editor and commit bodies, where
lazygit's `wrapLinesInStagingView` is staging-only; `gui.diffLayout` has a third
mode (`stack`) its `splitDiff` lacks; and `gui.theme` is a single highlighting
theme id, not lazygit's colour table.

Coming from lazygit? `stage --import` translates your `config.yml`: keybindings
(each lazygit field replaces the ONE key it owns, so a row's other keys survive)
and the settings whose meaning matches, then reports everything it left alone and
why. It only touches what you actually changed — anything still at lazygit's
default is left at stage's. `stage --import <path>` reads a specific file.

Custom commands come over too, templates and all: stage reads lazygit's own
template surface — `{{.SelectedCommit.Hash}}`, `{{ .Form.Branch | quote }}`, raw
unless piped through `quote` — so a `command:` string is copied verbatim rather
than rewritten. What stage cannot run is reported per entry instead of guessed:
Go template control flow (`{{if}}`, `{{index}}`, `runCommand`), the lazygit
fields that would need an extra git call per row, `commandMenu`, and the
`status`/`subCommits`/`commitFiles` contexts. An entry is all-or-nothing —
unlike a keybinding, half a shell command still runs.

You do not have to remember to run it: the first launch that finds a lazygit
config — and no stage config of its own — **offers** the import in a modal, `i` to
take it or `s` to keep stage's defaults. It applies without a restart, and either
answer settles it, so you are asked exactly once. Nothing is written unless you
say yes.

Press `;` in the app for the settings modal: switch the theme (applies live,
previewing each one), the diff layout, line wrapping, the sidebar width and side,
diff context, scroll speed, quit confirmation, and background transparency — all
persisted back to config.json. `gui.wrap` folds long lines onto continuation rows everywhere — diff views,
the staging editor, and commit bodies — instead of clipping them (on by default; set it to
false for lazygit-style clipping).
`gui.diffLayout` is `"auto"` (split when the diff pane is ≥100 columns), `"split"`,
or `"stack"`. `gui.sidePanelWidth` is a fraction of the terminal width (lazygit's
`sidePanelWidth`), 0.15–0.5, default 0.3; the settings modal cycles 20–40%
presets, hand-edited values in between are kept. `gui.sidebarSide` is `"left"`
(default) or `"right"` — the side of the terminal the panels sit on, and stage's
own key, since lazygit's sidebar is always on the left.
`gui.screenMode` is the mode the
app starts in — `"normal"` (default), `"half"` or `"full"`; `+`/`_` cycle it
live (wrapping both ways) and grow whatever holds focus: a panel takes half or
all of the screen on its own, while the diff pane instead drops the sidebar.
The cycling is session-only and never written back, but editing `screenMode`
through `;` → `e` re-applies it like every other key.
`git.diffContextSize` (0–12, default 3) sets the context lines around hunks in the
read-only diff views — the
staging editor always uses git's default, since its patches feed `git apply`.
`gui.scrollHeight` (1–10, default 2) is how many rows `j`/`k` scrolls the diff pane.
`confirmOnQuit` gates `q` behind a confirm (ctrl+c always quits immediately).
`git.pull.mode` sets how `p` integrates upstream work: `"auto"` (default) adds no
flag, so your own git config decides (`pull.rebase`, `pull.ff`) — set
`"merge"`, `"rebase"`, or `"ff-only"` to force a mode from stage instead.
`gui.transparentBackground` stops painting the chrome's neutral surfaces so your
terminal's own background (and its opacity/blur) shows through — diff row
tints, selection highlights, and modals stay opaque for readability. `XDG_CONFIG_HOME` is honored for the
config location.

`--theme <id>` on the command line takes precedence. Any of the ~60 bundled theme ids
work (`github-dark-default` is the default): `github-{dark,light}-default`,
`catppuccin-{latte,frappe,macchiato,mocha}`, `dracula`, `tokyo-night`, `nord`,
`gruvbox-*`, `rose-pine`, `one-dark-pro`, `kanagawa-*`, `everforest-*`,
`solarized-*`, and more. The app chrome derives its palette from the same theme as
the diff renderer, so they always match.

`keybinding` remaps any binding id to lazygit-style key notation: bare chars (`x`, `X`),
`<c-x>` for ctrl, specials (`<enter>`, `<esc>`, `<space>`, `<tab>`, `<s-tab>`,
arrows, `<pgup>`, `<pgdn>`, `<comma>`), comma-separated aliases, and `<disabled>`
to unbind. (`<c-i>`/`<c-m>`/`<c-h>`/`<c-j>` are rejected — terminals deliver
those as tab/enter/backspace/linefeed, so such a binding could never fire.)
The binding ids are the left column of the help modal's source table
(`src/ui/keys.ts`) — `files.stage`, `branches.checkout`, `commits.reword`, and so
on. The footer and `?` help always show the effective keys, and stage refuses to
start (with a precise error) rather than run with a key config it can't parse.
The **ids are stage's own** — the file's shape is lazygit's, the names are not —
so a pasted lazygit `keybinding:` block is an error that names the id it means
(`"universal.return" is lazygit's name — stage calls it "main.back" (+14 more)`).
Run `stage --import` instead of hand-translating.
Modal-local keys (`y`/`n` confirms, `esc`, `ctrl+c`) are deliberately fixed.

## Architecture

```
apps/tui/          the stage TUI
  src/core         git plumbing: spawn runner, porcelain-v2/log/for-each-ref parsers,
                   diff loaders, the staging patch engine, serialized mutations,
                   rebase todo planner, fs watcher, config
  src/ui           App orchestrator, keymap table, theme derivation, panels,
                   staging editor, modals — all on @opentui/react
  src/lib          color math and terminal-cell text helpers
  src/hunkdiff     vendored hunk renderer (MIT)
apps/website/      marketing site + docs (Astro / Starlight)
```

Diff rendering is hunk's, vendored into `apps/tui/src/hunkdiff` (MIT, attribution in
file headers) so stage can extend it — first use: full background transparency.
Everything that *mutates* a repo shells out to the git binary through one serialized
queue; partial staging works by building minimal unified diffs and piping them to
`git apply --cached [--reverse]`.

## Development

```bash
bun install --cwd apps/tui
bun run lint      # oxlint: lint rules + full type checking
bun run test      # golden tests against real git, TUI suites, PTY smoke tests
bun run dev       # watch mode
bun run website:dev
```

## Credits

Diff rendering by [hunk](https://github.com/modem-dev/hunk) (`hunkdiff/opentui` +
`@pierre/diffs`). The chrome palette derivation and several terminal-text helpers are
ported from hunk (MIT). Interaction model inspired by
[lazygit](https://github.com/jesseduffield/lazygit).
