---
title: Terminal integrations
description: How stage talks to the agent multiplexer it's running inside.
---

*Outline — section notes below, no prose yet.*

:::note[Needs a capture]
New `SHOTS` entry — the agent picker with more than one surface listed.
:::

## What stage detects

*What this says:* the terminal multiplexer stage is running inside — herdr, or
cmux. Detection is a plain environment read at startup, so there is nothing to
configure when it works and nothing to clean up when it doesn't.

## Which surface it targets

*What this says:* herdr is usually run *inside* cmux, so when both are present
the herdr pane is the inner one and the correct target. Detecting the outer one
would paste into stage's own screen.

## The picker

*What this says:* when a host exposes more than one agent surface, stage names
them so you choose deliberately rather than sending to whichever answered first.

## What it enables

*What this says:* the review hand-off, covered in
[Review comments](/review/review-comments/). This page is the plumbing; that one
is the loop.

## Turning it off

*What this says:* `STAGE_NO_HOST=1` for both, or `STAGE_NO_HERDR` /
`STAGE_NO_CMUX` for one. The settings about tab distinguishes "you turned it off"
from "there's nothing here".

## Running without a host

*What this says:* nothing about reviewing requires the integration — `y` copies
the review as text and you paste it wherever the agent lives.
