/**
 * The "what changed" modal, end to end: the real <App>, a real notes server,
 * and the real state file — so the fetch, the range, the render and the anchor
 * write all run.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  claimTempConfigHome,
  createFixtureRepo,
  launchApp,
  seedBasicRepo,
  type AppHarness,
} from "./harness";
import { readState } from "../src/core/state";
import { VERSION } from "../src/version";

let harness: AppHarness | null = null;
let server: ReturnType<typeof Bun.serve> | null = null;
// A state file PER TEST. Without it the anchor one test writes is already
// there for the next, and "the anchor moved" passes without anything moving
// it — which is exactly what a mutation proved.
let releaseConfigHome: (() => void) | null = null;
const savedNotesUrl = process.env["STAGE_NOTES_URL"];

beforeEach(() => {
  releaseConfigHome = claimTempConfigHome("stage-changelog-");
});

afterEach(async () => {
  await harness?.dispose();
  harness = null;
  releaseConfigHome?.();
  releaseConfigHome = null;
  void server?.stop(true);
  server = null;
  if (savedNotesUrl === undefined) {
    delete process.env["STAGE_NOTES_URL"];
  } else {
    process.env["STAGE_NOTES_URL"] = savedNotesUrl;
  }
});

/**
 * Poll the state file until the anchor lands.
 *
 * NOT harness.waitUntil: that takes a SYNCHRONOUS predicate, and an async one
 * hands it a Promise — always truthy, so it passes on the first attempt
 * without reading anything. Which it did, until a mutation proved it.
 */
async function anchorReaches(expected: string): Promise<string | undefined> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const seen = (await readState()).welcomeVersion;
    if (seen === expected) {
      return seen;
    }
    await Bun.sleep(30);
  }
  return (await readState()).welcomeVersion;
}

/** Serve the releases.json release.yml publishes. */
function serveNotes(body: unknown, status = 200) {
  server = Bun.serve({ port: 0, fetch: () => new Response(JSON.stringify(body), { status }) });
  process.env["STAGE_NOTES_URL"] = `http://localhost:${server.port}/releases.json`;
}

test("a user behind by two releases sees both, newest first, and the anchor moves", async () => {
  serveNotes([
    { tag: "v0.0.1", version: "0.0.1", notes: "- ancient" },
    { tag: "v0.0.2", version: "0.0.2", notes: "### Added\n- the middle one" },
    { tag: `v${VERSION}`, version: VERSION, notes: "### Fixed\n- the newest one" },
  ]);
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { notesSince: "0.0.1" });

  await harness.waitForText("what changed");
  const screen = harness.screen();
  // Both crossed releases, and NOT the one the anchor already covered.
  expect(screen).toContain("the middle one");
  expect(screen).toContain("the newest one");
  expect(screen).not.toContain("ancient");
  // ### becomes a heading, "- " becomes a bullet: markdown markers never reach
  // the screen raw.
  expect(screen).not.toContain("###");
  expect(screen).not.toContain("- the middle one");

  // Any key dismisses, and the anchor moves so this is shown once.
  await harness.press("x");
  await harness.waitForGone("what changed");
  expect(await anchorReaches(VERSION)).toBe(VERSION);
});

// CHANGELOG.md is hard-wrapped, so a bullet arrives as several source lines.
// Rendering those as rows clipped the long ones and stranded the rest.
test("a hard-wrapped bullet is rejoined and wrapped to the frame", async () => {
  serveNotes([
    {
      tag: `v${VERSION}`,
      version: VERSION,
      notes: "- the first half of a long bullet and\n  the second half of it",
    },
  ]);
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { notesSince: "0.0.1", width: 120 });

  await harness.waitForText("what changed");
  // Rejoined, the whole bullet fits ONE row. Unjoined, the halves land on
  // separate rows and this string never appears — which is the difference the
  // earlier version of this test could not see.
  expect(harness.screen()).toContain("the first half of a long bullet and the second half of it");
});

// CHANGELOG.md carries blank lines around headings as file formatting. The
// modal spaces structurally instead of echoing them: a gap after the version
// tag and above each heading, none between a heading and its first row.
test("heading spacing is structural, not the source file's blank lines", async () => {
  serveNotes([
    {
      tag: `v${VERSION}`,
      version: VERSION,
      notes: "### Added\n\n- one thing\n\n### Changed\n\n- another thing",
    },
  ]);
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { notesSince: "0.0.1" });

  await harness.waitForText("what changed");
  const lines = harness.screen().split("\n");
  const row = (needle: string) => lines.findIndex((line) => line.includes(needle));
  // A gap under the tag: the first heading sits two rows below it.
  expect(row("Added")).toBe(row(`v${VERSION}`) + 2);
  // No gap under a heading: its first bullet is the very next row.
  expect(row("one thing")).toBe(row("Added") + 1);
  expect(row("another thing")).toBe(row("Changed") + 1);
  // Sections stay separated by one gap.
  expect(row("Changed")).toBe(row("one thing") + 2);
});

test("nothing published means no modal, and the anchor still moves", async () => {
  // The Worker's answer before a release publishes notes. Without moving the
  // anchor, every launch would refetch for a version that has none.
  serveNotes({ error: "no notes published" }, 404);
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  harness = await launchApp(repo, { notesSince: "0.0.1" });

  await harness.waitForText("[2] Files");
  expect(harness.screen()).not.toContain("what changed");
  expect(await anchorReaches(VERSION)).toBe(VERSION);
});

test("an up-to-date user is shown nothing", async () => {
  serveNotes([{ tag: `v${VERSION}`, version: VERSION, notes: "- current" }]);
  const repo = createFixtureRepo();
  seedBasicRepo(repo);
  // Already at this version: main.tsx would pass nothing, but even given the
  // anchor, the range is empty.
  harness = await launchApp(repo, { notesSince: VERSION });

  await harness.waitForText("[2] Files");
  expect(harness.screen()).not.toContain("what changed");
});
