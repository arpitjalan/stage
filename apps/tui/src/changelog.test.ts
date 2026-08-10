import { describe, expect, test, afterEach } from "bun:test";
import { fetchReleaseNotes, notesBetween, type ReleaseNote } from "./changelog";

const note = (version: string, notes = "what changed"): ReleaseNote => ({
  tag: `v${version}`,
  version,
  notes,
});

describe("notesBetween", () => {
  const all = [note("0.1.0"), note("0.1.1"), note("0.2.0"), note("0.3.0")];

  // The whole point: someone who skipped releases is owed every one of them,
  // not just the newest.
  test("returns every release crossed, newest first", () => {
    expect(notesBetween(all, "0.1.0", "0.3.0").map((entry) => entry.version)).toEqual([
      "0.3.0",
      "0.2.0",
      "0.1.1",
    ]);
  });

  // Half-open at the bottom: the anchor's own notes were already shown.
  test("excludes the version the user was last told about", () => {
    expect(notesBetween(all, "0.1.1", "0.2.0").map((entry) => entry.version)).toEqual(["0.2.0"]);
  });

  // Closed at the top: this build's notes ARE what the user just got.
  test("includes the version now running", () => {
    expect(notesBetween(all, "0.1.0", "0.1.1").map((entry) => entry.version)).toEqual(["0.1.1"]);
  });

  // A release newer than this build has not been installed — those notes
  // belong to the update prompt, not to "what you just got".
  test("excludes releases newer than the running build", () => {
    expect(notesBetween(all, "0.1.0", "0.2.0").map((entry) => entry.version)).not.toContain(
      "0.3.0",
    );
  });

  test("an up-to-date user is owed nothing", () => {
    expect(notesBetween(all, "0.3.0", "0.3.0")).toEqual([]);
  });
});

describe("fetchReleaseNotes", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  const saved = process.env["STAGE_NOTES_URL"];

  afterEach(() => {
    void server?.stop(true);
    server = null;
    if (saved === undefined) {
      delete process.env["STAGE_NOTES_URL"];
    } else {
      process.env["STAGE_NOTES_URL"] = saved;
    }
  });

  function serve(body: string, status = 200) {
    server = Bun.serve({ port: 0, fetch: () => new Response(body, { status }) });
    process.env["STAGE_NOTES_URL"] = `http://localhost:${server.port}/releases.json`;
  }

  test("reads the published notes", async () => {
    serve(JSON.stringify([note("0.1.0"), note("0.1.1")]));
    expect((await fetchReleaseNotes())?.map((entry) => entry.tag)).toEqual(["v0.1.0", "v0.1.1"]);
  });

  // The Worker's answer before any release has published notes.
  test("a 404 is no notes", async () => {
    serve(JSON.stringify({ error: "no notes published" }), 404);
    expect(await fetchReleaseNotes()).toBeNull();
  });

  test("a body that is not JSON is no notes, not a throw", async () => {
    serve("<!doctype html>");
    expect(await fetchReleaseNotes()).toBeNull();
  });

  test("an object where an array belongs is no notes", async () => {
    serve(JSON.stringify({ tag: "v0.1.0" }));
    expect(await fetchReleaseNotes()).toBeNull();
  });

  // One malformed section must not hide every other release's notes.
  test("a bad entry drops that entry, not the document", async () => {
    serve(JSON.stringify([note("0.1.0"), { tag: "nope", version: 3 }, note("0.1.1")]));
    expect((await fetchReleaseNotes())?.map((entry) => entry.version)).toEqual(["0.1.0", "0.1.1"]);
  });

  test("entries whose tag is not version-shaped are dropped", async () => {
    serve(JSON.stringify([{ tag: "latest", version: "0.1.0", notes: "x" }]));
    expect(await fetchReleaseNotes()).toBeNull();
  });

  test("an oversized body is no notes", async () => {
    serve(JSON.stringify([note("0.1.0", "x".repeat(600_000))]));
    expect(await fetchReleaseNotes()).toBeNull();
  });

  test("an unreachable host is no notes, not a throw", async () => {
    process.env["STAGE_NOTES_URL"] = "http://localhost:1/releases.json";
    expect(await fetchReleaseNotes()).toBeNull();
  });
});
