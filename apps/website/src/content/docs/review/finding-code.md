---
title: Finding code
description: Fuzzy file search, live grep, and panel filters.
---

*Outline — section notes below, no prose yet.*

<figure class="flow-video">
  <video src="/flows/search.mp4" controls muted loop playsinline preload="metadata"></video>
  <figcaption>The filter narrowing the working tree as the query is typed.</figcaption>
</figure>

## Three different questions

*What this says:* "where is that file" (explorer), "where is that string" (grep),
"narrow this list" (filter). They look similar and are not the same tool.

## The explorer

*What this says:* the whole repository as a tree, not just what changed.
`enter` opens, `-`/`=` collapse and expand, `ctrl+v` cycles the view, gitignored
entries show greyed.

## Fuzzy file search

*What this says:* `/` in the explorer is a typo-tolerant whole-repo finder —
`wathcer` finds `watcher.ts` — with the matched keyword highlighted in the
preview.

## Live grep

*What this says:* `ctrl+g` searches file contents across the repository.

## Panel filters

*What this says:* `/` in any list narrows it, `esc` clears. The rule that
matters: every panel action then operates on the **narrowed** list.

## When the search engine isn't available

*What this says:* stage embeds the fff engine; on an unsupported platform, or
with `STAGE_NO_FFF=1`, the filter degrades to plain substring matching and grep
says so honestly. The settings about tab reports which mode you're in.
