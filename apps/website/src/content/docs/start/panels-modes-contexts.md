---
title: Panels, modes and contexts
description: The mental model behind every key stage binds.
---

*Outline — section notes below, no prose yet.*

## The layout

*What this says:* a sidebar of list panels, a main pane that previews whatever is
selected, a footer that tells the truth about the current keys. Six jump slots
(`1`–`6`), some of which hold tabbed panels (`]`/`[`).

## Panels vs the main pane

*What this says:* focus is either a list or the diff. `enter`/`0` focuses the
diff, `esc`/`h` comes back, and `J`/`K` scroll the diff *without* leaving the
panel — the one that makes reviewing fast.

## Contexts: what a key means depends on where you are

*What this says:* a context is a keymap layer. Dispatch walks from most specific
to least, so `d` in the files panel and `d` in the staging editor are different
bindings, not one binding with a mode check. This is the concept the `?` modal
assumes you already have.

## Modes are contexts that take over the screen

*What this says:* name them — staging, patch building, rebase plan, resolve,
review, explorer — and say that entering one narrows the keyboard to it. Staging
is deliberately isolated: while it's open, almost nothing global reaches through.

## Filters narrow the list, and the actions follow

*What this says:* `/` filters a panel, printable keys go to the input, and every
panel action then operates on the narrowed list — not the full one.

## The footer and `?` are generated

*What this says:* one table drives dispatch, the footer, and the help modal, so
the app cannot advertise a key that does something else. `?` is always the
current truth; these docs explain the shape around it.
