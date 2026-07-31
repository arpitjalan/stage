---
title: Patch building
description: Pull specific lines out of existing commits and move them somewhere else.
---

*Outline — section notes below, no prose yet.*

<figure class="flow-video">
  <video src="/flows/patch.mp4" controls muted loop playsinline preload="metadata"></video>
  <figcaption>Collecting a whole file and part of another into one custom patch.</figcaption>
</figure>

## What a custom patch is for

*What this says:* a commit contains two changes and only one belongs on this
branch. The patch builder collects lines out of commits into a patch you can then
apply, remove, or move — history surgery below the commit level.

## Collecting

*What this says:* `ctrl+p` on a commit's files opens the builder. `space` takes a
whole file, `enter` opens it to take individual lines, `v` ranges them.

## The patch survives navigation

*What this says:* `esc` backs out and the patch is *kept* — the footer says so.
You can collect across several commits before doing anything with it.

## Doing something with it

*What this says:* `ctrl+p` opens the patch options menu — apply, apply in
reverse, remove from the source commit, move to another commit, move to the
index, discard the patch.

## When it refuses

*What this says:* the operations that rewrite history run as rebases and can hit
conflicts like any other; link to [Conflicts](/git/conflicts/).

## Coming from lazygit

*What this says:* this is lazygit's custom-patch feature with lazygit's keys, so
if it's already in your fingers, it works.
