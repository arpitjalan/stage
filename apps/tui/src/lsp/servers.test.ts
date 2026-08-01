/**
 * Table-level invariants for the server registry. These exist because both
 * failures they guard are SILENT: nothing crashes, nothing logs, and the only
 * symptom is a definition request that comes back empty — which the resolver
 * cannot distinguish from "no definition here".
 */
import { expect, test } from "bun:test";
import { languageIdForFile, LSP_SERVERS } from "./servers";

test("every table extension has a languageId — none falls through to plaintext", () => {
  // languageIdForFile is a hand-maintained list PARALLEL to the table, so a new
  // server with a new extension resolves and spawns correctly while didOpen
  // announces languageId "plaintext". Servers that gate on languageId then
  // answer nothing, with no error anywhere. This is the keys.ts
  // table↔handler exhaustiveness test, applied to the other paired list.
  const missing: string[] = [];
  for (const server of LSP_SERVERS) {
    for (const ext of server.extensions) {
      if (languageIdForFile(`file${ext}`) === "plaintext") {
        missing.push(`${server.id}: ${ext}`);
      }
    }
  }
  expect(missing).toEqual([]);
});

test("an exclusive server precedes every candidate it shares an extension with", () => {
  // resolveServerForFile checks exclusivity at each dir before the usability
  // tiebreak, and builds its pool from the non-exclusive candidates. Both are
  // order-independent, but the PREFERENCE the pool applies is table order — so
  // an exclusive server listed after a peer would still exclude correctly while
  // reading as though it were merely a lower-priority alternative. Pin the
  // ordering the table is actually written in, so the two stay legible together.
  for (const [index, server] of LSP_SERVERS.entries()) {
    if (!server.exclusive) {
      continue;
    }
    const earlierPeer = LSP_SERVERS.slice(0, index).find((other) =>
      other.extensions.some((ext) => server.extensions.includes(ext)),
    );
    expect(earlierPeer).toBeUndefined();
  }
});

test("server ids are unique — they key clients, trust grants and config", () => {
  const ids = LSP_SERVERS.map((server) => server.id);
  expect(ids.length).toBe(new Set(ids).size);
});
