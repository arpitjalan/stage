---
title: Conflicts
description: A conflict is a state you work in, not an error you recover from.
---

*Outline — section notes below, no prose yet.*

:::note[Needs a capture]
New `SHOTS` entry — the resolve view mid-rebase, one conflict picked.
:::

## The stance

*What this says:* a paused merge, rebase, cherry-pick or revert isn't a failure
mode. stage reads the state from the repository itself and shows it as a banner,
so you always know where you are and what will resume it.

## What you're looking at

*What this says:* the conflicted file opened with both sides side by side, and a
count of how many conflicts remain in it.

## Picking a side

*What this says:* `j`/`k` switches which side is highlighted, `space` takes it,
`b` takes both. `h`/`l` move between conflicts in the file. `z` undoes a pick.

## Finishing the operation

*What this says:* resolve, stage the files, then `m` opens the menu — continue,
abort, or skip the paused commit. Say plainly that these are the only three
outcomes and what each does to your work.

## Why skip exists

*What this says:* a commit whose changes are already upstream produces a conflict
with nothing to resolve. Skipping drops that one commit and continues.

## The autostash case

*What this says:* history edits stash your working tree and put it back
afterwards. A conflict re-applying that stash is reported specially, because git
exits successfully and leaves no marker file behind.
