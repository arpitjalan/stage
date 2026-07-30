---
title: Review comments
description: Comment on lines in the diff, and hand the review back to your agent.
---

*Outline — section notes below, no prose yet.*

:::note[Capture]
Reuses the landing `review` shot; wants a second capture of the review list modal.
:::

## What a comment is

*What this says:* a note anchored to a file and a line range, held in the session
rather than written to the repository. Nothing is committed, pushed, or sent
until you send it.

## Writing one

*What this says:* `v` enters select mode, `j`/`k` and `v` again range the lines,
`c` composes the comment inline — in the diff, at the line, not in a modal that
hides what you're commenting on. In split layout the card docks to the new side.

## Reading them back

*What this says:* comments render as cards in the diff where they were written,
so a second pass over the file shows what you already said.

## The review list

*What this says:* `#` opens every comment in one place. `enter` jumps to the line
it belongs to, `e` edits, `d` deletes.

## Sending it to your agent

*What this says:* `s` hands the whole review to the agent in the pane next door —
the step that closes the loop, and the reason the comments are plain text rather
than a stored artifact. What the agent receives: paths, line numbers, the code,
your notes. Which terminals this works in lives in
[Terminal integrations](/review/terminal-integrations/).

## Or take it with you

*What this says:* `y` copies the same text to the clipboard, for an agent that
isn't in this terminal.
