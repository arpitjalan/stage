/**
 * Per-repo trust persistence for executesCode language servers (rust-analyzer,
 * sourcekit-lsp): a server the user has confirmed once is remembered across
 * sessions, so the "runs repository code" prompt appears once per repo — the
 * editor workspace-trust model. Trust is STICKY (a future "revoke" is out of
 * scope). Best-effort throughout: a read/parse/write failure degrades to
 * session-only trust (the caller keeps its in-memory Set) and NEVER throws — a
 * trust grant must not crash navigation.
 *
 * The store clones the fff frecency-DB path pattern (src/search/fffClient.ts):
 * a JSON string[] of granted server ids per repo, under
 * <XDG_CACHE_HOME||~/.cache>/stage/trust/<sha256(repoRoot).slice(0,16)>. This
 * module imports only node builtins (the src/lsp boundary rule).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The trust file for a repo root — hashed so two repos never collide and a
 *  path (unsafe as a filename) is never used as one. */
export function trustPath(repoRoot: string): string {
  const cacheHome = process.env["XDG_CACHE_HOME"] || path.join(os.homedir(), ".cache");
  const key = crypto.createHash("sha256").update(repoRoot).digest("hex").slice(0, 16);
  return path.join(cacheHome, "stage", "trust", key);
}

/** The granted server ids for a repo. A missing or corrupt file reads as []. */
function readGranted(repoRoot: string): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(trustPath(repoRoot), "utf8"));
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

/** Whether serverId has been trusted for this repo (missing/corrupt → false;
 *  never throws). */
export function isTrusted(repoRoot: string, serverId: string): boolean {
  return readGranted(repoRoot).includes(serverId);
}

/** Persist trust for serverId in this repo (idempotent). A write failure
 *  degrades to session-only trust — the caller's in-memory Set still holds the
 *  grant for the rest of the session — and never throws. */
export function grantTrust(repoRoot: string, serverId: string): void {
  const granted = readGranted(repoRoot);
  if (granted.includes(serverId)) {
    return;
  }
  granted.push(serverId);
  try {
    const file = trustPath(repoRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(granted));
  } catch {
    // best-effort: a failed write means session-only trust, never a crash.
  }
}
