---
title: Keybindings
description: Rebind any key, and the full table of what every key does.
---

*Outline — section notes below, no prose yet.*

## Rebinding from the app

*What this says:* the keys tab of the settings modal (`;`), `/` to find a
binding, then press the key you want. What you press is what gets written to the
config file.

## Rebinding from the config

*What this says:* the `keys` section maps a binding id to a key in lazygit's
notation — `"files.stage": "x"`, `"global.quit": "<c-q>"`,
`"files.stash": "<disabled>"`. The binding id is the column in the table below.

## How stage validates them

*What this says:* all-or-nothing at startup — a config that names an unknown id,
collides with an existing binding, or would disable something it shouldn't is
refused with a modal that says which entry, not a silent drop. A lazygit binding
name is reported as the stage id it means.

## What overriding costs

*What this says:* one id can appear in several contexts and they are rewritten in
lockstep. Curated hints like `j/k` are cleared when you override, so the footer
keeps telling the truth about your keys rather than the defaults.

## Contexts

*What this says:* which table applies depends on where you are; see
[Panels, modes and contexts](/start/panels-modes-contexts/). Press `?` in the app
for the same information scoped to the current context.

## Every binding

:::caution[Placeholder]
The table below will be **generated** from `KEY_BINDINGS` in
`apps/tui/src/ui/keys.ts` by `bun run website:docs` and imported here as a
partial, so CI can regenerate and diff-check it without touching this page's
prose. The generator does not exist yet — do not start writing the table by hand.
:::

*Planned shape:* one section per context in dispatch order (most specific first),
each a table of key · action · binding id. 29 contexts, 354 bindings.
