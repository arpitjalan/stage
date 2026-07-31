---
title: Staging by line
description: Commit exactly the lines you accept, and nothing else.
---

*Outline — section notes below, no prose yet.*

<figure class="flow-video">
  <video src="/flows/staging.mp4" controls muted loop playsinline preload="metadata"></video>
  <figcaption>Whole file, then a hunk, then individual lines — driven through the real binary.</figcaption>
</figure>

## Why line-level staging matters here

*What this says:* an agent's change is rarely all-good or all-bad. Splitting it
is how the good half lands today and the rest goes back for another pass.

## Three granularities

*What this says:* whole file (`space` in the files panel), hunk, and individual
lines. When each is the right one.

## The staging editor

*What this says:* `enter` on a file opens it. `j`/`k` moves the cursor, `space`
applies the line under it, `]`/`[` jump between hunks, `a` selects a whole hunk,
`esc` leaves.

## Ranges

*What this says:* `v` anchors a selection, `j`/`k` extends it, `space` applies
the whole range at once.

## Both sides

*What this says:* `tab` switches between the unstaged and staged views — the same
editor, so unstaging a line is the same gesture as staging one.

## Discarding

*What this says:* `d` throws the selected lines away. It goes through a confirm,
because it's the one action here that loses work.

## Other things you can do from here

*What this says:* `ctrl+o` yanks the selection, `e` opens your editor at the
cursor's line, `c` commits without leaving.

## What it does underneath

*What this says:* builds a minimal patch and hands it to `git apply --cached`.
Worth stating plainly: no git library, no reimplementation of git's index.
