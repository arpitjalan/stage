import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addCoAuthorToMessage, runRewriteAuthors } from "./author";

let root: string;
const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: "utf8" });

function commitFile(file: string, message: string, author?: string) {
  fs.appendFileSync(path.join(root, file), "x\n");
  git("add -A");
  git(
    `commit -q -m ${JSON.stringify(message)}${author ? ` --author=${JSON.stringify(author)}` : ""}`,
  );
}

const authorOf = (rev: string) => git(`log -1 --format="%an <%ae>" ${rev}`).trim();
const subjectsOf = () => git("log --format=%s").trim().split("\n");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-author-test-"));
  git("init -q -b main");
  git("config user.email me@example.com");
  git("config user.name Me");
  git("config commit.gpgsign false");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("addCoAuthorToMessage (lazygit's rules)", () => {
  const CO = "Ada <ada@example.com>";
  test("subject-only message gains a blank line then the trailer", () => {
    expect(addCoAuthorToMessage("fix parser", CO)).toBe(`fix parser\n\nCo-authored-by: ${CO}`);
  });
  test("a body gets a separating blank line", () => {
    expect(addCoAuthorToMessage("subject\n\nbody line", CO)).toBe(
      `subject\n\nbody line\n\nCo-authored-by: ${CO}`,
    );
  });
  test("consecutive co-author trailers stack without a blank line", () => {
    const once = addCoAuthorToMessage("subject\n\nbody", "One <1@e>");
    expect(addCoAuthorToMessage(once, "Two <2@e>")).toBe(
      "subject\n\nbody\n\nCo-authored-by: One <1@e>\nCo-authored-by: Two <2@e>",
    );
  });
});

describe("runRewriteAuthors", () => {
  test("HEAD reset-author takes the local identity and does NOT sweep staged changes", async () => {
    commitFile("f.txt", "theirs", "Them <them@example.com>");
    // Staged-but-uncommitted content — --only must leave it staged.
    fs.writeFileSync(path.join(root, "staged.txt"), "pending\n");
    git("add staged.txt");

    await runRewriteAuthors(root, [{ sha: git("rev-parse HEAD").trim(), isHead: true }], {
      kind: "reset",
    });

    expect(authorOf("HEAD")).toBe("Me <me@example.com>");
    expect(git("diff --cached --name-only").trim()).toBe("staged.txt"); // still staged
    expect(git("show --stat --format= HEAD")).not.toContain("staged.txt");
  });

  test("HEAD set-author and co-author; the trailer preserves the message", async () => {
    commitFile("f.txt", "subject line");
    const head = () => git("rev-parse HEAD").trim();
    await runRewriteAuthors(root, [{ sha: head(), isHead: true }], {
      kind: "set",
      author: "Ada Lovelace <ada@example.com>",
    });
    expect(authorOf("HEAD")).toBe("Ada Lovelace <ada@example.com>");

    await runRewriteAuthors(root, [{ sha: head(), isHead: true }], {
      kind: "coauthor",
      author: "Grace Hopper <grace@example.com>",
    });
    expect(git("log -1 --format=%B").trim()).toBe(
      "subject line\n\nCo-authored-by: Grace Hopper <grace@example.com>",
    );
    expect(authorOf("HEAD")).toBe("Ada Lovelace <ada@example.com>"); // untouched
  });

  test("a non-HEAD commit rewrites via the edit-stop rebase; descendants replay clean", async () => {
    commitFile("a.txt", "first");
    commitFile("b.txt", "second", "Them <them@example.com>");
    commitFile("c.txt", "third");
    const middle = git("rev-parse HEAD~1").trim();

    await runRewriteAuthors(root, [{ sha: middle, isHead: false }], {
      kind: "set",
      author: "Ada Lovelace <ada@example.com>",
    });

    expect(authorOf("HEAD~1")).toBe("Ada Lovelace <ada@example.com>");
    expect(subjectsOf()).toEqual(["third", "second", "first"]); // history intact
    expect(authorOf("HEAD")).toBe("Me <me@example.com>"); // descendant untouched
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(false);
  });

  test("a span rewrites every stop in one rebase", async () => {
    commitFile("a.txt", "first");
    commitFile("b.txt", "second", "Them <them@example.com>");
    commitFile("c.txt", "third", "Them <them@example.com>");
    const span = [
      { sha: git("rev-parse HEAD").trim(), isHead: true },
      { sha: git("rev-parse HEAD~1").trim(), isHead: false },
    ];

    await runRewriteAuthors(root, span, { kind: "reset" });

    expect(authorOf("HEAD")).toBe("Me <me@example.com>");
    expect(authorOf("HEAD~1")).toBe("Me <me@example.com>");
    expect(authorOf("HEAD~2")).toBe("Me <me@example.com>"); // was Me already
    expect(subjectsOf()).toEqual(["third", "second", "first"]);
  });

  test("PIN: --no-verify — a failing commit-msg hook cannot block the amend", async () => {
    commitFile("f.txt", "hooked");
    // Repo-local hooksPath (the recorded hazard: an ambient global hooksPath
    // would silently skip this fixture hook).
    const hooks = path.join(root, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "commit-msg"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    git("config core.hooksPath hooks");

    await runRewriteAuthors(root, [{ sha: git("rev-parse HEAD").trim(), isHead: true }], {
      kind: "coauthor",
      author: "Ada <ada@example.com>",
    });
    expect(git("log -1 --format=%B")).toContain("Co-authored-by: Ada");
  });

  test("a stale sha refuses BEFORE any rebase starts", async () => {
    commitFile("a.txt", "first");
    commitFile("b.txt", "second");
    // An unknown object dies in planRebaseRange ("bad object"); a live sha
    // outside the plan dies on the membership check — either way BEFORE any
    // rebase starts, which is the guarantee this test pins.
    const gone = "0123456789012345678901234567890123456789";
    let threw = false;
    try {
      await runRewriteAuthors(root, [{ sha: gone, isHead: false }], { kind: "reset" });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(false);
    expect(subjectsOf()).toEqual(["second", "first"]); // untouched
  });

  test("a bad --author value on a NON-HEAD commit aborts atomically (no stranded rebase)", async () => {
    // git's "--author '…' is not 'Name <email>' and matches no existing
    // author" used to fire MID-rebase and strand a paused rebase behind a
    // fake conflict notice (review-caught MED) — the loop now aborts first.
    commitFile("a.txt", "first");
    commitFile("b.txt", "second");
    const first = git("rev-parse HEAD~1").trim();
    let threw = false;
    try {
      await runRewriteAuthors(root, [{ sha: first, isHead: false }], {
        kind: "set",
        author: "nobody-matches-this-string",
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(fs.existsSync(path.join(root, ".git", "rebase-merge"))).toBe(false); // aborted
    expect(subjectsOf()).toEqual(["second", "first"]); // history untouched
    expect(authorOf("HEAD~1")).toBe("Me <me@example.com>");
  });

  test("empty commits survive as stops and as picks (--empty=keep)", async () => {
    commitFile("a.txt", "first");
    git('commit -q --allow-empty -m "empty stop" --author="Them <them@example.com>"');
    git('commit -q --allow-empty -m "empty pick"');
    commitFile("b.txt", "top");
    const emptyStop = git("rev-parse HEAD~2").trim();

    await runRewriteAuthors(root, [{ sha: emptyStop, isHead: false }], { kind: "reset" });

    expect(subjectsOf()).toEqual(["top", "empty pick", "empty stop", "first"]);
    expect(authorOf("HEAD~2")).toBe("Me <me@example.com>");
  });

  test("co-author across a non-HEAD span stamps each stop's own message", async () => {
    commitFile("a.txt", "first");
    commitFile("b.txt", "second");
    commitFile("c.txt", "third");
    const span = [
      { sha: git("rev-parse HEAD~1").trim(), isHead: false },
      { sha: git("rev-parse HEAD~2").trim(), isHead: false },
    ];

    await runRewriteAuthors(root, span, {
      kind: "coauthor",
      author: "Ada <ada@example.com>",
    });

    expect(git("log -1 --format=%B HEAD~1").trim()).toBe(
      "second\n\nCo-authored-by: Ada <ada@example.com>",
    );
    expect(git("log -1 --format=%B HEAD~2").trim()).toBe(
      "first\n\nCo-authored-by: Ada <ada@example.com>",
    );
    expect(git("log -1 --format=%B HEAD").trim()).toBe("third"); // untouched
  });
});
