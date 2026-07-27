# Landing-page mockups

The terminal screenshots on the landing page are **captured from the real
binary**, not drawn in HTML. The previous hand-written mockup drifted from the
app on about ten counts (flat status codes where the app shows `.M`/`A.`, a
`staged/total` counter where the app shows cursor position, invented footer
hints, per-character fuzzy-match highlighting that does not exist). Generating
them removes that whole class of bug: a mockup can only show a state the app
actually produced.

```bash
bun install --cwd ../../tui        # the capture runs the actual TUI
bun run --cwd apps/website mockups                     # all shots (~70s)
bun run --cwd apps/website mockups -- staging          # one shot
bun run --cwd apps/website mockups -- --debug staging  # + print the text screen
bun run --cwd apps/website mockups:preview -- staging  # replay a fragment as text
```

Output lands in `src/generated/mockups/<shot>.<theme>.html` and is **committed** —
`astro build` must not depend on the TUI being runnable.

## How it works

| file | role |
| --- | --- |
| `fixture.ts` | builds the demo repo (history, upstream, stash, working state) |
| `shots.ts` | what to capture: terminal size, config, keys to drive, crop |
| `termctrl.ts` | wraps the `termctrl` binary from `apps/tui/node_modules` |
| `render.ts` | terminal cells → HTML rows of colour runs + a class table |
| `capture.ts` | orchestrates, writes fragments, guards against path leaks |
| `preview.ts` | prints a generated fragment back as plain text |

Each shot boots the app under a pseudo-terminal in a freshly seeded fixture,
drives real keys, and dumps `termctrl show --format json` (structured cells with
fg/bg/attributes). `render.ts` groups each row into runs of identical style, so a
132×30 frame becomes ~120 CSS classes instead of 4000 inline styles.

`TermMockup.astro` renders a fragment as a real character grid — one font size,
`line-height: 1.25`, `white-space: pre` — and measures the visitor's actual
monospace advance width to fit the grid to its container.

## Things that will bite you

- **One key per step.** Keys batched into a single `send` arrive faster than the
  app re-lays its rows, and the extras are dropped. The capture still succeeds —
  it just silently shows the wrong state (a collapsed directory, a cursor where a
  selection was meant to be).
- **The fixture is re-seeded per capture.** Shots drive real mutations, so a
  shared fixture hands the next capture the previous one's index.
- **Crop width must match the column span.** A 90-column crop in a one-third
  bento cell renders at ~6px. Wide cells take main-pane crops (~90 cols), narrow
  cells take the 40-column sidebar.
- **`capture.ts` refuses to write a fragment containing a local path.** An LSP
  hover over a module specifier prints the resolved absolute path, and the
  fixture lives under the OS temp directory — the guard exists because that
  actually happened.
- **Fixture source lines stay under ~36 characters** so the split diff does not
  wrap inside its columns.
- **`screen.background` is the terminal's, not the app's.** termctrl reports the
  emulator's default background (#0d1117) regardless of the theme the app is
  using, so a light capture reports a dark one. Nothing exposed this until the
  hero grew window chrome, whose padding is the only region with no cells in it —
  it rendered dark behind a light terminal. `surfaceColor()` takes the most common
  cell background instead, which in a full-screen TUI is the app's own surface.
- **Box-drawing glyphs must be drawn, not typed.** A terminal stretches `─` and
  `▌` to fill the cell so neighbours join; a browser paints the font glyph inside
  its line box, which turns the marker column into a dashed line. `─`, `▌` and
  the review card's `▎` are in `GEOMETRY` (`render.ts`), drawn by the `.tm-g-*`
  rules. Any other
  character in U+2500–U+259F — a modal's `┌ │ ┘`, for instance — makes the
  capture print a warning naming it; add an entry and a rule.

## Adding a shot

Add an entry to `SHOTS`: size, config, the keys that reach the feature, and a
crop. Then `bun run mockups -- <id> --debug` and read the printed screen, and put
`<TermMockup shot="<id>" label="…" />` in the page. One shot renders one frame —
`renderShot` throws if a shot captures more.

The keys are the specification: if a feature cannot be reached by keys, it cannot
be captured — which is the point.

## What was tried and removed

The hero was briefly **interactive**: a state machine of ~80 real captures with a
key-driven client, built by an explorer that drove the app through its own state
space (`graph.ts`, 549 lines). Every state was genuine, so it could not drift —
but it cost 95% of the page weight, 90% of the generation time (22 min against
70s), and needed a budget system, a per-theme replay to stop the two themes
diverging, a closure pass and a reachability prune to stop it stranding the
visitor. That is a large, delicate machine to keep alive for a landing page, and
it is deliberately gone. If it ever comes back, the notes are in the git history
of this file — the traps were: exploring each theme separately produces different
graphs; `maxFrom` selects states in discovery order, so exit keys never reach the
modal states that need them; and states discovered by the last move in the list
are always dead ends.
