/**
 * Per-repo trust persistence (src/lsp/trust.ts): grant/read round-trips, the
 * missing/corrupt-file → false paths, idempotence, and repo isolation. All under
 * a sandboxed XDG_CACHE_HOME so nothing touches the real ~/.cache.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { grantTrust, isTrusted, trustPath } from "./trust";

let cacheDir: string;
let previous: string | undefined;

beforeEach(() => {
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-trust-"));
  previous = process.env["XDG_CACHE_HOME"];
  process.env["XDG_CACHE_HOME"] = cacheDir;
});

afterEach(() => {
  if (previous === undefined) {
    delete process.env["XDG_CACHE_HOME"];
  } else {
    process.env["XDG_CACHE_HOME"] = previous;
  }
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("grant then isTrusted is true; an ungranted server or repo is false", () => {
  const repo = "/repos/alpha";
  expect(isTrusted(repo, "rust")).toBe(false);
  grantTrust(repo, "rust");
  expect(isTrusted(repo, "rust")).toBe(true);
  // A different server in the same repo is still untrusted.
  expect(isTrusted(repo, "swift")).toBe(false);
  // A different repo is untrusted even for the same server.
  expect(isTrusted("/repos/beta", "rust")).toBe(false);
});

test("a second grant is idempotent (no duplicate entry)", () => {
  const repo = "/repos/gamma";
  grantTrust(repo, "rust");
  grantTrust(repo, "rust");
  expect(isTrusted(repo, "rust")).toBe(true);
  const stored = JSON.parse(fs.readFileSync(trustPath(repo), "utf8"));
  expect(stored).toEqual(["rust"]);
});

test("multiple servers accumulate in one repo's store", () => {
  const repo = "/repos/delta";
  grantTrust(repo, "rust");
  grantTrust(repo, "swift");
  expect(isTrusted(repo, "rust")).toBe(true);
  expect(isTrusted(repo, "swift")).toBe(true);
  expect(JSON.parse(fs.readFileSync(trustPath(repo), "utf8"))).toEqual(["rust", "swift"]);
});

test("a corrupt file reads false, never throws", () => {
  const repo = "/repos/epsilon";
  const file = trustPath(repo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ not json");
  expect(isTrusted(repo, "rust")).toBe(false);
  // A grant over a corrupt file recovers to a valid store.
  grantTrust(repo, "rust");
  expect(isTrusted(repo, "rust")).toBe(true);
});

test("two repos do not leak (different hashed paths)", () => {
  grantTrust("/repos/one", "rust");
  expect(isTrusted("/repos/one", "rust")).toBe(true);
  expect(isTrusted("/repos/two", "rust")).toBe(false);
  // Distinct on-disk files.
  expect(trustPath("/repos/one")).not.toBe(trustPath("/repos/two"));
});

test("trustPath honors XDG_CACHE_HOME and lands under stage/trust", () => {
  const file = trustPath("/repos/zeta");
  expect(file.startsWith(path.join(cacheDir, "stage", "trust"))).toBe(true);
});
