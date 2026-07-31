# Flow recordings

The videos on the docs pages are **recorded from the real binary**, the same
contract as the stills in `../mockups`: the keys are the specification, so a
flow that cannot be driven by keys cannot be recorded. The keycaps burned into
each clip are *derived from the key that was sent*, so the overlay cannot
advertise a key the recording never pressed.

```bash
bun install --cwd ../../tui          # the recording runs the actual TUI
bun run website:flows                # all flows
bun run website:flows -- staging     # one
bun run website:flows -- staging --keep   # keep the timeline + segments to inspect
```

Output lands in `apps/website/public/flows/<id>.mp4` and is **not committed** —
see the note in the repo `.gitignore`. A fresh checkout therefore serves the
flow pages with a missing video until you run the command above.

Needs `ffmpeg` and a Chrome/Chromium (`CHROME_PATH` overrides the search).

## How it works

| file | role |
| --- | --- |
| `flows.ts` | what to drive: beats (one key + the label explaining it), size, config |
| `keycaps.ts` | key atom → the caps drawn, e.g. `text:R` → `shift` `r` |
| `overlay.ts` | renders the keycap strip to a transparent PNG in headless Chrome |
| `record.ts` | seeds a fixture, records, exports per-clip video, composites, concatenates |

Each **labelled** beat becomes its own clip; unlabelled beats after it play
inside that clip, so a run of `j`s stays under one explanation.

## Things that will bite you

- **A clip is trimmed at its last frame change.** The settle after a keypress
  gives the app time to react but contributes *nothing* to what the viewer sees —
  measured, a 1237ms span exported as 0.15s. Screen time is bought with
  `hold_ms` (`CLIP_HOLD_MS`), never with a longer settle.
- **`speed` is a multiplier, so lower is slower.** 0.5 turned a 1.25s clip into
  2.45s. It scales recorded time; `hold_ms` is added afterwards and is not
  scaled.
- **Marker times are not video times.** An export without an edit plan came out
  6.10s against markers ending at 6.85s, which is why each clip is exported
  separately rather than overlaying one long video on a computed timeline.
- **The overlay is rendered at video resolution.** Every dimension in
  `overlay.ts` multiplies by `PIXEL_RATIO`; without that a 2x video gets a
  half-size strip.
- **`pixelRatio: 1` looks soft.** A 936px capture displayed at ~640 CSS px is
  upscaled on a HiDPI screen. 2 renders above display density and downscales.
  Encode with a low CRF and a slow preset — this is text, not camera footage.
- **The overlay can cover the app's answer.** LSP hover and definition results
  render in the info strip above the footer; `overlayClearRows` says how many
  bottom rows the strip must clear.
- **Do not grep the `.termctrl` file for leaked paths.** It is JSON with encoded
  payloads — `patch.ts` and `Explorer` both match zero times while plainly on
  screen. The leak guard replays the recording through `show --recording
  --at-ms` instead.
- **Positional key counts must be measured, not reasoned about.** From the top
  of a read view, `w`×1 and `w`×3 leave `g` with nowhere to go; `w`×2 reaches
  another file. Drive it and check before writing the beat.

## Adding a flow

Add an entry to `FLOWS`: size, config, the keys that reach the feature, and a
label on each beat that deserves a keycap. Then `bun run website:flows -- <id>
--keep` and replay the result with
`termctrl show --recording <file> --at-marker <name>` to check the app actually
did what the labels claim — the header line is usually the fastest tell.

## Not yet recorded

- **review arc** — `review.send` is disabled without a host
  (`main.tsx: setBindingAvailability(detectHost() ? [] : ["review.send"])`), and
  herdr's `agent.list` only returns panes it recognises as agents, so the
  recording needs a real agent pane in its own named herdr session.
- **conflicts** — `seedFixture` builds no conflicted state; it needs a branch, a
  colliding edit, and a paused merge or rebase.
