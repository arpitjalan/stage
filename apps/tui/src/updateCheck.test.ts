import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readState, saveState, flushStateWrites, statePath } from "./core/state";
import { checkForUpdate, compareVersions, fetchLatestTag, isPackagedBuild } from "./updateCheck";

describe("compareVersions", () => {
  test("orders by major, then minor, then patch", () => {
    expect(compareVersions("1.0.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("0.2.0", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("0.1.2", "0.1.1")).toBeGreaterThan(0);
    expect(compareVersions("0.1.1", "0.1.2")).toBeLessThan(0);
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
  });

  test("tolerates the v prefix on either side (tags carry it, VERSION does not)", () => {
    expect(compareVersions("v0.2.0", "0.1.0")).toBeGreaterThan(0);
    expect(compareVersions("v0.2.0", "v0.2.0")).toBe(0);
  });

  test("compares numerically, not lexically", () => {
    expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
    expect(compareVersions("0.1.10", "0.1.9")).toBeGreaterThan(0);
  });

  test("ignores anything after the patch number", () => {
    expect(compareVersions("v1.0.0-rc.1", "1.0.0")).toBe(0);
  });

  // An unparseable tag reading as "newer" would pester the user on every launch
  // for as long as it stayed published.
  test("an unparseable side is never newer", () => {
    expect(compareVersions("nightly", "0.1.0")).toBe(0);
    expect(compareVersions("0.1.0", "nightly")).toBe(0);
    expect(compareVersions("", "0.1.0")).toBe(0);
  });
});

describe("isPackagedBuild", () => {
  // Probed on bun 1.3.14: a --compile binary reports "/$bunfs/root", a dev run
  // reports the real source directory. version.ts resolves 0.1.0 in both, so
  // this is the only thing separating them.
  test("recognizes the compiled binary's virtual root", () => {
    expect(isPackagedBuild("/$bunfs/root")).toBe(true);
    expect(isPackagedBuild("B:\\~BUN\\root")).toBe(true);
  });

  test("a dev run is not packaged", () => {
    expect(isPackagedBuild("/Users/x/stage/apps/tui/src")).toBe(false);
  });

  test("the running test suite is a dev run", () => {
    expect(isPackagedBuild()).toBe(false);
  });
});

describe("fetchLatestTag", () => {
  // A real server, real fetch, real redirect — the parse is the only thing
  // between github.com and a user-visible string, so it is tested for real.
  let server: ReturnType<typeof Bun.serve> | null = null;
  const saved = process.env["STAGE_LATEST_URL"];

  afterEach(() => {
    void server?.stop(true);
    server = null;
    if (saved === undefined) {
      delete process.env["STAGE_LATEST_URL"];
    } else {
      process.env["STAGE_LATEST_URL"] = saved;
    }
  });

  /** Serve one 302 to `location`, GitHub's shape for /releases/latest. */
  function serveRedirect(location: string) {
    server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname.endsWith("/releases/latest")
          ? new Response(null, { status: 302, headers: { Location: location } })
          : new Response("ok"),
    });
    process.env["STAGE_LATEST_URL"] = `http://localhost:${server.port}/releases/latest`;
  }

  test("reads the tag out of the redirect target", async () => {
    serveRedirect("/nikok6/stage/releases/tag/v0.2.0");
    expect(await fetchLatestTag()).toBe("v0.2.0");
  });

  // A repo with no releases redirects to /releases with no /tag/ segment —
  // which is also what a PRIVATE repo looks like from an anonymous client.
  test("a redirect without a tag segment is no release", async () => {
    serveRedirect("/nikok6/stage/releases");
    expect(await fetchLatestTag()).toBeNull();
  });

  test("percent-encoding in the tag is decoded", async () => {
    serveRedirect("/nikok6/stage/releases/tag/v0.2.0%2Bbuild.1");
    expect(await fetchLatestTag()).toBe("v0.2.0+build.1");
  });

  // decodeURIComponent throws on a lone %; the catch must swallow it rather
  // than take down the launch-time check.
  test("malformed percent-encoding is no release, not a throw", async () => {
    serveRedirect("/nikok6/stage/releases/tag/v0.2.0%zz");
    expect(await fetchLatestTag()).toBeNull();
  });

  test("an unreachable host is no release, not a throw", async () => {
    // Port 0 is never listening, and the fetch rejects rather than resolving.
    process.env["STAGE_LATEST_URL"] = "http://localhost:1/releases/latest";
    expect(await fetchLatestTag()).toBeNull();
  });
});

describe("checkForUpdate", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    // A temp XDG home so the real ~/.config/stage/state.json is never touched.
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stage-update-check-"));
    previousHome = process.env["XDG_CONFIG_HOME"];
    process.env["XDG_CONFIG_HOME"] = home;
  });

  afterEach(async () => {
    await flushStateWrites();
    if (previousHome === undefined) {
      delete process.env["XDG_CONFIG_HOME"];
    } else {
      process.env["XDG_CONFIG_HOME"] = previousHome;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  const check = (options: Parameters<typeof checkForUpdate>[0] = {}) =>
    checkForUpdate({
      packaged: true,
      currentVersion: "0.1.0",
      execPath: "/usr/bin/stage",
      ...options,
    });

  test("reports a newer tag with the stage update command", async () => {
    const found = await check({ fetchTag: async () => "v0.2.0" });
    expect(found).toEqual({ tag: "v0.2.0", command: "stage update" });
  });

  test("says nothing when the published tag is the running version", async () => {
    expect(await check({ fetchTag: async () => "v0.1.0" })).toBeNull();
  });

  test("says nothing when the published tag is OLDER (a yanked release)", async () => {
    expect(await check({ fetchTag: async () => "v0.0.9" })).toBeNull();
  });

  test("a dev run never checks", async () => {
    let called = false;
    const found = await checkForUpdate({
      packaged: false,
      fetchTag: async () => {
        called = true;
        return "v9.9.9";
      },
    });
    expect(found).toBeNull();
    expect(called).toBe(false);
  });

  test("defers to the owning package manager when one owns the binary", async () => {
    const found = await check({
      fetchTag: async () => "v0.2.0",
      execPath: "/opt/homebrew/Cellar/stage/0.1.0/bin/stage",
    });
    expect(found).toEqual({ tag: "v0.2.0", command: "brew update && brew upgrade stage" });
  });

  test("records the timestamp and then throttles inside the interval", async () => {
    const now = 1_700_000_000_000;
    expect(await check({ fetchTag: async () => "v0.2.0", now })).not.toBeNull();
    await flushStateWrites();
    expect((await readState()).lastUpdateCheck).toBe(now);

    let calls = 0;
    const found = await check({
      now: now + 23 * 3_600_000, // inside the one-day floor
      fetchTag: async () => {
        calls += 1;
        return "v0.2.0";
      },
    });
    expect(found).toBeNull();
    expect(calls).toBe(0);
  });

  test("checks again once the interval lapses", async () => {
    const now = 1_700_000_000_000;
    await check({ fetchTag: async () => "v0.2.0", now });
    await flushStateWrites();
    const found = await check({ fetchTag: async () => "v0.2.0", now: now + 25 * 3_600_000 });
    expect(found).toEqual({ tag: "v0.2.0", command: "stage update" });
  });

  // Offline is normal (the rule auto-fetch follows). Throttling on a failure
  // would hide a release for two weeks because the user was on a plane.
  test("a failed lookup writes no timestamp, so the next launch retries", async () => {
    const now = 1_700_000_000_000;
    expect(await check({ fetchTag: async () => null, now })).toBeNull();
    await flushStateWrites();
    expect((await readState()).lastUpdateCheck).toBeUndefined();
    expect(await check({ fetchTag: async () => "v0.2.0", now })).not.toBeNull();
  });

  // An up-to-date check still costs a network round trip; without the write, a
  // repo whose latest release equals VERSION would re-check on every launch.
  test("an up-to-date answer is still throttled", async () => {
    const now = 1_700_000_000_000;
    await check({ fetchTag: async () => "v0.1.0", now });
    await flushStateWrites();
    expect((await readState()).lastUpdateCheck).toBe(now);
  });

  test("merges into state.json instead of clobbering the other keys", async () => {
    await saveState({ recentRepos: ["/tmp/a"], onboarded: true });
    await flushStateWrites();
    await check({ fetchTag: async () => "v0.2.0", now: 1_700_000_000_000 });
    await flushStateWrites();
    const state = await readState();
    expect(state.recentRepos).toEqual(["/tmp/a"]);
    expect(state.onboarded).toBe(true);
    expect(state.lastUpdateCheck).toBe(1_700_000_000_000);
  });

  test("writes the timestamp into the state file the rest of the app reads", async () => {
    await check({ fetchTag: async () => "v0.2.0", now: 1_700_000_000_000 });
    await flushStateWrites();
    expect(statePath()).toBe(path.join(home, "stage", "state.json"));
    expect(fs.existsSync(statePath())).toBe(true);
  });

  // A backwards clock jump (timezone fix, NTP correction) must not silence the
  // check until real time catches up.
  test("a timestamp in the future does not throttle", async () => {
    const now = 1_700_000_000_000;
    await saveState({ lastUpdateCheck: now + 30 * 86_400_000 });
    await flushStateWrites();
    expect(await check({ fetchTag: async () => "v0.2.0", now })).not.toBeNull();
  });
});
