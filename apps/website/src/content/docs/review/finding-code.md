---
title: Finding code
description: Find a file, search the repository, search one file, or narrow a panel.
---

stage has four ways to find something. They look similar and they answer
different questions.

| Question | Tool | Keys |
| --- | --- | --- |
| Where is that file? | Explorer | `6`, then `/` |
| Where is that text, in the repository? | Search panel | `ctrl+g` |
| Where is that text, in this file? | Find in view | `/` in the main pane |
| Show me less of this list | Panel filter | `/` in a panel |

## The explorer

Press `6` to open the explorer. The explorer shows the whole working tree, not
only the files you changed.

| Keys | Action |
| --- | --- |
| `enter` | Open the file, or expand the directory |
| `-` / `=` | Collapse or expand everything |
| `ctrl+v` | Change what the main pane shows |
| `1`-`5` | Go back to the git panels |

Files that git ignores are shown in grey.

## Find a file by name

1. Press `/`. The filter input takes the keys.
2. Type part of the name.
3. Press `enter` on the file you want.

<figure class="flow-video">
  <video src="/flows/search.mp4" poster="/flows/search.jpg" controls muted loop playsinline preload="metadata"></video>
  <figcaption>The list narrows on every keystroke. The dot in <code>patch.ts</code> is optional.</figcaption>
</figure>

The match is a subsequence, so `patchts` finds `src/core/patch.ts`. The search
also accepts a small number of wrong letters, so `wathcer` finds `watcher.ts`.

## Search the whole repository

Press `ctrl+g` to open the Search panel. This is the search that other editors
put behind a global search command.

1. Press `/` in the Search panel. The input takes the keys.
2. Type the text you want.
3. Press `j` or `k` to move through the results.
4. Press `1`-`5` to go back to the git panels.

The results change while you type. stage waits for a short pause before it runs
the search. A fast typist gets one search, and not one search per letter. The
panel shows the first 100 results.

The main pane previews the file of the result under the cursor, and it
highlights the line that matched.

## Search inside one file

Press `/` in the main pane to search the view you are reading.

| Keys | Action |
| --- | --- |
| `/` | Start the search |
| `n` | Go to the next match |
| `N` | Go to the previous match |
| `enter` | Keep the position and close the input |
| `esc` | Cancel, and go back to where you were |

stage shows the number of matches while you type. `n` and `N` move through them
and continue from the start after the last one.

## Filter a panel

Press `/` in any panel to narrow that list. Press `esc` to clear the filter.

:::note
Every panel command then operates on the narrowed list. If you filter the
commits panel and press a key, the key acts on the commits you can see.
:::

## The search engine

stage embeds fff, a search engine written in Rust. stage uses it for the file
filter and for the Search panel. Git information never comes from fff — the
`git` binary is the only source for that.

If fff cannot load, the filter matches plain substrings instead, and the Search
panel says that it is not available. stage starts either way.

To read which mode you are in, press `;` and open the about tab.

| Method | Effect |
| --- | --- |
| `STAGE_NO_FFF=1` | Starts stage without fff |
