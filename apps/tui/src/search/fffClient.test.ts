import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  destroySearchClients,
  getSearchClient,
  activeSearchClient,
  MAX_SEARCH_QUERY_LENGTH,
} from "./fffClient";
import { createGrepWorker } from "./grepWorkerClient";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-fff-test-"));
  execSync("git init -q", { cwd: root });
  // Per-repo identity like every other fixture: CI runners have no global
  // git config, and the init commit fails without one.
  execSync("git config user.email t@t && git config user.name t", { cwd: root });
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "watcher.ts"), "export const w = 1;\n");
  fs.writeFileSync(path.join(root, "src", "mutations.ts"), "export const m = 1;\n");
  fs.writeFileSync(path.join(root, "README.md"), "# fixture\n");
  execSync("git add -A && git commit -qm init", { cwd: root });
});

afterEach(() => {
  destroySearchClients();
  delete process.env["STAGE_NO_FFF"];
  fs.rmSync(root, { recursive: true, force: true });
});

describe("fffClient", () => {
  // CI runners are inside fff's prebuilt matrix; a null client here means the
  // dylib resolution broke, which IS the failure this suite must catch.
  test("client comes up and typo-tolerant search finds the file", async () => {
    const client = getSearchClient(root);
    expect(client).not.toBeNull();
    await client!.scanned;
    const typod = client!.searchFiles("wathcer", 10);
    if (!typod.ok) throw new Error(typod.error);
    expect(typod.hits.map((hit) => hit.path)).toContain("src/watcher.ts");
  });

  // THE load-bearing test (spike-probed): a needle ≥5460 chars panics in the
  // native matcher and aborts the process across the FFI boundary — nothing
  // can catch it, so the cap must refuse BEFORE FFI. If the cap regresses,
  // this test doesn't fail — the whole test PROCESS dies, unmissably.
  test("over-cap queries are refused before the FFI boundary", async () => {
    const client = getSearchClient(root)!;
    await client.scanned;
    for (const length of [MAX_SEARCH_QUERY_LENGTH + 1, 5460, 100_000]) {
      const refused = client.searchFiles("a".repeat(length), 10);
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error).toBe("query too long");
      }
    }
    // At-cap passes through and the process is still here to assert it.
    expect(client.searchFiles("a".repeat(MAX_SEARCH_QUERY_LENGTH), 10).ok).toBe(true);
    // The native limit is 5459 BYTES while the cap counts UTF-16 units
    // (review-probed): the worst legal query is 1024 three-byte chars =
    // 3072 bytes. It must survive — this pins the byte margin, not just
    // the ASCII case where units == bytes.
    expect(client.searchFiles("中".repeat(MAX_SEARCH_QUERY_LENGTH), 10).ok).toBe(true);
  });

  test("grep finds content, caps like fileSearch, refuses after destroy", async () => {
    const client = getSearchClient(root)!;
    await client.scanned;
    const hits = client.searchGrep("export const w", 20);
    if (!hits.ok) throw new Error(hits.error);
    expect(hits.hits.some((hit) => hit.path === "src/watcher.ts" && hit.line === 1)).toBe(true);
    // The SAME cap as fileSearch — grep needles reach the same native
    // matcher; over-cap must refuse BEFORE FFI (an uncapped ≥5460-byte
    // needle would abort the process, so passing means the cap held).
    for (const length of [MAX_SEARCH_QUERY_LENGTH + 1, 5460, 100_000]) {
      const refused = client.searchGrep("a".repeat(length), 20);
      expect(refused.ok).toBe(false);
    }
    expect(client.searchGrep("", 20)).toEqual({ ok: true, hits: [] });
    destroySearchClients(root);
    expect(client.searchGrep("export", 20).ok).toBe(false);
  });

  test("weak fuzzy noise is cut: scattered path matches score under the floor", async () => {
    // The user-reported case: "package" fuzzy-scatters across patch/… paths.
    fs.mkdirSync(path.join(root, "patch"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), "{}\n");
    fs.writeFileSync(path.join(root, "patch", "chunks.ts"), "x\n");
    fs.writeFileSync(path.join(root, "patch", "gitLog.ts"), "x\n");
    execSync("git add -A && git commit -qm noise", { cwd: root });
    const client = getSearchClient(root)!;
    await client.scanned;
    await client.reindex();
    const outcome = client.searchFiles("package", 20);
    const hits = outcome.ok ? outcome.hits.map((hit) => hit.path) : [];
    expect(hits).toContain("package.json");
    expect(hits).not.toContain("patch/chunks.ts");
    expect(hits).not.toContain("patch/gitLog.ts");
  });

  test("grep ranges are JS-char accurate through multibyte and trim", async () => {
    // CJK (3-byte) AND an emoji (4-byte, a JS surrogate PAIR) sit before the
    // match, and the line is indented — byte→char mapping must survive all
    // three (byteRangesToCharRanges walks code points, counting codePoint.length
    // UTF-16 units per point). 🎯 is one code point but two UTF-16 units.
    fs.writeFileSync(
      path.join(root, "src", "unicode.ts"),
      '// 日本語コメント 🎯\n    const 変数🎯 = "grepRangeMarker";\n',
    );
    execSync("git add -A && git commit -qm unicode", { cwd: root });
    const client = getSearchClient(root)!;
    await client.scanned;
    expect(await client.reindex()).toBe(true);
    const outcome = client.searchGrep("grepRangeMarker", 10);
    if (!outcome.ok) throw new Error(outcome.error);
    const hit = outcome.hits.find((entry) => entry.path === "src/unicode.ts");
    if (!hit) throw new Error("hit never appeared");
    // The line had leading spaces (trimmed) and multibyte chars BEFORE the
    // match: every range must still slice exactly the needle.
    expect(hit.ranges.length).toBeGreaterThan(0);
    for (const [start, end] of hit.ranges) {
      expect(hit.content.slice(start, end)).toBe("grepRangeMarker");
    }
  });

  test("blank queries short-circuit to empty, no FFI call", async () => {
    const client = getSearchClient(root)!;
    for (const query of ["", "   "]) {
      const outcome = client.searchFiles(query, 10);
      expect(outcome.ok && outcome.hits).toEqual([]);
    }
  });

  test("freshness round-trip: reindex resolves and the new file is searchable", async () => {
    const client = getSearchClient(root)!;
    await client.scanned;
    fs.writeFileSync(path.join(root, "src", "freshly-added.ts"), "grepFreshMarker\n");
    execSync("git add -A && git commit -qm fresh", { cwd: root });
    // reindex() now resolves only once the rescan has LANDED (scan + warmup) —
    // no polling needed, and the searches right after must see the fresh
    // contents (the transiently-empty mid-rescan window the promise closes
    // over). Both the filename index and the content-grep index are fresh.
    const settled = await client.reindex();
    expect(settled).toBe(true);
    const files = client.searchFiles("freshly-added", 10);
    if (!files.ok) throw new Error(files.error);
    expect(files.hits.map((hit) => hit.path)).toContain("src/freshly-added.ts");
    const grep = client.searchGrep("grepFreshMarker", 10);
    if (!grep.ok) throw new Error(grep.error);
    expect(grep.hits.some((hit) => hit.path === "src/freshly-added.ts")).toBe(true);
  });

  test("STAGE_NO_FFF=1 degrades to null (the escape hatch and the CI degrade path)", () => {
    const live = getSearchClient(root);
    expect(live).not.toBeNull();
    process.env["STAGE_NO_FFF"] = "1";
    expect(getSearchClient(root)).toBeNull();
    // Flipping the hatch mid-session silences the ALREADY-created client too
    // (review-caught): the reindex path peeks, and must see nothing.
    expect(activeSearchClient(root)).toBeNull();
  });

  test("lazy lifecycle: no client until asked; destroy forgets the root", () => {
    expect(activeSearchClient(root)).toBeNull(); // nothing created yet
    const client = getSearchClient(root);
    expect(activeSearchClient(root)).toBe(client);
    destroySearchClients(root);
    expect(activeSearchClient(root)).toBeNull();
    // Re-request creates a fresh client rather than resurrecting the old one.
    const fresh = getSearchClient(root);
    expect(fresh).not.toBeNull();
    expect(fresh).not.toBe(client);
  });

  test("searches during an active scan return cleanly (partial is fine)", () => {
    const client = getSearchClient(root)!;
    const outcome = client.searchFiles("watcher", 10); // no scanned await
    expect(outcome.ok).toBe(true);
  });

  test("a destroyed client's search is a refusal, not a crash", async () => {
    const client = getSearchClient(root)!;
    await client.scanned;
    destroySearchClients(root);
    const outcome = client.searchFiles("watcher", 10);
    expect(outcome.ok).toBe(false);
  });

  test("async grep runs off the render thread: hits, lines, and multibyte ranges survive the worker hop", async () => {
    // A CJK (3-byte) char AND an emoji (4-byte, a JS surrogate pair) sit before
    // the match on an indented line — the byte→char mapping (done main-thread on
    // the worker's raw ranges) must survive all of it across the thread boundary.
    fs.writeFileSync(
      path.join(root, "src", "unicode.ts"),
      '// 日本語コメント 🎯\n    const 変数🎯 = "grepRangeMarker";\n',
    );
    execSync("git add -A && git commit -qm unicode", { cwd: root });
    const client = getSearchClient(root)!;
    await client.scanned;
    // The FIRST async grep spins the worker's own (second) index lazily; reindex()
    // then lands BOTH engines so the assertions never race the worker's scan.
    await client.searchGrepAsync("export", 20);
    expect(await client.reindex()).toBe(true);

    const hits = await client.searchGrepAsync("export const w", 20);
    if (!hits.ok) throw new Error(hits.error);
    expect(hits.hits.some((hit) => hit.path === "src/watcher.ts" && hit.line === 1)).toBe(true);

    const uni = await client.searchGrepAsync("grepRangeMarker", 10);
    if (!uni.ok) throw new Error(uni.error);
    const hit = uni.hits.find((entry) => entry.path === "src/unicode.ts");
    if (!hit) throw new Error("hit never appeared");
    expect(hit.ranges.length).toBeGreaterThan(0);
    for (const [start, end] of hit.ranges) {
      expect(hit.content.slice(start, end)).toBe("grepRangeMarker");
    }
    // Blank short-circuits main-thread — no worker wake, empty result.
    expect(await client.searchGrepAsync("", 10)).toEqual({ ok: true, hits: [] });
  });

  test("over-cap async grep is refused on the main thread, never reaching the worker", async () => {
    const client = getSearchClient(root)!;
    await client.scanned;
    // No valid searchGrepAsync yet → no worker created. An over-cap needle must
    // be refused by the main-thread cap BEFORE a worker is ever posted to: a
    // ≥5460-byte needle panics the native matcher, and a Rust panic aborts the
    // WHOLE process — worker thread included — so the process still running to
    // make these assertions is itself the proof the cap held. The exact
    // "query too long" string can ONLY originate from the main-thread guard; the
    // worker never emits it.
    for (const length of [MAX_SEARCH_QUERY_LENGTH + 1, 5460, 100_000]) {
      const refused = await client.searchGrepAsync("a".repeat(length), 20);
      expect(refused).toEqual({ ok: false, error: "query too long" });
    }
    // At-cap (worst legal case: 1024 three-byte CJK chars = 3072 bytes) passes the
    // guard and the process survives to answer.
    expect((await client.searchGrepAsync("中".repeat(MAX_SEARCH_QUERY_LENGTH), 20)).ok).toBe(true);
  });

  test("reindex fans out: the palette AND the worker's grep both see a freshly added file", async () => {
    const client = getSearchClient(root)!;
    await client.scanned;
    // Spin the worker (lazy) so reindex() has a second engine to fan out to.
    await client.searchGrepAsync("export", 20);
    fs.writeFileSync(path.join(root, "src", "freshly-added.ts"), "grepFreshMarker\n");
    execSync("git add -A && git commit -qm fresh", { cwd: root });
    // reindex() resolves only once BOTH engines have re-walked and their indexes
    // are ready — the searches right after must see the fresh contents.
    expect(await client.reindex()).toBe(true);
    // The palette (main-thread finder) sees the new filename.
    const files = client.searchFiles("freshly-added", 10);
    if (!files.ok) throw new Error(files.error);
    expect(files.hits.map((hit) => hit.path)).toContain("src/freshly-added.ts");
    // The worker's (second) finder sees the new file's contents.
    const grep = await client.searchGrepAsync("grepFreshMarker", 10);
    if (!grep.ok) throw new Error(grep.error);
    expect(grep.hits.some((hit) => hit.path === "src/freshly-added.ts")).toBe(true);
  });

  test("a dead grep worker degrades: pending settles, future calls settle, no unhandled rejection", async () => {
    const worker = createGrepWorker(root);
    expect(worker).not.toBeNull();
    // A grep in flight when the worker dies must SETTLE with a degraded outcome —
    // not hang forever, not reject (an unhandled rejection off the render path is
    // a silent bug). terminate() stands in for a mid-session crash/exit.
    const pending = worker!.grep("export", 20);
    worker!.terminate();
    const settled = await pending;
    expect(settled.ok).toBe(false);
    // Every subsequent call degrades immediately, still RESOLVING (never rejecting).
    expect((await worker!.grep("export", 20)).ok).toBe(false);
    expect(await worker!.reindex()).toBe(false);
  });
});
