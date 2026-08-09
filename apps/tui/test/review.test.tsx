/**
 * The reviewer arc: line-anchored comments left on a diff inside stage, listed
 * in their own main-pane mask (#), and handed to an agent as clipboard text.
 */

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newDiffViewBudget, patchToDiffFiles } from "../src/core/diffs";
import { measureFocusLineTop, resolveTheme } from "../src/hunkdiff/opentui";
import { buildMatches, matchScrollRow } from "../src/ui/lib/mainSearch";
import {
  sectionPlacements,
  selectGeometry,
  selectRangeAnchor,
  selectTargetOf,
  selectableRowForLine,
  streamFiles,
} from "../src/ui/lib/mainSelectView";
import {
  ANCHOR_MAX_LINES,
  groupReviewComments,
  notesByFile,
  renderedReviewFiles,
  serializeReview,
  type AnchorLine,
  type ReviewComment,
} from "../src/ui/lib/reviewText";
import { setBindingAvailability } from "../src/ui/keys";
import { resolveStageTheme } from "../src/ui/theme";
import { createFixtureRepo, launchApp, seedBasicRepo, sidebarOf, type AppHarness } from "./harness";

const CURSOR_BG = resolveStageTheme("github-dark-default").cursorBg;

function sameColor(bg: { toInts(): number[] }, hex: string): boolean {
  const [r = 0, g = 0, b = 0] = bg.toInts();
  const parsed = hex.replace("#", "");
  return (
    Math.abs(r - parseInt(parsed.slice(0, 2), 16)) <= 2 &&
    Math.abs(g - parseInt(parsed.slice(2, 4), 16)) <= 2 &&
    Math.abs(b - parseInt(parsed.slice(4, 6), 16)) <= 2
  );
}

/** Every line carrying the cursor band, top to bottom — the range band is the
 *  only thing that says WHICH lines a comment is about while it is composed. */
function bandedLines(app: AppHarness): string[] {
  const out: string[] = [];
  for (const line of app.setup.captureSpans().lines) {
    const painted = line.spans
      .filter((span) => sameColor(span.bg, CURSOR_BG))
      .map((span) => span.text)
      .join("")
      .trim();
    if (painted !== "") {
      out.push(painted);
    }
  }
  return out;
}

/** The text of the select-mode cursor band — the cursorBg run MainPane paints
 *  from ITS geometry, which is the only witness to where the reader is
 *  actually looking (the codeNav.test.tsx idiom). */
function bandText(app: AppHarness): string {
  for (const line of app.setup.captureSpans().lines) {
    const painted = line.spans
      .filter((span) => sameColor(span.bg, CURSOR_BG))
      .map((span) => span.text)
      .join("")
      .trim();
    if (painted !== "") {
      return painted;
    }
  }
  return "";
}

let harness: AppHarness | null = null;
let stopHost: (() => void) | null = null;

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  stopHost?.();
  stopHost = null;
  // Availability is module state on the shared key table and survives
  // setKeyOverrides({}); the parallel runner shares a process across files.
  setBindingAvailability([]);
});

// ── the live send path, against real host-shaped peers ──────────────────────

/** This stage pane's own coordinates on the fake host. */
const SELF = { paneId: "w1:p1", tabId: "w1:t1", workspaceId: "w1" };

interface HostCall {
  method: string;
  params: Record<string, unknown>;
}

let hostSeq = 0;

/**
 * THE HOST MATRIX FOR THIS FILE — every live-host helper opts into EXACTLY ONE
 * host and disables the other by name:
 *
 *   startAgentHost → a herdr peer, with STAGE_NO_CMUX=1
 *   startCmuxHost  → a cmux peer,  with STAGE_NO_HERDR=1
 *
 * test/harness.tsx sets STAGE_NO_HOST=1 at module scope so a stray `s` can
 * never reach the DEVELOPER's own agent. Opting back in means deleting that —
 * and without the explicit other half, detectHost() would fall straight through
 * to whichever real socket is live in the developer's terminal and submit a
 * fixture review into their own session.
 */
const KILL_SWITCHES = ["STAGE_NO_HOST", "STAGE_NO_HERDR", "STAGE_NO_CMUX"] as const;

function claimHostEnv(values: Record<string, string>): () => void {
  // Every switch is captured BEFORE anything is touched, so restoring puts back
  // what the developer's shell had rather than what this helper left behind.
  const previous = new Map<string, string | undefined>(
    [...KILL_SWITCHES, ...Object.keys(values)].map((name) => [name, process.env[name]]),
  );
  // All three, not just STAGE_NO_HOST: an ambient `STAGE_NO_HERDR=1` (the
  // documented per-host kill switch, and a reasonable thing to have exported)
  // would otherwise survive into the run and make every send in this file land
  // on the "no agent host" fallback. `values` puts back the one that names the
  // OTHER host, which is what keeps the claim exclusive.
  for (const name of KILL_SWITCHES) {
    delete process.env[name];
  }
  for (const [name, value] of Object.entries(values)) {
    process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  };
}

/**
 * A herdr peer for the TUI, plus the HERDR_* environment stage finds it by.
 *
 * Nothing is mocked: the controller builds its real client, over the real
 * transport, and the `agent.list` rows below are the JSON herdr sends.
 */
function startAgentHost(
  agents: Array<Record<string, unknown>>,
  /** Per-method answer delay in ms — a leg still in flight while the reviewer
   *  keeps pressing keys is the whole point of the race tests below. */
  delays: Record<string, number> = {},
) {
  // sun_path caps at 104 bytes on macOS, so the name stays short.
  const socketPath = path.join(os.tmpdir(), `sr${process.pid}-${(hostSeq += 1)}.sock`);
  const calls: HostCall[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(socket, chunk) {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line === "") {
            continue;
          }
          const req = JSON.parse(line) as {
            id: string;
            method: string;
            params: HostCall["params"];
          };
          calls.push({ method: req.method, params: req.params });
          const result =
            req.method === "ping"
              ? { version: "0.7.5", protocol: 17 }
              : req.method === "agent.list"
                ? { agents }
                : { type: "ok" };
          const answer = () => {
            try {
              socket.write(`${JSON.stringify({ id: req.id, result })}\n`);
            } catch {
              // The client gave up (or the test tore the host down) first.
            }
          };
          const delay = delays[req.method];
          if (delay === undefined) {
            answer();
          } else {
            timers.push(setTimeout(answer, delay));
          }
        }
      },
    },
  });
  const restoreEnv = claimHostEnv({
    // herdr wins the detection order anyway, but stating it is the rule: this
    // helper opts into herdr, so cmux is off by name, not by luck.
    STAGE_NO_CMUX: "1",
    HERDR_SOCKET_PATH: socketPath,
    HERDR_PANE_ID: SELF.paneId,
    HERDR_TAB_ID: SELF.tabId,
    HERDR_WORKSPACE_ID: SELF.workspaceId,
  });
  stopHost = () => {
    for (const timer of timers.splice(0)) {
      clearTimeout(timer);
    }
    server.stop(true);
    fs.rmSync(socketPath, { force: true });
    restoreEnv();
  };
  return { calls, methods: () => calls.map((call) => call.method) };
}

// ── the same arc, against a real cmux-shaped peer ───────────────────────────

/** Surface uuids: cmux addresses everything by uuid, and a `kind:N` ref that
 *  misses its handle registry silently resolves to the SELECTED workspace. */
const CMUX_SELF = "11111111-1111-4111-8111-111111111111";
const CMUX_AGENT = "22222222-2222-4222-8222-222222222222";
const CMUX_AGENT_2 = "33333333-3333-4333-8333-333333333333";
const CMUX_WORKSPACE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CMUX_AGENT_PID = 68043;
const CMUX_AGENT_2_PID = 68044;

/**
 * A cmux peer for the TUI, plus the CMUX_* environment stage finds it by. The
 * payloads are cmux's own: the `{"ok":true,"result":…}` envelope, a
 * `system.top` process join (the ONLY way a hand-typed agent can be seen), and
 * `terminal.paste`'s partial-success answer.
 */
function startCmuxHost(options: { paste?: Record<string, unknown>; secondAgent?: boolean } = {}) {
  const paste = options.paste ?? { submitted: true };
  const socketPath = path.join(os.tmpdir(), `sc${process.pid}-${(hostSeq += 1)}.sock`);
  const calls: HostCall[] = [];
  const surface = (id: string, index: number) => ({
    id,
    ref: `surface:${index}`,
    type: "terminal",
    title: "zsh",
    requested_working_directory: "/tmp/fixture",
    // The hand-typed case: cmux never launched this agent, so nothing but the
    // live process betrays it.
    resume_binding: null,
  });
  const agentPids = (pid: number) => ({ cmux_process_pids: [pid], foreground_pgids: [pid] });
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(socket, chunk) {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line === "") {
            continue;
          }
          const req = JSON.parse(line) as {
            id: string;
            method: string;
            params: HostCall["params"];
          };
          calls.push({ method: req.method, params: req.params });
          const result =
            req.method === "surface.list"
              ? {
                  workspace_id: CMUX_WORKSPACE,
                  surfaces: [
                    surface(CMUX_SELF, 1),
                    surface(CMUX_AGENT, 2),
                    ...(options.secondAgent ? [surface(CMUX_AGENT_2, 3)] : []),
                  ],
                }
              : req.method === "system.top"
                ? {
                    coding_agents: [
                      {
                        id: "claude",
                        display_name: "Claude Code",
                        resources: {
                          pids: options.secondAgent
                            ? [CMUX_AGENT_PID, CMUX_AGENT_2_PID]
                            : [CMUX_AGENT_PID],
                        },
                      },
                    ],
                    windows: [
                      {
                        workspaces: [
                          {
                            panes: [
                              {
                                surfaces: [
                                  {
                                    ...surface(CMUX_SELF, 1),
                                    cmux_process_pids: [],
                                    foreground_pgids: [],
                                  },
                                  { ...surface(CMUX_AGENT, 2), ...agentPids(CMUX_AGENT_PID) },
                                  ...(options.secondAgent
                                    ? [
                                        {
                                          ...surface(CMUX_AGENT_2, 3),
                                          ...agentPids(CMUX_AGENT_2_PID),
                                        },
                                      ]
                                    : []),
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  }
                : req.method === "terminal.paste"
                  ? paste
                  : {};
          try {
            socket.write(`${JSON.stringify({ ok: true, id: req.id, result })}\n`);
          } catch {
            // The client gave up (or the test tore the host down) first.
          }
        }
      },
    },
  });
  const restoreEnv = claimHostEnv({
    // herdr is detected FIRST (it runs inside cmux, so its pane is the inner
    // target), so this half is not optional: without it a developer's live
    // HERDR_* environment would win over this peer.
    STAGE_NO_HERDR: "1",
    CMUX_SOCKET_PATH: socketPath,
    CMUX_SURFACE_ID: CMUX_SELF,
    // Stale on purpose: the client must resolve the workspace from the server.
    CMUX_WORKSPACE_ID: "stale-workspace-id",
  });
  stopHost = () => {
    server.stop(true);
    fs.rmSync(socketPath, { force: true });
    restoreEnv();
  };
  return { calls, methods: () => calls.map((call) => call.method) };
}

/** One agent.list row, in herdr's own JSON shape. */
function agentRow(paneId: string, extra: Record<string, unknown> = {}) {
  return {
    agent: "claude",
    agent_status: "idle",
    pane_id: paneId,
    tab_id: SELF.tabId,
    workspace_id: SELF.workspaceId,
    ...extra,
  };
}

/** One comment on README.md, with the review list open over it. */
async function reviewWithOneComment(repoOptions?: { width: number }) {
  const app = await launchApp(seedTwoDirtyFiles(), repoOptions);
  harness = app;
  await openCombinedSelect(app, "# fixture changed");
  await leaveComment(app, "first note");
  await app.waitForText("(1 total)");
  await app.type("#");
  await app.waitForText("review comments (1)");
  return app;
}

/** A repo with two dirty files, so the combined diff has more than one. */
function seedTwoDirtyFiles() {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write(
    "src/app.ts",
    ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]
      .map((word) => `const ${word} = 2;`)
      .join("\n") + "\n",
  );
  repo.write("README.md", "# fixture changed\n");
  return repo;
}

/**
 * Focus the whole-working-tree diff (several files), open select mode, and
 * step onto the first CONTENT row — the cursor materializes on the hunk
 * header, which carries no line number to anchor a comment to.
 */
async function openCombinedSelect(app: AppHarness, marker: string) {
  await app.waitForText("[2] Files");
  await app.press("1");
  await app.waitForText(marker);
  // l, not enter: on the STATUS panel enter is the recent-repos picker
  // (status.recentRepos shadows list.open there), so l/→ is the way in.
  await app.press("0"); // focus the diff — v lives in the main context
  await app.press("v");
  await app.waitForText("v anchor");
  await app.press("j");
}

/** c → type into the INLINE composer → ctrl+s. Waits on the composer's own
 *  footer, not a title: "nothing to comment on" contains the title's text, and
 *  the footer is the only thing that proves the textarea is live. */
async function leaveComment(app: AppHarness, body: string) {
  await app.press("c");
  // "esc cancel" is in BOTH composers' footers: the inline card's, and the
  // modal a deletion-only anchor falls back to (no new-side row to attach a
  // card to). Waiting on the shared text keeps this helper usable for either.
  await app.waitForText("esc cancel");
  await app.type(body);
  await app.press("s", { ctrl: true });
}

test("c on a file view records a comment against that file's line", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`);
  repo.write("zz.txt", lines.join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -qm "add zz"');
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("E");
  await harness.waitForText("▸  src/");
  await harness.press(">");
  await harness.waitForText("zz.txt (file)");
  await harness.waitForText("line 01");
  await harness.press("RETURN");

  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("j"); // line 02
  await leaveComment(harness, "rename this");
  await harness.waitForText("commented zz.txt:2 (1 total)");
  // The mode STAYS OPEN (unlike yank): c reaches mainSelect.comment again
  // rather than global's c, which would open the commit modal.
  await harness.press("j");
  await leaveComment(harness, "and this");
  await harness.waitForText("commented zz.txt:3 (2 total)");

  // # reaches the list from INSIDE select mode: mainSelect isolates the key
  // chain, so the row is repeated there rather than left to `global`.
  await harness.type("#");
  await harness.waitForText("review comments (2)");
  const list = harness.screen();
  expect(list).toContain("zz.txt  (2)");
  expect(list).toContain("rename this");
});

test("the list quotes every anchored line above the comment, and wraps the comment", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1).padStart(2, "0")}`);
  repo.write("zz.txt", lines.join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -qm "add zz"');
  harness = await launchApp(repo, { width: 120 });
  await harness.waitForText("[2] Files");
  await harness.press("E");
  await harness.waitForText("▸  src/");
  await harness.press(">");
  await harness.waitForText("zz.txt (file)");
  await harness.waitForText("line 01");
  await harness.press("RETURN");

  // Anchor a THREE-line range: the list used to quote two and hide the rest
  // behind a "… 1 more line" row.
  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press("v");
  await harness.press("j");
  await harness.press("j");
  // Long enough that one row cannot hold it — the list wraps rather than
  // clipping, because losing the tail of a review note is the one thing an
  // index of review notes must not do.
  const body =
    "this identifier is reused three lines further down and the two uses mean " +
    "different things, which is the whole reason this reads wrong";
  await leaveComment(harness, body);
  await harness.waitForText("(1 total)");

  await harness.type("#");
  await harness.waitForText("review comments (1)");
  // Scope every assertion to the MODAL. The same comment renders as an inline
  // card in the diff behind it, and the quoted lines are the file's own — a
  // whole-frame toContain here passes on the background and proves nothing.
  const rows = harness.screen().split("\n");
  const top = rows.findIndex((row) => row.includes("review comments (1)"));
  const bottom = rows.findIndex((row, i) => i > top && row.includes("enter go to line"));
  expect(top).toBeGreaterThan(-1);
  expect(bottom).toBeGreaterThan(top);
  const modal = rows.slice(top, bottom);

  // Every anchored line is quoted, and nothing is elided.
  expect(modal.some((row) => row.includes("line 01"))).toBe(true);
  expect(modal.some((row) => row.includes("line 02"))).toBe(true);
  expect(modal.some((row) => row.includes("line 03"))).toBe(true);
  expect(modal.some((row) => row.includes("more line"))).toBe(false);

  // The comment survives whole, across however many rows it needs.
  expect(modal.join(" ").replace(/\s+/g, " ")).toContain(
    "different things, which is the whole reason this reads wrong",
  );

  // Code first, comment under it — the order the inline card reads in.
  const lastQuoted = modal.findLastIndex((row) => row.includes("line 03"));
  const commentStart = modal.findIndex((row) => row.includes("this identifier is reused"));
  expect(commentStart).toBeGreaterThan(lastQuoted);
});

test("# opens the list from select mode, and closing it returns to the diff", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  // leaveComment's `c` only reaches the comment modal from INSIDE select mode
  // (outside, c is global.commit), so getting here proves the mode is open —
  // the footer can't: it shows the notice, not the hints, right after a save.
  await leaveComment(harness, "from inside the mode");
  await harness.waitForText("(1 total)");

  await harness.type("#");
  await harness.waitForText("review comments (1)");

  // # again closes it and the DIFF comes back (not an empty pane), so reviewing
  // resumes. Proved by BEHAVIOUR, not the footer: once a notice has fired it
  // owns the footer line for the rest of the run, so hint text says nothing
  // about the live context. `c` reaching the comment modal can only happen in
  // select mode — outside it, c is global.commit.
  await harness.type("#");
  await harness.waitForGone("review comments (1)");
  await harness.waitForText("# fixture changed");
  await harness.press("v");
  await harness.press("c");
  const resumed = await harness.waitForText("esc cancel");
  // A comment composer, inline or the deletion-anchor modal — either proves c
  // reached mainSelect.comment and not global.commit, which is the point.
  expect(
    resumed.includes("what should the agent change here?") || resumed.includes("comment on "),
  ).toBe(true);
});

test("the composer on a CREATED file opens undocked, and stays on screen", async () => {
  // A created file renders stacked inside a split pane (resolveFileLayout), so
  // its cards do NOT dock to a right column — they wrap at the full width and
  // are shorter than a docked card would be. MainPane sizes the scroll-follow
  // from the CURSOR'S FILE for that reason: sized from the pane's layout, a
  // long draft on the last line opens below the fold, focused but invisible.
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("fresh.ts", ["const one = 1;", "const two = 2;"].join("\n") + "\n");
  harness = await launchApp(repo, { width: 170, height: 24 });
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("const two = 2;"); // the content, not the sidebar row
  await harness.press("0");
  await harness.press("v");
  await harness.waitForText("v anchor");
  await harness.press(">"); // the LAST row of the file — the case that scrolled off

  await leaveComment(harness, "a draft long enough to wrap across several rows of the card body");
  await harness.waitForText("commented fresh.ts:2 (1 total)");
  // The card is on screen where the cursor is, full width (undocked).
  expect(harness.screen()).toContain("a draft long enough to wrap");
});

test("j crosses into the next file and the comment names THAT file", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");

  // README.md is the first file (hunk header + one deletion + one addition);
  // five more steps land well inside src/app.ts, the SECOND file.
  await harness.type("jjjjj");
  await leaveComment(harness, "second file");
  await harness.waitForText("commented src/app.ts:");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  expect(harness.screen()).toContain("src/app.ts  (1)");
});

test("an anchored range records start-end and the list shows it", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");

  // Into src/app.ts, then anchor across two of its rows.
  await harness.type("jjj");
  await harness.press("v"); // anchor
  await harness.waitForText("v clear anchor");
  await harness.press("j");
  await leaveComment(harness, "spans two lines");
  // The RANGE is recorded — the notice names both ends.
  await harness.waitForText("(1 total)");
  expect(harness.screen()).toMatch(/commented src\/app\.ts:\d+-\d+/);
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  // The list shows the range by QUOTING every line in it, one per row, rather
  // than repeating "3-4" beside the comment — the line numbers on those rows
  // are the same fact, so the badge was saying it twice.
  const rows = harness.screen().split("\n");
  const top = rows.findIndex((row) => row.includes("review comments (1)"));
  const bottom = rows.findIndex((row, i) => i > top && row.includes("enter go to line"));
  const modal = rows.slice(top, bottom);
  // Both ends of the range are quoted, each on its own row.
  expect(modal.some((row) => row.includes("const charlie"))).toBe(true);
  expect(modal.some((row) => row.includes("const delta"))).toBe(true);
  expect(modal.some((row) => row.includes("spans two lines"))).toBe(true);
});

test("y copies the whole review and names the counts", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "first note");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("y");
  // The bytes are unobservable here (OSC 52 → stdout); serializeReview's exact
  // output is pinned by the unit tests below.
  await harness.waitForText("copied review — 1 comment in 1 file");
});

test("without an agent host the review list neither advertises nor dispatches s", async () => {
  setBindingAvailability(["review.send"]);
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "first note");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  const list = await harness.waitForText("review comments (1)");
  // The strip derives from the live table, so an unavailable binding drops out
  // of it rather than advertising a key that would do nothing.
  expect(list).toContain("y copy");
  expect(list).not.toContain("s send");
  // Behavioural, because a notice would hide footer hints anyway: the key is
  // inert, so the list and its comment survive the press untouched.
  await harness.press("s");
  const after = harness.screen();
  expect(after).toContain("review comments (1)");
  expect(after).not.toContain("sent review");
});

test("with a host available s is advertised, and degrades to the clipboard when it cannot connect", async () => {
  setBindingAvailability([]);
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "first note");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  const list = await harness.waitForText("review comments (1)");
  expect(list).toContain("s send to agent");
  // The hint strip WRAPS at this width (it is derived from the live table, so
  // its length moves with availability and config overrides). The wrapped
  // remainder must survive: contextChain has no `review` branch, so this strip
  // is the only place the list ever states how to close itself.
  const rowOf = (needle: string) => rows(list).findIndex((line) => line.includes(needle));
  expect(rowOf("y copy")).toBeGreaterThan(-1);
  expect(rowOf("esc back")).toBeGreaterThan(rowOf("y copy"));
  // The harness sets STAGE_NO_HOST=1, so the binding is live but no socket is
  // ever opened: the send falls back and says why, in one line.
  await harness.press("s");
  await harness.waitForText("✗ no agent host — copied instead");
});

test("s sends the review to the agent next door, never to stage's own pane", async () => {
  const host = startAgentHost([
    // Stage launched FROM an agent pane inherits that pane's HERDR_PANE_ID, so
    // our own row is in agent.list — and first. A send aimed at the raw list
    // would type the review into the pane the reviewer is sitting in.
    agentRow(SELF.paneId),
    agentRow("w1:p2", { name: "next door" }),
  ]);
  const app = await reviewWithOneComment();

  await app.press("s");
  await app.waitForText("sent review to next door — 1 comment in 1 file");
  // Resolve, pre-flight the pane, type the review, press Enter separately (the
  // paste race — see src/host/herdr.ts), then the best-effort focus.
  expect(host.methods()).toEqual([
    "agent.list",
    "agent.get",
    "pane.send_input",
    "pane.send_input",
    "agent.focus",
  ]);
  const prompt = host.calls[2]!.params as { pane_id: string; text: string };
  expect(prompt.pane_id).toBe("w1:p2");
  // NO leading separator: what the agent receives starts with the brief. A
  // newline here would put a blank first line in every send to soften a weld
  // that only happens when the target's composer already had a draft in it.
  expect(prompt.text.startsWith("Code review of")).toBe(true);
  expect(prompt.text).toContain("README.md:");
  expect(prompt.text).toContain("first note");
  // The Enter is its own request, carrying no text of its own…
  expect(host.calls[3]!.params).toEqual({ pane_id: "w1:p2", text: "", keys: ["Enter"] });
  // …and the focus lands on the pane we sent to, not on us.
  expect(host.calls[4]!.params).toEqual({ target: "w1:p2" });
  // The list stays up under the notice — a send is not a way out of the review.
  expect(app.screen()).toContain("review comments (1)");
});

test("no agent in this workspace falls back to the clipboard and says so", async () => {
  // Same workspace holds only us; the other row is a FOREIGN workspace, which
  // is dropped rather than offered.
  const host = startAgentHost([
    agentRow(SELF.paneId),
    agentRow("w9:p1", { tab_id: "w9:t1", workspace_id: "w9" }),
  ]);
  const app = await reviewWithOneComment();

  await app.press("s");
  await app.waitForText("✗ no agent in this workspace — copied instead");
  expect(host.methods()).toEqual(["agent.list"]);
});

test("two candidates open the picker; esc puts the review list back", async () => {
  // NEITHER is in our tab, so the tab rule cannot narrow to one and the
  // reviewer picks. (One of them in w1:t1 would resolve as sole-in-tab and
  // send straight there — that is the rule, not a gap.)
  const host = startAgentHost([
    agentRow("w1:p2", { name: "alpha", tab_id: "w1:t2" }),
    agentRow("w1:p3", { name: "beta", tab_id: "w1:t3" }),
  ]);
  const app = await reviewWithOneComment();

  await app.press("s");
  const picker = await app.waitForText("Send review to");
  expect(picker).toContain("alpha · w1:t2/w1:p2 · idle");
  expect(picker).toContain("beta · w1:t3/w1:p3 · idle");
  // The picker took the one modal slot, so the list is gone from the screen.
  expect(picker).not.toContain("review comments (1)");

  await app.press("ESCAPE");
  // Restored — and the toggle AGREES with what is on screen: a picker that
  // nulled the slot without telling the opener would leave `#` a dead press.
  await app.waitForText("review comments (1)");
  await app.type("#");
  await app.waitForGone("review comments (1)");
  // Nothing was sent: dismissing the picker is not a send.
  expect(host.methods()).toEqual(["agent.list"]);
});

test("picking from the menu sends to THAT agent and returns to the list", async () => {
  const host = startAgentHost([
    agentRow("w1:p2", { name: "alpha", tab_id: "w1:t2" }),
    agentRow("w1:p3", { name: "beta", tab_id: "w1:t3" }),
  ]);
  const app = await reviewWithOneComment();

  await app.press("s");
  await app.waitForText("Send review to");
  await app.press("j"); // beta
  await app.press("RETURN");
  await app.waitForText("sent review to beta — 1 comment in 1 file");
  const after = app.screen();
  // enter closes the picker itself (the menu gate does not) and the list the
  // picker evicted comes back.
  expect(after).not.toContain("Send review to");
  expect(after).toContain("review comments (1)");
  expect(host.methods()).toEqual([
    "agent.list",
    "agent.get",
    "pane.send_input",
    "pane.send_input",
    "agent.focus",
  ]);
  expect((host.calls[2]!.params as { pane_id: string }).pane_id).toBe("w1:p3");
});

test("a late agent list never evicts the modal the reviewer opened meanwhile", async () => {
  // agent.list is a round trip with its own budget; the modal slot holds ONE
  // modal. A picker opened blind on the answer takes over whatever the reviewer
  // moved on to — and then sends a review they had walked away from.
  const host = startAgentHost([agentRow("w1:p2", { name: "alpha" }), agentRow("w1:p3")], {
    "agent.list": 250,
  });
  const app = await reviewWithOneComment();

  await app.press("s");
  // `#`, not esc: back-to-back the harness delivers esc as one sequence with
  // the next key (esc+, reads as alt+,), which would swallow the settings open.
  await app.type("#"); // leave the review list…
  await app.press("h"); // …and select mode, whose chain is isolated from global
  await app.press(";"); // …then open settings in the list's place
  await app.waitForText("Settings");
  // Let the answer land: the guard runs in the promise continuation, no render
  // needed, so what follows sees the slot the reviewer is actually looking at.
  await Bun.sleep(400);

  // Behavioural, not a screenshot: tab is the SETTINGS gate's section switch.
  // With the picker in the slot the menu gate swallows it and the settings
  // modal is gone entirely.
  await app.press("TAB");
  // waitForText, not a bare screen() read: the section switch is a re-render,
  // and reading the frame in the same tick catches the modal pre-update.
  const after = await app.waitForText("▌ Options");
  expect(after).not.toContain("Send review to");
  // …and nothing was sent behind the reviewer's back.
  expect(host.methods()).toEqual(["agent.list"]);
});

test("a second s during the picked send does not send the review twice", async () => {
  // After the pick the list is back on screen and the write is still in
  // flight with no notice yet, so `s` looks inert — the guard has to outlive
  // sendReview itself, which returned the moment the picker opened.
  const host = startAgentHost([agentRow("w1:p2", { name: "alpha" }), agentRow("w1:p3")], {
    "pane.send_input": 300,
  });
  const app = await reviewWithOneComment();

  await app.press("s");
  await app.waitForText("Send review to");
  await app.press("RETURN"); // alpha; the write is now in flight
  await app.waitForText("review comments (1)");
  await app.press("s"); // the impatient second press
  await app.waitForText("sent review to alpha");
  await Bun.sleep(300);

  expect(host.methods()).toEqual([
    "agent.list",
    "agent.get",
    "pane.send_input",
    "pane.send_input",
    "agent.focus",
  ]);
});

test("s with an empty review says so without touching the host", async () => {
  const host = startAgentHost([agentRow("w1:p2")]);
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.type("#");
  await harness.waitForText("review comments (0)");
  await harness.press("s");
  await harness.waitForText("no review comments to send");
  expect(host.methods()).toEqual([]);
});

test("inside cmux, s delivers the review as ONE terminal.paste to the agent's surface", async () => {
  const host = startCmuxHost();
  const app = await reviewWithOneComment();

  await app.press("s");
  await app.waitForText("sent review to Claude Code — 1 comment in 1 file");
  // ONE survey (list + top answers both who we are and who is sendable), the
  // same join re-run as the pre-flight, the one write, then the best-effort
  // focus. Exactly six hops: a seventh — a separate self() re-reading the
  // workspace surface.list already returned — is dead latency on a socket
  // served by cmux's main actor, and the leg most likely to blow the 2s
  // transport budget and turn a resolved send into a clipboard fallback.
  //
  // The pre-flight is not decoration: if the agent exited since the survey, the
  // surface is a shell prompt and the submit key would EXECUTE the review.
  expect(host.methods()).toEqual([
    "surface.list",
    "system.top",
    "surface.list",
    "system.top",
    "terminal.paste",
    "surface.focus",
  ]);
  // `cmux send` (surface.send_text) rewrites every newline to a raw CR, so a
  // multi-comment review would arrive as a dozen separate turns.
  expect(host.methods()).not.toContain("surface.send_text");
  const paste = host.calls.find((call) => call.method === "terminal.paste")!.params as {
    surface_id: string;
    workspace_id: string;
    text: string;
    submit_key: string;
  };
  expect(paste.surface_id).toBe(CMUX_AGENT);
  // From the server's own answer, never from the STALE CMUX_WORKSPACE_ID the
  // helper puts in the environment.
  expect(paste.workspace_id).toBe(CMUX_WORKSPACE);
  expect(paste.submit_key).toBe("return");
  expect(paste.text.startsWith("Code review of")).toBe(true);
  expect(paste.text).toContain("first note");
  // …and the focus lands on the surface we sent to, not on us.
  expect(host.calls.at(-1)!.params).toEqual({ surface_id: CMUX_AGENT });
  expect(app.screen()).toContain("review comments (1)");
});

test("the cmux picker rows carry the SHORT handle, with no dangling separator", async () => {
  // Two agents in the same cmux PANE as us: the reviewer picks, because the tab
  // tier is deliberately unreachable under cmux's mapping (src/host/cmux.ts).
  // This case is about the PICKER ROWS; the mapping that makes the tier
  // unreachable — a hidden agent stacked in our own pane losing to the visible
  // one next door — is guarded in src/host/cmux.test.ts, where the fixtures
  // carry the pane ids that make the wrong mapping expressible.
  startCmuxHost({ secondAgent: true });
  const app = await reviewWithOneComment();

  await app.press("s");
  const picker = await app.waitForText("Send review to");
  // Both ids are the same 36-char surface uuid, so the row renders cmux's own
  // `surface:N` handle — and cmux reports no status at all, which must not leave
  // a trailing " · " behind the name.
  expect(picker).toContain("Claude Code · surface:2");
  expect(picker).toContain("Claude Code · surface:3");
  expect(picker).not.toContain("surface:2 ·");
  expect(picker).not.toContain(CMUX_AGENT);
});

test("a cmux paste that could not be submitted says so, and does not re-copy the review", async () => {
  const host = startCmuxHost({
    paste: { submitted: false, submit_error: "input_queue_full", surface_id: CMUX_AGENT },
  });
  const app = await reviewWithOneComment();

  await app.press("s");
  // The text IS in the composer, so this is neither "sent" nor a failure: the
  // clipboard fallback would invite pasting the review on top of itself.
  const after = await app.waitForText("unsent (input_queue_full)");
  expect(after).toContain("review is in Claude Code's composer");
  // The clipboard is unobservable here (OSC 52 → stdout); what IS observable is
  // that the fallback wording never appears.
  expect(after).not.toContain("copied instead");
  expect(host.methods().filter((method) => method === "terminal.paste")).toHaveLength(1);
});

test("e edits a comment's body in place", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "original");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("e");
  // e JUMPS to the commented line and reopens the composer THERE — editing
  // reads like writing. The list closes; the card becomes a textarea holding
  // the body, so nothing is retyped.
  await harness.waitForGone("review comments (1)");
  const composer = await harness.waitForText("esc cancel");
  expect(composer).toContain("original");
  await harness.type("EXTRA");
  await harness.press("s", { ctrl: true });
  await harness.waitForText("updated comment");
  // REPLACED, not appended: still one comment, now carrying both fragments.
  await harness.type("#");
  const list = await harness.waitForText("review comments (1)");
  expect(list).toContain("originalEXTRA");
});

test("enter refuses a comment left on the STAGED copy of a path", async () => {
  // One path in BOTH working-tree sections: staged is HEAD→index, so its
  // new-side numbers are index-side and the unstaged edit above them means
  // they no longer name the same lines on disk.
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", "const staged = 1;\nconst tail = 1;\n");
  repo.git("add src/app.ts");
  repo.write("src/app.ts", "const added = 0;\nconst staged = 1;\nconst tail = 1;\n");
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("STAGED CHANGES");
  await harness.press("0");
  await harness.press("v");
  await harness.waitForText("v anchor");

  // Walk down into the STAGED section (it renders after the unstaged one).
  await harness.type("jjjjjjjj");
  // Body deliberately shares no words with the notice: otherwise the list row
  // itself would satisfy the assertion and the test would pass vacuously.
  await leaveComment(harness, "look at this");
  await harness.waitForText("(1 total)");

  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("RETURN");
  // Refused, not silently opened at an index-side line. This only fires for
  // origin === "index", so it also proves the comment landed in the STAGED
  // section — had it landed in the unstaged one, enter would have jumped.
  await harness.waitForText("its lines are index-side");
  // Still on the list: the mask only closes on a jump that actually happens.
  expect(harness.screen()).toContain("review comments (1)");
});

test("d confirms before deleting, and the last deletion shows the empty state", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "doomed");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("d");
  // The confirm names the comment under the CURSOR — assert that before y.
  const confirm = await harness.waitForText("Delete comment?");
  expect(confirm).toContain("README.md:");
  await harness.press("y");
  await harness.waitForText("deleted comment (0 left)");
  await harness.waitForText("nothing yet — v in a diff, then c");
});

test("comments survive a refresh that restages the file they sit on", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "still here");
  await harness.waitForText("(1 total)");
  // `h`, not esc: BACK is [esc, h, ←], and back-to-back with the next key
  // the harness delivers esc as ONE sequence (esc+2 reads as alt+2), which
  // swallows the jump. Not `q` either — that is inert in this mode by design.
  await harness.press("h");

  // Stage README.md: the status view rebuilds with the file in a different
  // section, which is a REFRESH, not a reason to lose the review.
  await harness.press("2");
  await harness.press(" ");
  await harness.waitForText("staged README.md");
  await harness.waitForText("1 staged");

  await harness.type("#");
  await harness.waitForText("review comments (1)");
  expect(harness.screen()).toContain("README.md  (1)");
});

test("enter on a worktree comment opens the file; a commit comment is refused", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await leaveComment(harness, "worktree note");
  await harness.waitForText("(1 total)");
  await harness.type("#");
  await harness.waitForText("review comments (1)");
  await harness.press("RETURN");
  // The modal closes and the commented file opens as its own view.
  await harness.waitForGone("review comments (1)");
  await harness.waitForText("README.md (file)");
  // Drop the jump mask before navigating: it survives a panel focus change on
  // purpose (a jump chain is not a navigation), so the commits panel would
  // otherwise open its commit behind it.
  await harness.press("h");
  await harness.waitForGone("README.md (file)");

  // A comment left on a COMMIT diff addresses lines that need not mean the
  // same thing in today's worktree, so the jump refuses.
  await harness.press("4");
  await harness.waitForText("initial commit");
  await harness.press("0");
  await harness.waitForText("Author:");
  await harness.press("v");
  // No "v anchor" wait here: the previous notice still owns the footer row.
  // leaveComment's own wait is the check — global's c would open the COMMIT
  // modal instead, whose CTA row differs.
  await harness.press("j");
  await leaveComment(harness, "history note");
  await harness.waitForText("(2 total)");
  await harness.type("#");
  await harness.waitForText("review comments (2)");
  await harness.press(">"); // the commit comment sorts last (src/app.ts)
  await harness.press("RETURN");
  await harness.waitForText("comment was made on a non-worktree diff");
});

test("the cursor reaches the last file of a large combined diff", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  for (let index = 0; index < 24; index += 1) {
    repo.write(`f${String(index).padStart(2, "0")}.txt`, `seed ${index}\n`);
  }
  repo.git("add -A");
  repo.git('commit -qm "many files"');
  for (let index = 0; index < 24; index += 1) {
    repo.write(`f${String(index).padStart(2, "0")}.txt`, `changed ${index}\n`);
  }
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "seed 0");

  // > jumps past the windowed viewport; the cursor slice must MOUNT the
  // destination, not leave it a spacer.
  await harness.press(">");
  await harness.waitForText("changed 23");
  await leaveComment(harness, "last file");
  await harness.waitForText("commented f23.txt:1 (1 total)");
});

/** The frame's rows, so a card can be asserted to sit under its ANCHOR row
 *  rather than merely somewhere on screen. */
function rows(screen: string): string[] {
  return screen.split("\n");
}

test("the inline card renders under the commented line, in that file only", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Two dirty files whose NEW-side line numbers overlap 1..5, with distinct
  // text per line: a card routed by line number alone (or broadcast to every
  // body instead of forwarded by file id) appears under the wrong file too.
  repo.write(
    "README.md",
    ["readme A", "readme B", "readme C", "readme D", "readme E"].join("\n") + "\n",
  );
  repo.write("src/app.ts", ["app A", "app B", "app C", "app D", "app E"].join("\n") + "\n");
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "readme A");

  // > lands on the LAST row of the last file: src/app.ts's new-side line 5.
  await harness.press(">");
  await harness.waitForText("app E");
  await leaveComment(harness, "the last line");
  await harness.waitForText("commented src/app.ts:5 (1 total)");

  const screen = await harness.waitForText("5 · the last line");
  const lines = rows(screen);
  // Directly UNDER its anchor — the card is a row inserted after it, not a
  // decoration floating elsewhere in the stream.
  const anchor = lines.findIndex((line) => line.includes("app E"));
  expect(anchor).toBeGreaterThan(-1);
  expect(lines[anchor + 1]).toContain("5 · the last line");
  // README.md also renders a new-side line 5; nothing follows it.
  const other = lines.findIndex((line) => line.includes("readme E"));
  expect(lines[other + 1] ?? "").not.toContain("the last line");
});

test("cards render in both files of a combined diff, and the files panel badges them", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");

  // < is the first content row of the stream (README.md), > the last
  // (src/app.ts) — one comment in each file.
  await harness.press(">");
  await leaveComment(harness, "tail note");
  await harness.waitForText("(1 total)");
  // < lands on README.md's DELETION row, which anchors no card (old-side
  // numbers); one more step reaches its addition.
  await harness.press("<");
  await harness.press("j");
  await leaveComment(harness, "head note");
  await harness.waitForText("(2 total)");

  const screen = await harness.waitForText("· head note");
  expect(screen).toContain("· tail note");

  // The sidebar badges both commented paths.
  const sidebar = sidebarOf(screen).split("\n");
  expect(sidebar.find((line) => line.includes("README.md"))!).toContain("(1)");
  expect(sidebar.find((line) => line.includes("src/app.ts"))!).toContain("(1)");
});

test("the files panel reserves the badge's width, so +/- stays right-aligned", async () => {
  // ONE commented file and one uncommented one — the badge must join the
  // statsWidth measurement or statsSection under-reserves and the +/- column
  // goes ragged. Badging BOTH rows cannot show this: an under-reservation
  // shifts the two equally and every comparison between them stays true.
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");

  // < is README.md's deletion row (old-side, anchors no card); one step down
  // reaches its addition. src/app.ts is left uncommented.
  await harness.press("<");
  await harness.press("j");
  await leaveComment(harness, "head note");
  const screen = await harness.waitForText("(1 total)");

  const sidebar = sidebarOf(screen).split("\n");
  const readme = sidebar.find((line) => line.includes("README.md"))!;
  const app = sidebar.find((line) => line.includes("src/app.ts"))!;
  expect(app).not.toContain("(");
  // Both rows keep their FULL +/- text: under-reservation clips the badged
  // row's stats out of the panel entirely.
  expect(readme.trimEnd()).toMatch(/\(1\) \+\d+ -\d+$/);
  expect(app.trimEnd()).toMatch(/[^)] \+\d+ -\d+$/);
  // …and the column is right-aligned across the two, badge or no badge.
  expect(readme.trimEnd().length).toBe(app.trimEnd().length);
});

test("two comments on one line render two cards, and deleting one removes it", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("src/app.ts", ["app A", "app B", "app C"].join("\n") + "\n");
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "app A");

  await harness.press(">"); // last row: src/app.ts new-side line 3
  await harness.waitForText("app C");
  await leaveComment(harness, "first card");
  await harness.waitForText("(1 total)");
  await leaveComment(harness, "second card");
  await harness.waitForText("(2 total)");

  const both = await harness.waitForText("3 · second card");
  const lines = rows(both);
  const anchor = lines.findIndex((line) => line.includes("app C"));
  // Append order, both under the one anchor row.
  expect(lines[anchor + 1]).toContain("3 · first card");
  expect(lines[anchor + 2]).toContain("3 · second card");

  // Delete the one under the list cursor (the newest): its card goes, the
  // other stays — the stream re-renders from the surviving comment alone.
  await harness.type("#");
  await harness.waitForText("review comments (2)");
  await harness.press("d");
  await harness.waitForText("Delete comment?");
  await harness.press("y");
  await harness.waitForText("deleted comment (1 left)");
  await harness.type("#"); // back to the diff
  // NOT waitForGone("second card"): the delete already removed that text from
  // the LIST, so it resolves before the mask closes and the assertion below
  // then runs against the list (which renders "3  first card", no separator).
  // Gate on the mask actually being down, then on the CARD's own format.
  await harness.waitForGone("review comments (1)");
  const after = await harness.waitForText("3 · first card");
  expect(after).not.toContain("second card");
});

test("the select cursor steps OVER a card, and a yank across one omits its text", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("zz.txt", ["alpha", "bravo", "charlie"].join("\n") + "\n");
  repo.git("add zz.txt");
  repo.git('commit -qm "add zz"');
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("E");
  await harness.waitForText("▸  src/");
  await harness.press(">");
  await harness.waitForText("zz.txt (file)");
  await harness.waitForText("alpha");
  await harness.press("RETURN");

  // A file view, so the cursor opens on new-side line 1 and the card lands
  // BETWEEN the rows the range below spans.
  await harness.press("v");
  await harness.waitForText("v anchor");
  await leaveComment(harness, "leading note");
  await harness.waitForText("commented zz.txt:1 (1 total)");
  await harness.waitForText("1 · leading note");

  // v anchors on line 1; two j steps must land on "bravo" then "charlie" —
  // the card between them is not a selectable row, so the cursor skips it.
  // A card the cursor could rest on would make this yank two lines.
  await harness.press("v");
  await harness.press("j");
  await harness.press("j");
  await harness.press("o", { ctrl: true });
  await harness.waitForText("yanked 3 lines");
});

/** Every string the select-range background is painted behind, per frame row. */
function bandedRows(app: AppHarness): string[] {
  return app.setup
    .captureSpans()
    .lines.map((line) =>
      line.spans
        .filter((span) => sameColor(span.bg, CURSOR_BG))
        .map((span) => span.text)
        .join(""),
    )
    .filter((painted) => painted.trim() !== "");
}

test("a stack range bands the card it crosses; a split range never does", async () => {
  // MainPane must leave LineCursor.side UNDEFINED under stack. renderRow drops
  // the review card's range band the moment a side is DEFINED — in split the
  // band is one column wide while a card docks full width under the new-side
  // pane, so painting it would stripe both columns across content that is not
  // code. Set that side unconditionally and stack silently loses its card
  // banding: the reader's range would look like it stopped at the card.
  const bandOver = async (width: number) => {
    const repo = createFixtureRepo();
    seedBasicRepo(repo);
    repo.write("zz.txt", ["bandone", "bandtwo", "bandthree"].join("\n") + "\n");
    repo.git("add zz.txt");
    repo.git('commit -qm "add zz"');
    repo.write("zz.txt", ["bandone", "BANDTWO", "bandthree"].join("\n") + "\n");

    harness = await launchApp(repo, { width });
    // The working-tree diff, not a file view: only compact content honors the
    // layout setting (a file view is stack-rendered under any width).
    await harness.waitForText("[2] Files");
    await harness.press("1");
    await harness.waitForText("UNSTAGED CHANGES");
    await harness.press("0");
    await harness.press("v");
    await harness.waitForText("v anchor");
    await leaveComment(harness, "CARDMARKER");
    await harness.waitForText("· CARDMARKER");

    // Anchor on the commented line, then step DOWN past the card: the card row
    // now sits strictly inside the range.
    // (No footer wait between them: the "commented …" notice hides the hints.)
    await harness.press("v");
    await harness.press("j");
    // WAIT for the band, never sample straight after a press: `press` settles
    // with two synchronous renders, which is enough only while nothing async
    // intervenes — under contention the frame can be read mid-update, and this
    // read is spans, so there is no waitForText to hide behind.
    await harness.waitUntil(
      () => bandedRows(harness!).some((row) => row.includes("bandone")),
      "the range band is painted",
    );
    const painted = bandedRows(harness);
    const result = {
      code: painted.some((row) => row.includes("bandone")),
      card: painted.some((row) => row.includes("CARDMARKER")),
    };
    await harness.dispose();
    harness = null;
    return result;
  };

  // Stack: the band is the whole row, and the card is inside the selection.
  expect(await bandOver(120)).toEqual({ code: true, card: true });
  // Split: the same gesture, the same range — the card stays unpainted.
  expect(await bandOver(170)).toEqual({ code: true, card: false });
});

test("v after a search opens on the MATCH's file, not the first with that line", async () => {
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Both files change around new-side line 3; only src/app.ts has the needle.
  repo.write("README.md", ["# fixture", "one", "two", "three", "four"].join("\n") + "\n");
  repo.write(
    "src/app.ts",
    ["const one = 1;", "const two = 2;", "const NEEDLE = 3;", "const four = 4;"].join("\n") + "\n",
  );
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("1");
  await harness.waitForText("# fixture");
  await harness.press("0");

  await harness.press("/");
  await harness.waitForText("jump");
  await harness.type("NEEDLE");
  await harness.press("RETURN");
  await harness.waitForText("1/1");

  // v opens ON the current match. A bare line number does not identify a file:
  // README.md also renders a new-side line 3, and it comes first in the stream.
  await harness.press("v");
  await harness.waitForText("v anchor");
  await leaveComment(harness, "on the match");
  await harness.waitForText("commented src/app.ts:3 (1 total)");
});

test("the painted cursor band and the recorded line agree ACROSS a card", async () => {
  // Design §6 RISK #1, end to end and by the only evidence that settles it:
  // what the reader SEES highlighted (captureSpans — a char frame cannot see
  // the band) against what c records. The controller strides its own measured
  // row plan; MainPane paints rowBounds[cursor] against a geometry IT
  // measures. A card is a planned row, so a side measured without notes
  // indexes a different space, and every row below the card resolves one
  // card-height off — the band sits on "bravo" while c answers for "charlie",
  // and no count-based assertion can tell, because each side stays internally
  // consistent.
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  repo.write("zz.txt", "alpha\nbravo\ncharlie\n");
  repo.git("add zz.txt");
  repo.git('commit -qm "add zz"');
  harness = await launchApp(repo);
  await harness.waitForText("[2] Files");
  await harness.press("E");
  await harness.waitForText("▸  src/");
  await harness.press(">");
  await harness.waitForText("zz.txt (file)");
  await harness.waitForText("alpha");
  await harness.press("RETURN");

  await harness.press("v");
  await harness.waitForText("v anchor");
  // A card under line 1 — every row below it shifts by the card's height.
  await leaveComment(harness, "note on the first line");
  await harness.waitForText("commented zz.txt:1 (1 total)");
  await harness.waitForText("1 · note on the first line");

  // Two steps DOWN THROUGH the card: line 1 → 2 → 3.
  await harness.press("j");
  await harness.press("j");
  // The band carries its own gutter line number, so this pins BOTH ends of
  // the mapping: row 3 of the render, painting "charlie".
  expect(bandText(harness)).toMatch(/\b3\b\s+charlie$/);
  // …and the controller answers for the same line the band is on.
  await leaveComment(harness, "and the third");
  await harness.waitForText("commented zz.txt:3 (2 total)");
});

test("a collapsed explorer dir badges the comments underneath it", async () => {
  // The dir aggregate is a LOOKUP (the controller credits every ancestor of a
  // commented path), not a scan of the row's descendant items — the explorer
  // lists the whole repo, and a per-dir-row scan there is the quadratic shape
  // fileTree's single build pass was written to remove.
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo);
  await openCombinedSelect(harness, "# fixture changed");
  await harness.press(">"); // last row of the last file: src/app.ts
  await leaveComment(harness, "under a directory");
  await harness.waitForText("(1 total)");

  await harness.press("h"); // leave select mode — it isolates the key chain
  await harness.waitForGone("v anchor");
  await harness.press("E");
  const explorer = await harness.waitForText("▸  src/");
  const row = explorer.split("\n").find((line) => line.includes("▸  src/"))!;
  expect(row).toContain("(1)");
  // README.md is a sibling FILE with no comment — no phantom badge. Anchored
  // at line start so it matches the SIDEBAR's row: the main pane renders file
  // names too, and a substring search picks up whichever row it shares.
  const readmeRow = explorer.split("\n").find((line) => /^\s+(?:\S\S\s+)?README\.md/.test(line))!;
  expect(readmeRow).not.toContain("(1)");
});

test("# opens the review list and closes back to the previous content", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.press("2");
  // Files row 0 is README.md; its diff is what the mask must restore.
  await harness.waitForText("# fixture changed");

  await harness.type("#");
  await harness.waitForText("review comments (0)");
  expect(harness.screen()).toContain("nothing yet — v in a diff, then c");

  // Closing restores the diff that was under the mask — not the empty view.
  await harness.type("#");
  await harness.waitForGone("review comments (0)");
  await harness.waitForText("# fixture changed");
});

test("the review mask survives navigating to another panel", async () => {
  const repo = seedTwoDirtyFiles();
  harness = await launchApp(repo, { width: 170 });
  await harness.waitForText("[2] Files");
  await harness.type("#");
  await harness.waitForText("review comments (0)");

  // Every other main-pane mask (references, the jump view) clears on a
  // selection change; a review is about the session, so it stays.
  await harness.press("4");
  await harness.waitForText("[4] Commits");
  expect(harness.screen()).toContain("review comments (0)");
});

// ── unit: the handoff text (the clipboard is unobservable in the harness) ────

let nextId = 0;
function comment(
  path: string,
  start: number,
  end: number,
  body: string,
  anchor: AnchorLine[],
  extra: Partial<ReviewComment> = {},
): ReviewComment {
  return {
    id: (nextId += 1),
    path,
    fileId: `f:0:${path}`,
    origin: "worktree",
    start,
    end,
    side: "new",
    body,
    anchor,
    hidden: 0,
    jumpLine: start,
    ...extra,
  };
}

const anchorLine = (line: number, sign: string, code: string): AnchorLine => ({
  line,
  side: "new",
  sign,
  code,
});

test("serializeReview renders one comment as brief, location, body and anchor", () => {
  const text = serializeReview([
    comment("src/core/patch.ts", 42, 44, "drops the trailing newline", [
      anchorLine(42, "+", 'const lines = text.split("\\n");'),
      anchorLine(43, " ", "for (const line of lines) {"),
      anchorLine(44, " ", "  out.push(line);"),
    ]),
  ]);
  expect(text).toBe(
    [
      "Code review of 1 file, 1 comment. Address each.",
      "",
      "src/core/patch.ts:42-44 — drops the trailing newline",
      '    42 + const lines = text.split("\\n");',
      "    43   for (const line of lines) {",
      "    44     out.push(line);",
    ].join("\n"),
  );
});

test("serializeReview groups by first-commented file order across interleaving", () => {
  const first = comment("a.ts", 10, 10, "one", [anchorLine(10, "+", "a10")]);
  const second = comment("b.ts", 5, 5, "two", [anchorLine(5, "+", "b5")]);
  const third = comment("a.ts", 2, 2, "three", [anchorLine(2, "+", "a2")]);
  const text = serializeReview([first, second, third]);
  expect(text).toBe(
    [
      "Code review of 2 files, 3 comments. Address each.",
      "",
      // a.ts came first, and within it the lower line sorts first.
      "a.ts:2 — three",
      "    2 + a2",
      "",
      "a.ts:10 — one",
      "    10 + a10",
      "",
      "b.ts:5 — two",
      "    5 + b5",
    ].join("\n"),
  );
  expect(groupReviewComments([first, second, third]).map((group) => group.path)).toEqual([
    "a.ts",
    "b.ts",
  ]);
});

test("serializeReview renders a single-line location without a range", () => {
  const text = serializeReview([comment("x.ts", 88, 88, "off-by-one", [])]);
  expect(text).toContain("x.ts:88 — off-by-one");
  expect(text).not.toContain("88-88");
});

test("serializeReview indents multi-line bodies by two", () => {
  const text = serializeReview([
    comment("x.ts", 1, 1, "first line\nsecond line\nthird", [anchorLine(1, " ", "code")]),
  ]);
  expect(text).toContain("x.ts:1 — first line\n  second line\n  third\n    1   code");
});

test("serializeReview names an old-side selection as deleted lines", () => {
  const text = serializeReview([
    comment(
      "x.ts",
      7,
      9,
      "why was this dropped?",
      [{ line: 7, side: "old", sign: "-", code: "gone" }],
      {
        side: "old",
      },
    ),
  ]);
  expect(text).toContain("x.ts:7-9 (deleted lines) — why was this dropped?");
});

test("serializeReview marks a truncated anchor with the hidden count", () => {
  const anchor = Array.from({ length: 10 }, (_, index) =>
    anchorLine(index + 1, "+", `line ${index + 1}`),
  );
  const text = serializeReview([comment("x.ts", 1, 40, "too long", anchor, { hidden: 30 })]);
  expect(text).toContain("    10 + line 10");
  expect(text).toContain("    … (30 more lines)");
});

test("the hidden count is the rows dropped, not the line-number span", () => {
  // A range whose numbers are NOT one-per-row: 5 captured rows spanning lines
  // 1..40 (a collapsed gap inside the selection) with nothing dropped. Deriving
  // the count from end - start + 1 would invent 35 phantom lines.
  const anchor = [1, 2, 38, 39, 40].map((line) => anchorLine(line, " ", `line ${line}`));
  const text = serializeReview([comment("x.ts", 1, 40, "spans a gap", anchor)]);
  expect(text).not.toContain("more line");
});

test("serializeReview right-aligns the gutter per comment", () => {
  const text = serializeReview([
    comment("x.ts", 9, 100, "wide", [anchorLine(9, "+", "nine"), anchorLine(100, " ", "hundred")]),
  ]);
  // Widest number in THIS comment is three digits, so 9 pads to its width.
  expect(text).toContain("      9 + nine");
  expect(text).toContain("    100   hundred");
});

test("serializeReview returns the empty string for no comments", () => {
  expect(serializeReview([])).toBe("");
});

// ── unit: the anchor, over REAL renderer geometry ───────────────────────────

const theme = resolveTheme("github-dark-default", null);

/** One measured compact-diff geometry for a hand-written patch. */
function geometryFor(patch: string) {
  const file = patchToDiffFiles(patch, "t", newDiffViewBudget())[0]!;
  return selectGeometry(file, theme, 80, false, undefined, undefined);
}

test("selectRangeAnchor addresses the NEW side and captures the rendered code", () => {
  const geometry = geometryFor(
    [
      "diff --git a/t.txt b/t.txt",
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "+TWO",
      " three",
      "",
    ].join("\n"),
  );
  // Rows: hunk header, " one", "-two", "+TWO", " three".
  const anchored = selectRangeAnchor(geometry, 1, 3, 80, theme, 10)!;
  expect(anchored.side).toBe("new");
  expect(anchored.start).toBe(1);
  expect(anchored.end).toBe(2);
  // Each ROW keeps its own side, so the deletion still reads as one.
  expect(anchored.anchor).toEqual([
    { line: 1, side: "new", sign: " ", code: "one" },
    { line: 2, side: "old", sign: "-", code: "two" },
    { line: 2, side: "new", sign: "+", code: "TWO" },
  ]);
});

test("a pure-deletion range falls back to the old side and says so", () => {
  const geometry = geometryFor(
    [
      "diff --git a/t.txt b/t.txt",
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -1,3 +1,1 @@",
      "-one",
      "-two",
      " three",
      "",
    ].join("\n"),
  );
  const anchored = selectRangeAnchor(geometry, 1, 2, 80, theme, 10)!;
  expect(anchored.side).toBe("old");
  expect(anchored.start).toBe(1);
  expect(anchored.end).toBe(2);
  expect(
    serializeReview([comment("t.txt", 1, 2, "why?", anchored.anchor, { side: "old" })]),
  ).toContain("t.txt:1-2 (deleted lines) — why?");
  // start/end are OLD-side, so the jump must NOT use them: line 1 on disk is
  // "three" now. jumpLine is the nearest surviving new-side line instead.
  expect(anchored.jumpLine).toBe(1);
});

test("an old-side jumpLine prefers the line ABOVE the deletion", () => {
  const geometry = geometryFor(
    [
      "diff --git a/t.txt b/t.txt",
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -1,5 +1,3 @@",
      " one",
      " two",
      "-three",
      "-four",
      " five",
      "",
    ].join("\n"),
  );
  // Row 0 is the `@@` header, so rows 3-4 are the deletions. The reader should
  // land on "two" (new line 2), the line the deleted code used to follow — not
  // on whatever shifted up into its old number.
  const anchored = selectRangeAnchor(geometry, 3, 4, 80, theme, 10)!;
  expect(anchored.side).toBe("old");
  expect(anchored.start).toBe(3);
  expect(anchored.jumpLine).toBe(2);
});

test("a wholly deleted file offers no jumpLine at all", () => {
  const geometry = geometryFor(
    [
      "diff --git a/gone.txt b/gone.txt",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-one",
      "-two",
      "",
    ].join("\n"),
  );
  const anchored = selectRangeAnchor(geometry, 1, 2, 80, theme, 10)!;
  expect(anchored.side).toBe("old");
  // Nothing survives on the new side, so review.pick refuses rather than guess.
  expect(anchored.jumpLine).toBeNull();
});

test("a range past ANCHOR_MAX_LINES keeps the first ten and counts the rest", () => {
  const body = Array.from({ length: 40 }, (_, index) => `+line ${index + 1}`);
  const geometry = geometryFor(
    [
      "diff --git a/t.txt b/t.txt",
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -0,0 +1,40 @@",
      ...body,
      "",
    ].join("\n"),
  );
  const anchored = selectRangeAnchor(geometry, 1, 40, 80, theme, ANCHOR_MAX_LINES)!;
  expect(anchored.anchor).toHaveLength(ANCHOR_MAX_LINES);
  expect(anchored.start).toBe(1);
  expect(anchored.end).toBe(40);
  // Counted from the rows the walk actually saw, not from end - start + 1.
  expect(anchored.hidden).toBe(30);
  const text = serializeReview([
    comment("t.txt", anchored.start, anchored.end, "too much", anchored.anchor, {
      hidden: anchored.hidden,
    }),
  ]);
  expect(text).toContain("    10 + line 10");
  expect(text).toContain("    … (30 more lines)");
});

// ── unit: the file axis (streamFiles) ───────────────────────────────────────

test("streamFiles places bodies where the file-view offset resolver does", () => {
  const files = patchToDiffFiles(
    [
      "diff --git a/one.txt b/one.txt",
      "--- a/one.txt",
      "+++ b/one.txt",
      "@@ -1,1 +1,1 @@",
      "-a",
      "+A",
      "diff --git a/two.txt b/two.txt",
      "--- a/two.txt",
      "+++ b/two.txt",
      "@@ -1,1 +1,1 @@",
      "-b",
      "+B",
      "",
    ].join("\n"),
    "t",
    newDiffViewBudget(),
  );

  // A file view: one file, chrome hidden. bodyTop must equal the offset
  // selectTargetOf reports, or scroll-follow double-counts the pre-body rows.
  const fileView = {
    kind: "diff" as const,
    title: "one.txt",
    fileView: "hints" as const,
    note: "a note",
    sections: [{ label: undefined, files: [files[0]!] }],
  };
  const viewed = streamFiles(fileView, 80, false, theme, "hints", undefined);
  expect(viewed).toHaveLength(1);
  expect(viewed[0]!.bodyTop).toBe(selectTargetOf(fileView)!.offsetRows);

  // A compact multi-file diff: bodies in reading order, each starting after
  // the previous one's rows plus its own separator + header.
  const combined = {
    kind: "diff" as const,
    title: "Working tree",
    sections: [{ label: "unstaged changes", files }],
  };
  const stream = streamFiles(combined, 80, false, theme, undefined, undefined);
  expect(stream.map((entry) => entry.path)).toEqual(["one.txt", "two.txt"]);
  expect(stream.map((entry) => entry.sectionIndex)).toEqual([0, 0]);
  // label(1) + header(1) = 2 for the first body.
  expect(stream[0]!.bodyTop).toBe(2);
  expect(stream[1]!.bodyTop).toBe(
    stream[0]!.bodyTop + stream[0]!.bodyHeight + 2, // separator + header
  );
  // The compact measurement RENDERS the hunk header a file view hides (the
  // row is planned either way, but zero-high there) — the two option bags are
  // genuinely different geometries, which is the whole point of the parameter.
  expect(stream[0]!.geometry.plannedRows[0]!.row.type).toBe("hunk-header");
  expect(stream[0]!.geometry.rowBounds[0]!.height).toBeGreaterThan(0);
  expect(viewed[0]!.geometry.rowBounds[0]!.height).toBe(0);
});

// ── unit: the inline card's routing table ───────────────────────────────────

test("notesByFile routes by file id, falls back to a UNIQUE path", () => {
  const zed = comment("src/z.ts", 42, 43, "note", [], {
    fileId: "worktree:unstaged:0:src/z.ts",
  });
  // start/end carry the comment's SPAN: the rows in it wear the note colour
  // on their rail, so a card's range is visible on the code (see insertNoteRows).
  const card = { id: zed.id, line: 43, label: "42-43", body: "note", start: 42, end: 43 };

  // The exact id: the card reaches that body and no other.
  expect(
    notesByFile(
      [zed],
      [
        { id: "worktree:unstaged:0:src/z.ts", path: "src/z.ts" },
        { id: "worktree:unstaged:1:other.ts", path: "other.ts" },
      ],
    ),
  ).toEqual(new Map([["worktree:unstaged:0:src/z.ts", [card]]]));

  // A HunkDiffFile id embeds the file's ordinal in its bulk patch, so an
  // unrelated file turning dirty renumbers it. The card must follow the file
  // it was left on, whose content and line numbers never changed.
  expect(
    notesByFile(
      [zed],
      [
        { id: "worktree:unstaged:0:aa.ts", path: "aa.ts" },
        { id: "worktree:unstaged:1:src/z.ts", path: "src/z.ts" },
      ],
    ),
  ).toEqual(new Map([["worktree:unstaged:1:src/z.ts", [card]]]));

  // …but never when the stream renders that path TWICE: the working tree's
  // staged copy has index-side line numbers, so no card beats a wrong one.
  expect(
    notesByFile(
      [zed],
      [
        { id: "worktree:unstaged:1:src/z.ts", path: "src/z.ts" },
        { id: "worktree:staged:0:src/z.ts", path: "src/z.ts" },
      ],
    ).size,
  ).toBe(0);

  // Old-side comments render no card — a pure-deletion selection addresses
  // old-side numbers, and the default file view drops those rows entirely.
  const deleted = comment("src/z.ts", 7, 7, "gone", [], {
    fileId: "worktree:unstaged:0:src/z.ts",
    side: "old",
  });
  expect(
    notesByFile([deleted], [{ id: "worktree:unstaged:0:src/z.ts", path: "src/z.ts" }]).size,
  ).toBe(0);
});

test("notesByFile anchors a card on the range's LAST line and hands arrays out by reference", () => {
  const files = [{ id: "f:0:a.ts", path: "a.ts" }];
  const first = comment("a.ts", 4, 4, "single", [], { fileId: "f:0:a.ts" });
  const span = comment("a.ts", 10, 14, "ranged", [], { fileId: "f:0:a.ts" });
  const byFile = notesByFile([first, span], files);
  expect(byFile.get("f:0:a.ts")).toEqual([
    { id: first.id, line: 4, label: "4", body: "single", start: 4, end: 4 },
    // Under the LAST line, and the header carries the whole range — while
    // start/end carry the span the rail marks.
    { id: span.id, line: 14, label: "10-14", body: "ranged", start: 10, end: 14 },
  ]);
  // One array per file, handed out unwrapped: HunkReviewStream forwards this
  // reference straight to the body, and DiffRowView memoizes on it.
  const notes = byFile.get("f:0:a.ts");
  expect(byFile.get("f:0:a.ts")).toBe(notes!);
  expect(Array.isArray(notes)).toBe(true);
});

test("measureFocusLineTop still lands on the anchor row, not the card under it", () => {
  const file = patchToDiffFiles(
    [
      "diff --git a/one.txt b/one.txt",
      "--- a/one.txt",
      "+++ b/one.txt",
      "@@ -1,3 +1,3 @@",
      "-a",
      "+A",
      " two",
      " three",
      "",
    ].join("\n"),
    "t",
    newDiffViewBudget(),
  )[0]!;
  const notes = new Map([[file.id, [{ id: 1, line: 1, label: "1", body: "note" }] as const]]);
  const options = {
    layout: "stack" as const,
    width: 60,
    theme,
    showFileHeaders: false,
    showHunkHeaders: false,
    fileViewStyle: "hints" as const,
    notes,
  };
  // Line 1's card sits below line 1; the focus target must be the CODE row,
  // and line 3 must be pushed down by exactly the card's height.
  expect(measureFocusLineTop([file], options, 1)).toBe(
    measureFocusLineTop([file], { ...options, notes: undefined }, 1),
  );
  expect(measureFocusLineTop([file], options, 3)!).toBe(
    measureFocusLineTop([file], { ...options, notes: undefined }, 3)! + 1,
  );
});

// ── invariant guard: every offset producer counts the cards ─────────────────

test("walkContentFiles, MainPane's streamOffsets and mainSearch's walk agree", () => {
  // Two sections, cards in section 0: three INDEPENDENT copies of the same
  // section walk must place section 1's body at the same absolute row.
  const [one, two] = patchToDiffFiles(
    [
      "diff --git a/one.txt b/one.txt",
      "--- a/one.txt",
      "+++ b/one.txt",
      "@@ -1,2 +1,2 @@",
      "-a",
      "+A",
      " tail",
      "diff --git a/two.txt b/two.txt",
      "--- a/two.txt",
      "+++ b/two.txt",
      "@@ -1,1 +1,1 @@",
      "-b",
      "+NEEDLE",
      "",
    ].join("\n"),
    "t",
    newDiffViewBudget(),
  );
  const content = {
    kind: "diff" as const,
    title: "Working tree",
    sections: [
      { label: "unstaged changes", files: [one!] },
      { label: "staged changes", files: [two!] },
    ],
  };
  // A card tall enough to wrap, so a walk that ignored notes is off by more
  // than one row.
  const notes = notesByFile(
    [
      comment("one.txt", 1, 1, "a long enough comment body that it wraps onto a second line", [], {
        fileId: one!.id,
      }),
    ],
    renderedReviewFiles(content),
  );
  expect(notes.size).toBe(1);

  const options = {
    layout: "stack" as const,
    width: 40,
    theme,
    wrapLines: false,
    showFileHeaders: true,
    showFileSeparators: true,
    showLineNumbers: true,
    showHunkHeaders: true,
    notes,
  };

  // 1. walkContentFiles (select mode's file axis, the mouse-copy row map).
  const walked = streamFiles(content, 40, false, theme, undefined, notes);
  expect(walked).toHaveLength(2);

  // 2. MainPane's streamOffsets — the REAL function it calls, not a copy of
  //    its arithmetic. (It used to be re-derived here, which could only ever
  //    fail if the test's own copy was wrong; MainPane could drop `notes`
  //    entirely and this stayed green.)
  const placements = sectionPlacements(content, options);
  expect(placements).toHaveLength(2);
  const placed = placements[1]!.stream.sections[0]!;
  expect(placements[1]!.top + placed.bodyTop).toBe(walked[1]!.bodyTop);

  // 3. mainSearch's walk, via the row it scrolls a match in section 1 to.
  const matches = buildMatches(content, "NEEDLE");
  expect(matches).toHaveLength(1);
  const row = matchScrollRow(content, matches[0]!, {
    contentWidth: 40,
    theme,
    wrap: false,
    diffLayout: "stack",
    notes,
  })!;
  const geometry = walked[1]!.geometry;
  const matchRow = geometry.rowBounds[selectableRowForLine(geometry, 1)]!;
  expect(row).toBe(walked[1]!.bodyTop + matchRow.top);

  // …and dropping the notes moves every one of them, so the agreement above
  // is not vacuous.
  const withoutNotes = streamFiles(content, 40, false, theme, undefined, undefined);
  expect(withoutNotes[1]!.bodyTop).toBeLessThan(walked[1]!.bodyTop);
  const placedWithout = sectionPlacements(content, { ...options, notes: undefined });
  expect(placedWithout[1]!.top).toBeLessThan(placements[1]!.top);
  expect(
    matchScrollRow(content, matches[0]!, {
      contentWidth: 40,
      theme,
      wrap: false,
      diffLayout: "stack",
      notes: undefined,
    })!,
  ).toBeLessThan(row);
});

test("a multi-line range stays banded while its comment is composed", async () => {
  harness = await launchApp(seedTwoDirtyFiles(), { width: 170 });
  await openCombinedSelect(harness, "# fixture changed");

  // Anchor a three-line range.
  await harness.press("v");
  await harness.press("j");
  await harness.press("j");
  const anchored = bandedLines(harness);
  expect(anchored.length).toBe(3);

  await harness.press("c");
  await harness.waitForText("esc cancel");
  // The bug: the anchor was dropped when the composer OPENED, so the band
  // collapsed to the cursor row and a comment on 2-4 highlighted only 4 — while
  // the card's own label still said 2-4.
  expect(bandedLines(harness)).toEqual(anchored);

  // Saving is what drops the range, so the next comment starts clean.
  await harness.type("looks wrong");
  await harness.press("s", { ctrl: true });
  await harness.waitForText("1-3 · looks wrong"); // the saved card
  expect(bandedLines(harness).length).toBeLessThan(3);
});
