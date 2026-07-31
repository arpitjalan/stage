---
title: Settings
description: Change almost everything without opening the configuration file.
---

Press `;` to open the settings. Every change applies to the running app, and
stage writes it to the configuration file for you.

This is the front door. The file is the escape hatch behind it, not the other
way round.

## Four tabs

| Tab | Holds |
| --- | --- |
| theme | The colors, and the light and dark pair |
| options | The toggles and the values |
| keys | Every binding, and the key it uses |
| about | What stage found on this machine |

Press `tab` to go to the next tab. Press `]` or `[` for the same move. Press
`esc` to close the settings.

## Options

<figure class="flow-video">
  <video src="/flows/settings-options.mp4" poster="/flows/settings-options.jpg" controls muted loop playsinline preload="metadata"></video>
  <figcaption>The diff gains a line of context while the settings are still open.</figcaption>
</figure>

Move to a row with `j` or `k`, then press `enter` to change the value. A value in
`‹ ›` cycles through its choices.

| Row | What it changes |
| --- | --- |
| Diff layout | Side by side, stacked, or by the width of the pane |
| Wrap lines | Long lines wrap instead of being cut |
| Sidebar width | The share of the terminal the panels take |
| Diff context | The unchanged lines around each hunk |
| Rename sim. | How alike two files must be to count as a rename |
| Scroll speed | The rows one `j` scrolls in the diff |
| Confirm quit | `q` asks first |
| Transparency | stage stops painting its own background |
| File tree | The files panel as a tree instead of a flat list |
| Command log | The strip that shows the git commands |
| Commit graph | The lanes beside the commits |
| Ignored files | Files git ignores appear in the explorer |
| Auto fetch | A fetch runs on a timer |
| Pull mode | How `pull` brings work in |
| Code nav | Go-to-definition and hover |
| Branch sort | The order of the local branches |
| Remote sort | The order of the remote branches |

## Keys

<figure class="flow-video">
  <video src="/flows/settings-keys.mp4" poster="/flows/settings-keys.jpg" controls muted loop playsinline preload="metadata"></video>
  <figcaption>Find the binding, then press the key. The row shows it as <code>custom</code>.</figcaption>
</figure>

1. Press `/` and type part of the binding name.
2. Press `enter` on the binding.
3. Press `enter` again. stage waits for one key.
4. Press the key you want.

The row then shows your key and the word `custom`.

Two answers are worth knowing:

- A key the binding uses **by default** removes your override, and the row goes
  back to `default`. stage does that rather than write a "custom" that quietly
  loses the other keys of that binding.
- A key that has no spelling in the configuration file cannot be recorded. stage
  says so and keeps waiting. `esc` cancels.

If the key is already bound somewhere else, stage still takes it, and the notice
names the other bindings.

## About

The about tab answers "what does stage think it has":

| Row | Answer |
| --- | --- |
| version | The version you are running |
| github token | Where the forge token came from |
| fff | Whether the search engine loaded |
| code nav | Whether language servers are available |
| agent host | Which terminal stage detected |
| config | The path of the configuration file |
| identity (repo) | `user.name` and `user.email` for this repository |
| identity (global) | The same, for every repository |

Both identity rows are editable here, which is the fastest answer to a commit
that git refuses.

Read this tab first when a feature is missing. It separates "this machine does
not have it" from "you turned it off".

## The file

Press `e` to open the configuration file in `$EDITOR`. Read
[Configuration](/configure/configuration/) for what it holds.
