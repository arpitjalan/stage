import { afterEach, beforeEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTag } from "./mutations";
import { loadTags } from "./tags";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

function commit(subject: string) {
  fs.appendFileSync(path.join(root, "f.txt"), `${subject}\n`);
  git("add -A");
  git(`commit -qm "${subject}"`);
  return git("rev-parse HEAD").trim();
}

/** An annotated tag with an explicit tagger date (git reads GIT_COMMITTER_DATE). */
function tagAt(name: string, date: string) {
  execSync(`git tag -a ${name} -m ${name}`, {
    cwd: root,
    env: { ...process.env, GIT_COMMITTER_DATE: date },
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-tags-test-"));
  git("init -q -b main");
  git("config user.email t@t");
  git("config user.name t");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test("lightweight and annotated tags both peel to the target commit", async () => {
  const hash = commit("base");
  git("tag light");
  git('tag -a heavy -m "annotation"');

  const tags = await loadTags(root);
  const light = tags.find((tag) => tag.name === "light");
  const heavy = tags.find((tag) => tag.name === "heavy");

  expect(light?.annotated).toBe(false);
  expect(heavy?.annotated).toBe(true);
  // The annotated tag's own objectname is the TAG OBJECT's sha; both must report
  // the commit they point at, which is what every consumer needs.
  expect(light?.commit?.hash).toBe(hash);
  expect(heavy?.commit?.hash).toBe(hash);
});

test("a lightweight tag reports no message — not its target commit's subject", async () => {
  commit("fix the parser");
  git("tag light");
  git('tag -a heavy -m "release notes"');

  const tags = await loadTags(root);

  // The trap: `contents` on a lightweight tag is the TARGET COMMIT's message, so
  // an ungated %(contents:subject) would surface "fix the parser" as a tag message.
  expect(tags.find((tag) => tag.name === "light")?.message).toBe("");
  expect(tags.find((tag) => tag.name === "heavy")?.message).toBe("release notes");
});

test("an annotated tag's date is the tagger's, not its target commit's", async () => {
  // The commit is backdated a year; the tag is created now. %(committerdate) on a
  // tag object is empty/wrong — only %(creatordate) reports the tagger's date.
  const old = "2024-01-01T00:00:00Z";
  fs.writeFileSync(path.join(root, "f.txt"), "x\n");
  git("add -A");
  execSync(`git commit -qm backdated`, {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old },
  });
  git('tag -a heavy -m "tagged today"');

  const heavy = (await loadTags(root)).find((tag) => tag.name === "heavy");

  expect(heavy?.date).not.toBe("");
  expect(heavy?.date).not.toContain("year");
});

test("tags sort newest-created first", async () => {
  commit("base");
  // Explicit tagger dates: tags created in the same second tie under
  // -creatordate and fall back to refname, which would make this pass or fail
  // by alphabetical luck.
  tagAt("first", "2024-01-01T00:00:00Z");
  tagAt("second", "2024-06-01T00:00:00Z");

  expect((await loadTags(root)).map((tag) => tag.name)).toEqual(["second", "first"]);
});

test("a slash in a tag name survives intact", async () => {
  commit("base");
  git("tag release/1.0");

  expect((await loadTags(root)).map((tag) => tag.name)).toContain("release/1.0");
});

test("a multi-line message containing 0x1f parses as exactly one tag", async () => {
  // Seeded through our own mutation (argv + stdin): the shell-interpolating test
  // helper could not carry these bytes. This is the case the record/field layout
  // exists for — a %x1f separator would fracture here, and a newline-record
  // format would fabricate phantom rows.
  const hash = commit("base");
  await createTag(root, "hostile", "HEAD", "subject line\n\nbody  with a separator\nmore");

  const tags = await loadTags(root);

  expect(tags).toHaveLength(1);
  expect(tags[0]?.name).toBe("hostile");
  expect(tags[0]?.commit?.hash).toBe(hash);
  expect(tags[0]?.message).toBe("subject line");
});

test("a tag pointing at a blob survives with no commit", async () => {
  commit("base");
  const blob = git("hash-object -w f.txt").trim();
  git(`tag blobtag ${blob}`);

  const blobtag = (await loadTags(root)).find((tag) => tag.name === "blobtag");

  // Must not throw and must not vanish — the row renders, and consumers needing a
  // commit refuse on their own.
  expect(blobtag).toBeDefined();
  expect(blobtag?.commit).toBeUndefined();
});

test("a repo with no tags loads empty", async () => {
  commit("base");
  expect(await loadTags(root)).toEqual([]);
});
