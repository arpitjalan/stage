# stage

**A lazygit-style git TUI with review-grade diffs.** stage puts lazygit's daily
workflow — staging, committing, branching, history editing — and its keys behind
[hunk](https://github.com/modem-dev/hunk)'s renderer: syntax-highlighted,
word-diffed, split-view. On top, a language server in the read view (**go to
definition, find references, jump to a symbol, hover for a signature**), a
whole-tree explorer, fuzzy file search and live grep, and **line comments you
hand straight back to the agent in the next pane**. Built with Bun, React, and
[OpenTUI](https://github.com/anomalyco/opentui).

**[stagetui.com](https://stagetui.com)** · **[Documentation](https://stagetui.com/docs/start/what-is-stage/)** ·
[Install](#install) · [Keys](#keys) · [Configuration](#configuration)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.png">
  <img alt="stage: the files panel beside a split-view diff of src/core/patch.ts" src="assets/hero-dark.png">
</picture>

## Features

- **Five-panel layout** — status, files, branches, commits, stash — with a main pane
  that previews whatever you select, and watch-based auto-refresh (linked worktrees
  included).
- **Staging at every granularity**: whole files, hunks, or individual lines via the
  staging editor (`enter` on a file) with vim-style cursor and range selection. The
  patch engine builds minimal patches for `git apply --cached`, and golden tests run
  every one through real git. That includes the no-newline-at-EOF cases, where a
  wrong patch corrupts the staged blob and git reports no error.
- **Commit, amend, and reword any commit.** **Squash / fixup / drop / reset / revert /
  cherry-pick** — history edits run as todo-injected interactive rebases
  (`GIT_SEQUENCE_EDITOR`) with `--autostash`. They refuse to flatten merge commits.
- **Branches & remotes**: checkout, create, delete, rename, merge, pull, push
  (publishes with `-u` on first push, and offers `--force-with-lease` on reject),
  fetch, stash push/apply/pop/drop.
- **Conflicts are a state, not an error**: a banner points at the
  continue/abort/skip menu on `m`, and you resolve and stage the conflicted files
  inside the app.
- **Drift-proof keys**: one declarative keybinding table drives dispatch, the footer
  hints, and the `?` help modal — the UI cannot advertise a key that does something
  else.
- **Search** (powered by [fff](https://github.com/dmtrKovalenko/fff), embedded in
  the binary): `/` in the explorer is a whole-repo, typo-tolerant fuzzy file
  finder (`wathcer` finds `watcher.ts`). `ctrl+g` opens live content grep. Without
  the fff engine the filter falls back to plain substring matching, and grep reports
  that it is in fallback mode. `STAGE_NO_FFF=1` forces that mode.
  → [Finding code](https://stagetui.com/docs/review/finding-code/)
- **Code navigation, by language server**: `g` go to definition, `r` find
  references, `s` jump to a symbol by name, `K` show the signature, `shift+tab` /
  `tab` walk the jump stack back and forward. `w`/`W` move the cursor by
  identifier rather than by character. Sixteen languages are covered by servers
  discovered on your `PATH` — nothing is installed for you, and a language with no
  server simply gives no navigation.
  → [Navigating with LSP](https://stagetui.com/docs/review/navigating-with-lsp/)
- **Review comments, handed back to your agent**: `v` drops a line cursor in the
  diff, and a comment attaches to a line or a range where you are already reading.
  `s` sends the whole review to the agent running in a neighbouring herdr or cmux
  pane — stage asks the terminal which panes hold agents rather than inspecting
  processes itself.
  → [Review comments](https://stagetui.com/docs/review/review-comments/)
- **The whole working tree, not just the diff**: `E` opens an explorer over every
  file in the repository, with a built-in viewer, so reading is not limited to what
  changed.
- **Patch building**: collect files or individual lines out of existing commits
  into a custom patch, then decide where they go — for when one commit holds two
  changes and only one belongs on this branch.
  → [Patch building](https://stagetui.com/docs/git/patch-building/)

## Install

```bash
curl -fsSL https://stagetui.com/install.sh | sh
```

The script does four things. It reads your platform and downloads the matching
binary from the newest [GitHub Release](https://github.com/nikok6/stage/releases).
It then verifies the SHA-256 of the binary against `checksums.txt` in that release.
Last, it installs the binary to `~/.local/bin`. The script needs no `sudo`, no
daemon, and no package manager.

`stage update` re-runs the script in place. `--uninstall` removes stage. Binaries
ship for darwin and linux, x64 and arm64. The linux binaries are glibc-only.

`git` is the only runtime requirement — stage shells out to it for everything.

## Build from source

Requires [Bun](https://bun.sh) and git. The TUI lives in `apps/tui/`. Root scripts
forward there.

```bash
bun install --cwd apps/tui
bun start                                # inside any git repository
bun start -- --theme catppuccin-mocha    # one-off theme override
bun run build                            # standalone binary → apps/tui/dist/stage
```

## Keys

Press `?` in the app for the always-current reference. The keybindings follow
lazygit's wherever both tools have the action, so you already know most of them.

Highlights:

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

The configuration file is `~/.config/stage/config.json`. stage reads
`XDG_CONFIG_HOME` for that location.

The shape follows lazygit's as closely as the two feature sets allow. It keeps the
same `gui` / `git` / `refresher` grouping, and lazygit's own field names wherever
the meaning matches.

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

Press `;` in the app for the settings modal. It edits the theme, the diff layout,
line wrapping, the sidebar width and side, diff context, scroll speed, quit
confirmation, and background transparency. The theme applies live, so you see each
one as you move through the list. The modal writes every change back to
`config.json`.

### Settings

| Field | Values | What it does |
|---|---|---|
| `gui.theme` | ~60 theme ids, default `github-dark-default` | The highlighting theme. See [Themes](#themes). |
| `gui.diffLayout` | `auto` (default), `split`, `stack` | `auto` splits when the diff pane is 100 columns or wider. |
| `gui.wrap` | `true` (default), `false` | Folds long lines onto continuation rows in diff views, the staging editor, and commit bodies. `false` clips them, as lazygit does. |
| `gui.sidePanelWidth` | 0.15–0.5, default 0.3 | The sidebar width, as a fraction of the terminal width. Drag the gap between the sidebar and the main pane to change it. The settings modal cycles 20–40% presets, and keeps hand-edited values in between. |
| `gui.sidebarSide` | `left` (default), `right` | The side of the terminal the panels sit on. This is stage's own field: lazygit's sidebar is always on the left. |
| `gui.screenMode` | `normal` (default), `half`, `full` | The mode the app starts in. See [Screen modes](#screen-modes). |
| `gui.scrollHeight` | 1–10, default 2 | How many rows `j`/`k` scrolls the diff pane. |
| `gui.showFileTree` | `true`, `false` (default) | Starts the files panel as a collapsible directory tree instead of flat paths. `` ` `` toggles it. |
| `gui.showCommandLog` | `true`, `false` (default) | Shows the command-log strip at startup. `@` toggles it for the session. |
| `gui.transparentBackground` | `true`, `false` (default) | Stops painting the neutral surfaces of the chrome, so the background of your terminal shows through with its own opacity and blur. Diff row tints, selection highlights, and modals stay opaque, for readability. |
| `git.diffContextSize` | 0–12, default 3 | Context lines around hunks in the read-only diff views. The staging editor always uses git's default, because its patches feed `git apply`. |
| `git.renameSimilarityThreshold` | 5–100, default 50 | The rename-detection threshold, in percent. `)`/`(` nudge it live. |
| `git.localBranchSortOrder` | `date` (default), `recency`, `alphabetical` | The branch order in the branches panel. `recency` puts the branch you checked out last at the top. |
| `git.autoFetch` | `true` (default), `false` | Runs `git fetch` in the background on an interval. It is quiet on failure and cannot ask for credentials. |
| `git.log.showGraph` | `true` (default), `false` | Graph lanes in the commits panel. |
| `git.pull.mode` | `auto` (default), `merge`, `rebase`, `ff-only` | How `p` integrates upstream work. `auto` adds no flag, so your own `git config` decides (`pull.rebase`, `pull.ff`). The other three force one mode from stage. |
| `refresher.fetchInterval` | 1–86400, default 60 | Seconds between background fetches. |
| `confirmOnQuit` | `true`, `false` (default) | Puts `q` behind a confirm. `ctrl+c` always quits immediately. |
| `keybinding` | binding id → key notation | See [Keybindings](#keybindings). |

Two fields keep stage's own name, because lazygit's name does not describe them
correctly:

- `gui.wrap` covers diff views, the staging editor, and commit bodies. lazygit's
  `wrapLinesInStagingView` covers the staging view only.
- `gui.theme` is one highlighting theme id, not lazygit's color table.

`gui.diffLayout` is stage's own. It chooses whether one diff shows its old and new
sides side by side. lazygit has no such setting — it renders every diff unified.

### Screen modes

`+` and `_` cycle the screen mode live, in both directions, and they grow whatever
holds focus. A panel takes half of the screen or all of it. The diff pane instead
drops the sidebar. This cycling lasts for the session only, and stage never writes
it back. An edit to `screenMode` through `;` → `e` applies like every other field.

### Themes

`--theme <id>` on the command line takes precedence over the configuration file.
About 60 theme ids are bundled, and `github-dark-default` is the default:
`github-{dark,light}-default`, `catppuccin-{latte,frappe,macchiato,mocha}`,
`dracula`, `tokyo-night`, `nord`, `gruvbox-*`, `rose-pine`, `one-dark-pro`,
`kanagawa-*`, `everforest-*`, `solarized-*`, and more. The app chrome derives its
palette from the same theme as the diff renderer, so the two always match.

### Keybindings

`keybinding` remaps any binding id to lazygit-style key notation. The notation
accepts five forms:

- Bare characters: `x`, `X`
- `<c-x>` for ctrl
- Specials: `<enter>`, `<esc>`, `<space>`, `<tab>`, `<s-tab>`, arrows, `<pgup>`,
  `<pgdn>`, `<comma>`
- Comma-separated aliases: `j,<down>`
- `<disabled>`, to unbind

stage rejects
`<c-i>`, `<c-m>`, `<c-h>`, and `<c-j>`, because terminals deliver those as
tab, enter, backspace, and linefeed. Such a binding can never fire.

The binding ids are the left column of the source table behind the help modal
(`src/ui/keys.ts`) — `files.stage`, `branches.checkout`, `commits.reword`, and so
on. The footer and the `?` help always show the effective keys. stage refuses to
start, with a precise error, rather than run with a key configuration it cannot
parse.

The **ids are stage's own**. The shape of the file is lazygit's, the names are not.
A pasted lazygit `keybinding:` block is therefore an error, and the error names the
id it means (`"universal.return" is lazygit's name — stage calls it "main.back"
(+14 more)`). Run `stage --import` instead of a translation by hand.

Modal-local keys (`y`/`n` confirms, `esc`, `ctrl+c`) are fixed by design.

### Coming from lazygit

`stage --import` translates your `config.yml`. It imports the keybindings and the
settings whose meaning matches, then reports everything it left alone, and why.
Each lazygit field replaces the ONE key it owns, so the other keys on that row
survive. The import only touches what you changed yourself: anything still at
lazygit's default stays at stage's default. `stage --import <path>` reads a
specific file.

Custom commands come over too, templates and all. stage reads lazygit's own
template surface — `{{.SelectedCommit.Hash}}`, `{{ .Form.Branch | quote }}`, raw
unless piped through `quote` — so stage copies a `command:` string word for word
instead of a rewrite. stage reports what it cannot run per entry, and never guesses:
Go template control flow (`{{if}}`, `{{index}}`, `runCommand`), the lazygit fields
that need an extra git call per row, `commandMenu`, and the
`status`/`subCommits`/`commitFiles` contexts. An entry is all-or-nothing, because
half a shell command still runs, unlike half a keybinding.

You do not have to remember to run the import. The first launch that finds a
lazygit configuration, and no stage configuration of its own, **offers** the import
in a modal. Press `i` to take it, or `s` to keep stage's defaults. It applies with
no restart, and either answer settles the question, so stage asks you exactly once.
stage writes nothing unless you say yes.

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
queue. Partial staging builds minimal unified diffs and pipes them to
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

stage is MIT licensed. The vendored and bundled components keep their own terms,
reproduced in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). `stage --licenses`
prints the same text from inside the binary, which is the only copy a
`curl | sh` install ever receives.
