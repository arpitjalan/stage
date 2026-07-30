---
title: Commit and amend
description: Write the message, amend the last commit, and sign without leaving stage.
---

*Outline — section notes below, no prose yet.*

## Committing

*What this says:* `c` opens the message editor from anywhere — panel, diff, or
the staging editor. Subject and body, with the body wrapping rather than
clipping.

## Your own editor

*What this says:* `C` hands the message to `$EDITOR` instead, for when the commit
deserves more than a modal.

## Amending

*What this says:* `A` amends the staged changes into the last commit. Say plainly
that this rewrites it, and what that means if it's already pushed.

## Skipping hooks

*What this says:* `w` commits with `--no-verify` and the modal title says so.
Explicit only — a message prefix never routes a normal commit around its hooks.

## Signed commits

*What this says:* a signed commit is marked as such in the commit view, an
unsigned one stays quiet. No badge noise for repositories that don't sign.

## When the signer blocks

*What this says:* a commit waiting on a locked signing agent reports itself
instead of hanging silently — you can hand the terminal to the agent's own
passphrase prompt, abort the write, or keep waiting. The prompt clears itself if
the agent gets unlocked elsewhere.
