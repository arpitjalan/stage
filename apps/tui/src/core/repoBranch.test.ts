import { afterEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readRepoHeadLabel } from "./repoBranch";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A throwaway repo with one commit on `main`. */
function seedRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-headlabel-"));
  dirs.push(root);
  const git = (args: string) => execSync(`git ${args}`, { cwd: root, stdio: "ignore" });
  git("init -q -b main");
  git("config user.email test@example.com");
  git("config user.name Test");
  git("config commit.gpgsign false");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git("add -A");
  git("commit -qm base");
  return root;
}

test("an ordinary repo reports the branch its HEAD points at, slashes included", async () => {
  const root = seedRepo();
  expect(await readRepoHeadLabel(root)).toBe("main");
  execSync("git checkout -q -b feature/login", { cwd: root, stdio: "ignore" });
  expect(await readRepoHeadLabel(root)).toBe("feature/login");
});

test("a detached HEAD reports the short hash", async () => {
  const root = seedRepo();
  const head = execSync("git rev-parse HEAD", { cwd: root, encoding: "utf8" }).trim();
  execSync(`git checkout -q --detach ${head}`, { cwd: root, stdio: "ignore" });
  expect(await readRepoHeadLabel(root)).toBe(head.slice(0, 7));
});

test("a linked worktree — .git is a `gitdir:` FILE — reports its own branch", async () => {
  const root = seedRepo();
  const linked = path.join(root, "..", `${path.basename(root)}-wt`);
  dirs.push(linked);
  execSync(`git worktree add -q -b side ${JSON.stringify(linked)}`, { cwd: root, stdio: "ignore" });
  expect(fs.statSync(path.join(linked, ".git")).isDirectory()).toBe(false);
  expect(await readRepoHeadLabel(linked)).toBe("side");
  // The main worktree is unaffected by the linked one's checkout.
  expect(await readRepoHeadLabel(root)).toBe("main");
});

test("a submodule — whose `gitdir:` is RELATIVE — reports its own branch", async () => {
  // The case that makes path.resolve(root, …) load-bearing: git writes the
  // linked-worktree pointer absolute but a submodule's relative
  // ("gitdir: ../.git/modules/sub"), which read literally resolves against the
  // process cwd and finds nothing.
  const outer = seedRepo();
  const inner = seedRepo();
  execSync(`git -c protocol.file.allow=always submodule add -q ${JSON.stringify(inner)} sub`, {
    cwd: outer,
    stdio: "ignore",
  });
  const sub = path.join(outer, "sub");
  expect(fs.readFileSync(path.join(sub, ".git"), "utf8")).toContain("gitdir: ..");
  expect(await readRepoHeadLabel(sub)).toBe("main");

  execSync("git checkout -q -b side", { cwd: sub, stdio: "ignore" });
  expect(await readRepoHeadLabel(sub)).toBe("side");
});

test("a path that is gone answers empty instead of throwing", async () => {
  const root = seedRepo();
  fs.rmSync(root, { recursive: true, force: true });
  expect(await readRepoHeadLabel(root)).toBe("");
  expect(await readRepoHeadLabel(path.join(root, "never", "existed"))).toBe("");
});

test("an unreadable HEAD answers empty — garbage content, and a nonsense .git file", async () => {
  const root = seedRepo();
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "not a ref at all\n");
  expect(await readRepoHeadLabel(root)).toBe("");

  const broken = fs.mkdtempSync(path.join(os.tmpdir(), "stage-headlabel-"));
  dirs.push(broken);
  fs.writeFileSync(path.join(broken, ".git"), "this is not a gitdir pointer\n");
  expect(await readRepoHeadLabel(broken)).toBe("");
});
