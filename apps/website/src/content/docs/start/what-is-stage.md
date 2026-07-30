---
title: What stage is
description: A git TUI built for reading code you didn't write.
---

*Outline — section notes below, no prose yet.*

## The loop

*What this says:* your agent writes, you read every line, you accept the ones you
mean, and the agent hears what you rejected. stage is the terminal surface for
that loop — not a faster way to type git commands.

## Why reading comes first

*What this says:* the diff is the product. Syntax highlighting, word diff, split
view, and go-to-definition *inside* the diff, because reviewing unfamiliar code
is the actual job. This is the half a normal git TUI doesn't have.

## Why it's lazygit's keymap

*What this says:* everything past the review — staging, committing, branching,
history editing — is lazygit's workflow with lazygit's keys, so the muscle memory
transfers and the power is already there.

## What it isn't

*What this says:* not an agent, not an editor, not a merge tool. It shells out to
the real `git` binary for everything and shows you what it ran.

## Where to go next

*What this says:* links to [Install](/start/install/) and
[Your first review](/start/first-review/).
