---
title: Branches and remotes
description: Checkout, merge, rebase, push, pull, and pull requests.
---

*Outline — section notes below, no prose yet.*

## The branches panel

*What this says:* local branches, remotes and tags share one slot, cycled with
`]`/`[`. Sort order is configurable; recency means last checked out first.

## Moving between branches

*What this says:* `space` checks out the selected branch, `c` checks one out by
name through a fuzzy prompt, `F` force-checks-out behind a confirm.

## Creating and removing

*What this says:* `n` new branch, `d` delete, `R` rename, `N` move commits onto a
new branch.

## Integrating

*What this says:* `M` merge, `r` rebase onto, `f` fast-forward without checking
out.

## Pushing and pulling

*What this says:* `p` pull, `P` push. First push publishes with `-u`; a rejected
push offers `--force-with-lease` rather than doing it for you. Outcomes are read
from git's porcelain output, never from its prose.

## Pull requests

*What this says:* create a PR, copy or open its URL, and read the status markers
the panel shows. Self-hosted GitHub Enterprise or GitLab needs a `services`
entry; see [Configuration](/configure/configuration/).

## Comparing

*What this says:* `W` marks a ref and every later ref selection diffs against it.
`ctrl+t` opens your difftool.
