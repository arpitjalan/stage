---
title: Coming from lazygit
description: What transfers, what's new, and how to bring your config across.
---

*Outline — section notes below, no prose yet.*

## The rule

*What this says:* wherever both tools have an action, lazygit's key wins and
stage's older one is left unbound — no aliases. So most of the keymap is already
in your fingers, and the parts that aren't are genuinely new features.

## What's the same

*What this says:* panel layout and jump digits, staging, committing, branches,
remotes, tags, commits, reflog, stash, worktrees, submodules, custom patches, the
`m` menu, the rebase todo editor.

## What's stage-only

*What this says:* the review arc — line comments, the review list, sending to an
agent — plus code navigation, the whole-repo explorer, fuzzy search and grep, and
the diff renderer itself.

## Importing your config

*What this says:* `stage --import [path]` translates lazygit's `config.yml` —
including custom commands, whose command strings carry over verbatim because
stage uses lazygit's own template syntax. Anything it can't translate is
reported, not silently dropped.

## The first run offers it

*What this says:* if you have a lazygit config and no stage config, the first run
asks once. Declining is remembered.

## Where they differ on purpose

*What this says:* the deliberate divergences and the reasoning — for example
`pullMode`'s default deferring to your own git config rather than picking for
you.
