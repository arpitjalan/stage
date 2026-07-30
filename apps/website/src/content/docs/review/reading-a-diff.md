---
title: Reading a diff
description: The diff renderer, and the knobs that make a change readable.
---

*Outline — section notes below, no prose yet.*

:::note[Capture]
Reuses the landing `staging` shot; wants a wider re-crop for a full-width page.
:::

## Split and stack

*What this says:* `diffLayout` — `auto` picks split when the pane is wide enough,
`split` and `stack` pin it. Which one to want, and why split is the default for
review.

## What the renderer gives you

*What this says:* syntax highlighting per language, word-level diff inside a
changed line, collapsed runs of unchanged lines. Same renderer for read views and
the staging editor, so nothing shifts when you start acting on it.

## Moving around

*What this says:* `j`/`k`, `d`/`u` half page, `space`/`b` page, `<`/`>` ends.
`J`/`K` scroll it from the panel without focusing it. `M` for the full diff.

## Making room

*What this says:* `+`/`_` screen modes grow whatever holds focus; `{`/`}` shrink
and grow context lines; `ctrl+w` toggles whitespace.

## Searching inside a view

*What this says:* `/` searches the open diff with a live count, `n`/`N` cycle
matches and wrap.

## Diffing against a ref

*What this says:* `W` marks a reference, and every ref you then select is diffed
against the mark — the "what did this branch actually change" question.

## Renames

*What this says:* `)`/`(` nudge the rename-similarity threshold live, for when
git splits a move into a delete and an add.
