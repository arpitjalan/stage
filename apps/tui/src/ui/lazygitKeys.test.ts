import { afterEach, describe, expect, test } from "bun:test";
import {
  KEY_BINDINGS,
  parseKeyNotation,
  setKeyOverrides,
  specToNotation,
  type KeySpec,
} from "./keys";
import { LAZYGIT_DEFAULTS, LAZYGIT_MAP, LAZYGIT_VERSION } from "./lazygitKeys";

/**
 * What this file guarantees, so a future lazygit port cannot quietly skip a
 * step: every configurable lazygit path is classified, every stage id named
 * exists, and — the one that matters for the importer — every `spec` really is
 * one of that row's keys. A spec that drifted off its row would make an import
 * replace nothing while reporting success.
 */
describe("the lazygit map", () => {
  // One serializer, shared with the importer (keys.ts): a third copy of this
  // in the test would be free to disagree with what the app writes.
  const notationOf = specToNotation;

  /** The RICHEST row for an id — the same rule primaryBindingById uses, since a
   *  narrowed copy (global.quit in `filter` is ctrl+c alone) would hide a key. */
  const rowFor = (id: string): KeySpec[] | undefined => {
    let best: KeySpec[] | undefined;
    for (const bindings of Object.values(KEY_BINDINGS)) {
      for (const binding of bindings) {
        if (binding.id === id && (best === undefined || binding.keys.length > best.length)) {
          best = binding.keys;
        }
      }
    }
    return best;
  };

  test("every lazygit path is classified exactly once", () => {
    const paths = Object.keys(LAZYGIT_DEFAULTS);
    expect(paths.length).toBe(156); // v0.58.1's configurable keybinding surface
    expect(paths.filter((path) => LAZYGIT_MAP[path] === undefined)).toEqual([]);
    expect(Object.keys(LAZYGIT_MAP).filter((path) => LAZYGIT_DEFAULTS[path] === undefined)).toEqual(
      [],
    );
  });

  test("every mapped id exists in the table", () => {
    const missing: string[] = [];
    for (const [path, mapping] of Object.entries(LAZYGIT_MAP)) {
      for (const { id } of mapping.ids ?? []) {
        if (rowFor(id) === undefined) {
          missing.push(`${path} → ${id}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("every spec is a key the row actually carries", () => {
    // The importer replaces THIS key and leaves the row's others alone, so a
    // spec that no longer matches would silently rewrite nothing.
    const stale: string[] = [];
    for (const [path, mapping] of Object.entries(LAZYGIT_MAP)) {
      for (const { id, spec } of mapping.ids ?? []) {
        const keys = (rowFor(id) ?? []).map(notationOf);
        if (!keys.includes(spec)) {
          stale.push(`${path} → ${id}: "${spec}" is not among [${keys.join(" ")}]`);
        }
      }
    }
    expect(stale).toEqual([]);
  });

  test("no unmapped path is left without a reason", () => {
    const silent = Object.entries(LAZYGIT_MAP)
      .filter(([, mapping]) => mapping.unmapped !== undefined && mapping.unmapped.trim() === "")
      .map(([path]) => path);
    expect(silent).toEqual([]);
  });

  test("the SPECS stage notation cannot express are exactly the known ones", () => {
    // A spec names the key an import REPLACES, so it needs no notation of its
    // own — but the importer must know which ones it can never WRITE back.
    const unwritable = Object.entries(LAZYGIT_MAP)
      .flatMap(([path, mapping]) => (mapping.ids ?? []).map((one) => ({ path, ...one })))
      .filter((one) => parseKeyNotation(one.spec) === null)
      .map((one) => `${one.path} → ${one.id}: ${one.spec}`);
    expect(unwritable).toEqual([
      // ctrl+j is linefeed on legacy terminals: the curated row may carry it,
      // a user's config may not, so an import rewrites it to <a-down>.
      "commits.moveDownCommit → commits.moveDown: <c-j>",
    ]);
  });

  test("the lazygit DEFAULTS stage notation cannot express are exactly the known ones", () => {
    // setKeyOverrides is all-or-nothing, so an import that emits one of these
    // verbatim refuses the whole config. The importer must rewrite or report
    // them; this pins the set so a new one cannot slip in unnoticed.
    const unexpressible = Object.entries(LAZYGIT_DEFAULTS)
      .filter(([, value]) => value !== "<disabled>")
      .filter(([, value]) => value.split(",").some((atom) => parseKeyNotation(atom) === null))
      .map(([path, value]) => `${path}=${value}`);
    expect(unexpressible.sort()).toEqual([
      "commits.moveDownCommit=<c-j>", // ctrl+j is linefeed on legacy terminals
      "universal.prevBlock-alt2=<backtab>", // spells <s-tab> here
      "universal.prevPage=,", // a BARE comma is stage's alias separator — <comma>
    ]);
  });

  test("the version both tables were read from is recorded", () => {
    expect(LAZYGIT_VERSION).toBe("0.58.1");
  });
});

describe("a lazygit path used where a stage id belongs", () => {
  // The table is module-global: a leaked override would follow every later test
  // in this shard.
  afterEach(() => {
    setKeyOverrides({});
  });

  /** What the LIVE table carries for an id — defaultSpecsForBinding answers the
   *  defaults, which an override by definition does not change. */
  const liveKeys = (id: string) =>
    Object.values(KEY_BINDINGS)
      .flat()
      .filter((binding) => binding.id === id)
      .flatMap((binding) => binding.keys.map(specToNotation));

  test("names the stage id it means, and points at the importer", () => {
    // stage's config file mirrors lazygit's SHAPE, so pasting a lazygit
    // `keybinding:` block in is the obvious mistake to make. Every line of it is
    // an unknown id, and overrides are all-or-nothing, so the whole config used
    // to be refused with nothing to act on.
    const errors = setKeyOverrides({ "universal.return": "<c-g>" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("lazygit's name");
    expect(errors[0]).toContain('"main.back"');
    expect(errors[0]).toContain("stage --import");
    // Refused means refused: the live table still carries esc.
    expect(liveKeys("main.back")).toContain("<esc>");
  });

  test("a path stage has no counterpart for says so, with the reason", () => {
    const errors = setKeyOverrides({ "commits.viewBisectOptions": "B" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("no counterpart");
    expect(errors[0]).toContain("bisect");
  });

  test("a name that is BOTH a lazygit path and a stage id is applied, not rejected", () => {
    // Seven names collide (files.fetch, branches.fastForward, …). The canonical
    // id has to win, or a legitimate stage config would be refused for looking
    // like lazygit.
    expect(setKeyOverrides({ "files.fetch": "<c-f>" })).toEqual([]);
    expect(liveKeys("files.fetch")).toEqual(["<c-f>"]);
  });
});
