---
title: Settings
description: Change almost everything without opening a config file.
---

*Outline — section notes below, no prose yet.*

## Open it with `;`

*What this says:* four tabs — theme, options, keys, about. This is the primary
way to configure stage; the config file is the escape hatch behind it, not the
front door.

## Options

*What this says:* the toggles and enums, and what each one changes — diff layout,
wrap, sidebar width, screen mode, file tree, commit graph, command log,
transparent background, pull mode, branch sort, auto-fetch, code nav.

## The other tabs

*What this says:* one line each pointing at [Theme](/configure/theme/) and
[Keybindings](/configure/keybindings/), which have pages of their own.

## About

*What this says:* version, config file path, which search engine is active,
whether an agent host was detected, where a forge token came from — the tab to
read when a feature isn't behaving and you need to know what stage thinks is
available.

## Your git identity

*What this says:* repository and global `user.name` / `user.email`, editable from
the about tab, for the commit that would otherwise fail on a machine you just set
up.

## Adjusting without opening settings

*What this says:* the live keys — `{`/`}` diff context, `)`/`(` rename
similarity, `ctrl+w` whitespace, `+`/`_` screen mode. These are session-scoped
unless the setting is written.

## What persists, and where

*What this says:* everything on these tabs writes to `config.json`; see
[Configuration](/configure/configuration/).
