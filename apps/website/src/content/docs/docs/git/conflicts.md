---
title: Conflicts
description: A conflict is a state you work in, not an error you recover from.
---

A merge, a rebase, a cherry-pick, or a revert can stop on a conflict. stage
shows this as a state, not as an error. The status panel gets a banner that
names the operation and the key that continues it.

```
MERGING — m for options
```

stage reads this state from the marker files in `.git`. The banner is correct
after you restart stage, and after you run git in another terminal.

## Resolve a file

Press `enter` on a conflicted file to open the resolve view. The view shows both
sides of one conflict together, and a counter for how many conflicts the file
has.

| Keys | Action |
| --- | --- |
| `j` / `k` | Move between the two sides |
| `space` | Take the side under the cursor |
| `b` | Take both sides |
| `h` / `l` | Go to the previous conflict or the next one |
| `z` | Undo the last choice |
| `esc` | Leave the view |

<figure class="flow-video">
  <video src="/flows/conflict-take.mp4" poster="/flows/conflict-take.jpg" controls muted loop playsinline preload="metadata"></video>
  <figcaption>One conflict, both sides. <code>space</code> takes the side under the cursor.</figcaption>
</figure>

## Finish the operation

A resolved file is not a finished operation. Stage the file first, then continue.

1. Press `esc` to go back to the files panel.
2. Press `space` on the file to stage it.
3. Press `m` to open the options.
4. Press `c` to continue.

<figure class="flow-video">
  <video src="/flows/conflict-finish.mp4" poster="/flows/conflict-finish.jpg" controls muted loop playsinline preload="metadata"></video>
  <figcaption>Stage the resolved file, then continue the merge from the <code>m</code> menu.</figcaption>
</figure>

The banner goes away when the operation is complete.

## The options behind `m`

| Key | Action | Available in |
| --- | --- | --- |
| `c` | Continue | Every paused operation |
| `a` | Abort | Every paused operation |
| `s` | Skip this commit | Rebase, cherry-pick, revert |

A merge has no `skip`, because a merge has no queue of commits to skip.

CAUTION: Abort throws away the work of the whole operation. The repository goes
back to the commit it started from.

## Why skip exists

A rebase replays your commits one at a time. A commit whose change is already
upstream produces a conflict with nothing to resolve: both sides say the same
thing. Press `s` to drop that one commit and continue with the rest.

## Conflicts from a stash

The history commands stash your working tree first, and put it back when they
finish. That second step can also conflict.

git reports this case with a zero exit code and writes no marker file, so stage
matches the message text instead. This is the one place where stage reads git
prose. It is safe because stage runs git with `LC_ALL=C`, so the message is
always English.

## Where conflicts come from

| Page | Operation |
| --- | --- |
| [Rewriting history](/docs/git/rewriting-history/) | Squash, fixup, reorder, drop |
| [Patch building](/docs/git/patch-building/) | Move lines to another commit |
| [Branches and remotes](/docs/git/branches-and-remotes/) | Merge, rebase, pull |
