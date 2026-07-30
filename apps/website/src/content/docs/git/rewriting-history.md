---
title: Rewriting history
description: Squash, fixup, reword, reorder and drop — as real rebases.
---

*Outline — section notes below, no prose yet.*

:::note[Needs a capture]
New `SHOTS` entry — the rebase plan editor mid-edit.
:::

## What these actually run

*What this says:* every history edit is an interactive rebase with a todo list
stage writes for you, run with `--autostash`. No reimplementation of rebase, and
merge commits are refused rather than silently flattened.

## One commit at a time

*What this says:* from the commits panel — `r` reword, `s` squash, `f` fixup,
`d` drop, `t` revert, `g` reset, `e` stop here to edit.

## The fixup loop

*What this says:* `ctrl+f` finds the commit a change belongs to, `F` creates the
fixup, `S` squashes all fixups. The loop that keeps a branch reviewable.

## Reordering

*What this says:* `ctrl+j`/`ctrl+k` move a commit up or down, each as a one-shot
planned rebase.

## The plan editor

*What this says:* `i` opens the whole todo list — pick, reword, edit, squash,
fixup, drop, move — reviewed as a plan and executed once. What lazygit's rebase
menu does, with the plan visible before it runs.

## Undoing

*What this says:* `z` undo, `Z` redo, and an honest account of what is
recoverable versus what is gone.

## When it stops

*What this says:* a rebase that hits a conflict pauses rather than failing; see
[Conflicts](/git/conflicts/).
