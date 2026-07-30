---
title: Stash and worktrees
description: Park work, and keep several checkouts of one repository.
---

*Outline — section notes below, no prose yet.*

## Stashing

*What this says:* `s` stashes from the files panel, `S` opens the options menu
for the variants (keep index, include untracked). The stash panel applies with
`space`, pops with `g`, drops with `d`, renames with `r`.

## Worktrees

*What this says:* several branches checked out at once, in separate directories,
sharing one repository. Create, switch, and remove from the worktrees tab beside
files.

## Where new worktrees land

*What this says:* the default parent directory is configurable — relative paths
resolve against the repository root and `~` expands. Note this is stage-only;
lazygit has no worktree config at all.

## Submodules

*What this says:* the submodules tab — enter one and stage re-roots into it,
`esc` pops back out. Init, update, add, remove, edit URL, and the bulk menu.

## Switching repositories

*What this says:* `ctrl+r` returns to a repository you've had open recently, and
the working directory decides which repository stage starts in.
