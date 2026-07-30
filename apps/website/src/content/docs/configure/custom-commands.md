---
title: Custom commands
description: Bind your own shell commands to keys, in the panels where they make sense.
---

*Outline — section notes below, no prose yet.*

## What they are

*What this says:* a key, a context, and a shell command — your own verbs beside
stage's. Defined in `config.json`, using lazygit's own shape.

## Anatomy

*What this says:* `key`, `context`, `command`, plus optional `description` and
`output`. Where the description shows up, and what `output: terminal` does
differently.

## Templates

*What this says:* `{{ .SelectedFile.Name }}` and friends interpolate the current
selection. The full field catalog, and the rule that fields resolve against
whatever is selected *now* — regardless of which panel the command is bound to.

## Quoting

*What this says:* `{{ .X }}` interpolates raw and `{{ .X | quote }}` shell-quotes,
exactly as lazygit does. Why parity won over auto-quoting: a lazygit user's
command strings work verbatim, and `| quote` is right there when you need it.

## Prompts

*What this says:* ask for input before the command runs, and feed the answers
back in through `{{ .Form.<key> }}`. No prompts means it runs immediately.

## What it is not

*What this says:* the syntax, not the engine — there is no `{{if}}`, `{{range}}`
or `runCommand`. An unsupported field is a loud config error rather than text
passed through to your shell.

## Bringing them from lazygit

*What this says:* `stage --import` carries custom commands over verbatim; see
[Coming from lazygit](/start/coming-from-lazygit/).
