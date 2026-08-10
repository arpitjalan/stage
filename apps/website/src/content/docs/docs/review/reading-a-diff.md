---
title: Reading a diff
description: The diff renderer, and the keys that make a change readable.
---

The main pane shows the diff of whatever the panel has under its cursor. This
page is about reading it. [Staging](/docs/git/staging/) is about acting on it.

## What the renderer does

- Colors the code by language.
- Marks the words that changed inside a changed line, not only the line.
- Collapses long runs of unchanged lines, and says how many it hid.

The same renderer draws the read views and the staging editor, so nothing moves
under you when you start staging.

## Two layouts

| Value | Result |
| --- | --- |
| `auto` | Side by side when the pane is wide, stacked when it is narrow |
| `split` | Always side by side |
| `stack` | Always one column |

<figure class="flow-still">
  <img src="/flows/diff-split.png" alt="The same hunk shown side by side, with the old lines on the left and the new lines on the right." />
  <figcaption><code>split</code> — the two versions sit at the same height.</figcaption>
</figure>

<figure class="flow-still">
  <img src="/flows/diff-stack.png" alt="The same hunk shown in one column, with removed lines above added lines." />
  <figcaption><code>stack</code> — one column, which needs less width.</figcaption>
</figure>

`auto` is the default. Side by side is easier for a change that rewrites a line,
because the two versions sit at the same height. One column is easier in a
narrow pane, where two columns leave no room for the code.

Change it in the Options section of `;`, or with `diffLayout` in the configuration.

## Move around

| Keys | Action |
| --- | --- |
| `0` | Move into the diff |
| `j` / `k` | Scroll one line |
| `d` / `u` | Half a page |
| `space` / `b` | A page |
| `<` / `>` | Top or bottom |
| `esc` | Back to the panel |

From the panel, `J` and `K` scroll the diff without moving your focus.

## Change what you see

<figure class="flow-video">
  <video src="/flows/diff-layout.mp4" poster="/flows/diff-layout.jpg" controls muted loop playsinline preload="metadata"></video>
  <figcaption>More context, then whitespace, then the whole file — each applied live.</figcaption>
</figure>

| Keys | Action |
| --- | --- |
| `}` / `{` | More or fewer unchanged lines around each hunk |
| `ctrl+w` | Show the whitespace changes |
| `M` | Show the whole file instead of the hunks |
| `)` / `(` | Change how alike two files must be to count as a rename |
| `+` / `_` | Give the focused pane more of the screen |

`)` and `(` matter when git shows a move as one delete and one add. Lower the
number until git pairs them.

## Find text in the diff

Press `/` to search the view you are reading. stage counts the matches while you
type. `n` and `N` move through them, and continue from the start after the last
one.

## Compare against another point

Press `W` on a branch, a tag or a commit to mark it. Every reference you select
after that is compared against the mark. The pane then answers "what does this
branch change" instead of "what does this commit change".

Press `W` again to clear the mark.

## Read the code, not only the change

Press `w` to put the cursor on a name and `g` to open its definition. Read
[Navigating with LSP](/docs/review/navigating-with-lsp/).
