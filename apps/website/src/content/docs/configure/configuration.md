---
title: Configuration
description: The config file — where it lives, how it's shaped, every key it takes.
---

*Outline — section notes below, no prose yet.*

## Where the file lives

*What this says:* the path, and that the settings modal writes to this same file
— so hand-editing and the UI are two doors into one place. The about tab prints
the path.

## Its shape

*What this says:* the file mirrors lazygit's nesting — `gui`, `git`, `refresher`
— down to their leaf names, so a lazygit config is recognisable rather than
merely translatable.

## Sections with pages of their own

*What this says:* pointers to [Keybindings](/configure/keybindings/) for `keys`,
[Custom commands](/configure/custom-commands/) for `customCommands`, and
[Theme](/configure/theme/) for the theme keys.

## Code navigation

*What this says:* `lsp` and `codeNav` — the server table, per-server disabling, a
custom spawn command, and why the master switch is kept separate from the map so
toggling it can't clobber your overrides.

## Forge hosts

*What this says:* `services` maps a git domain to a provider and web domain, for
self-hosted GitHub Enterprise or GitLab. Public hosts need no config.

## Pulling

*What this says:* `pullMode` — why `auto` adds no flag and defers to your own
`pull.rebase` / `pull.ff`, and when to override it from stage instead.

## Command line and environment

*What this says:* `--theme`, `--version`, `--help`, `--import`, and the
`STAGE_NO_*` switches that turn off search, code navigation and terminal
integrations.

## Every key

:::caution[Placeholder]
The table below will be **generated** from `StageConfig` in
`apps/tui/src/core/config.ts` by `bun run website:docs` and imported here as a
partial, so CI can regenerate and diff-check it without touching this page's
prose. The generator does not exist yet — do not start writing the table by hand.
:::

*Planned shape:* key · type · default · effect, from the interface's own doc
comments, grouped by the file's sections.
