---
title: Theme
description: Pick a theme, or follow the terminal's own light and dark.
---

*Outline — section notes below, no prose yet.*

## Choosing one

*What this says:* the theme tab of the settings modal (`;`), with `/` to narrow
the list. The whole bundled set is available — these are the diff renderer's own
themes, not an approximation.

## Following the terminal

*What this says:* `auto` asks the terminal for its background colour and picks
light or dark to match, so stage changes with your terminal instead of against
it. `themeLight` and `themeDark` name which theme each resolves to.

## Trying one without committing

*What this says:* `stage --theme <id>` overrides for a single run, which is the
fastest way to audition one.

## What the theme controls

*What this says:* the diff palette drives the rest of the chrome, so picking a
theme restyles the whole app rather than just the code.

## Transparency

*What this says:* `transparentBackground` stops stage painting neutral surfaces
so a translucent terminal shows through.
