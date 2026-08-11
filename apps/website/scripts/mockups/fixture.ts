/**
 * The demo repository every mockup is captured from.
 *
 * Commit dates are anchored to the start of the current UTC day, so the age the
 * branches panel renders is stable ("3 days ago") AND two captures on the same
 * day produce byte-identical shas — the generated fragments stay reviewable in a
 * diff instead of churning on every run. See EPOCH for why three days.
 */

import { rm, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const IDENTITY = [
  "-c",
  "user.name=Niko",
  "-c",
  "user.email=niko@openfabric.co",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "init.defaultBranch=main",
];

/**
 * Anchored so the NEWEST commit sits exactly three days before midnight UTC
 * today.
 *
 * The branches panel prints `%(committerdate:relative)`, and git renders hours up
 * to 36 of them — an age a few hours old therefore ticks over every hour, which
 * broke a capture mid-run: the dark exploration recorded "9 hours ago" and the
 * light replay, eleven minutes later, recorded "10". Every state mismatched, and
 * switching theme on the page flipped the number. At three days the string is
 * "3 days ago" for the entire UTC day (git floors: 3.0d through 3.99d all read
 * the same), and it changes at midnight — the same instant this EPOCH does, so
 * the shas and the ages stay in step. Only a run straddling midnight can still
 * split, and recaptureGraph reports it.
 */
const EPOCH = Math.floor(Date.now() / 86_400_000) * 86_400 - 3 * 86_400 - 3 * 3600;

async function git(cwd: string, args: string[], date?: number) {
  const stamp = date === undefined ? undefined : `${date} +0000`;
  const proc = Bun.spawn(["git", ...IDENTITY, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      ...(stamp ? { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp } : {}),
    },
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${await new Response(proc.stderr).text()}`);
  }
  return new Response(proc.stdout).text();
}

async function write(root: string, file: string, body: string) {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
}

/**
 * Source lines stay under ~36 characters on purpose: a 132-column frame leaves
 * each side of the split diff about that much room after the gutters, and the
 * capture must show clean code rather than the renderer's wrap continuations.
 *
 * The `./plan` import is the exception — it stays on ONE line so the exported
 * function lands high enough in the file to be visible in the code-nav
 * vignette's 16-row pane. It sits inside the diff's collapsed context, so the
 * hero never renders it, and the read view clips rather than wraps.
 */

/** The committed version of the file the hero's diff is taken from. */
const PATCH_TS_BEFORE = `import { parseHunks } from "./parse";
import type { Mode } from "./types";
import { buildPatch, emptyPlan, headerFor, keepSide, renderHunk } from "./plan";

/** Minimal patch for the selected
 *  hunks or lines. */
export function buildSelection(
  file: string,
  patch: string,
  mode: Mode,
) {
  const hunks = parseHunks(patch);
  if (!hunks.length) return null;

  const picked = hunks.filter(
    (hunk) => hunk.selected,
  );
  if (!picked.length) {
    throw new Error("nothing picked");
  }

  const header = headerFor(file, mode);
  const texts = picked.map((hunk) =>
    renderHunk(hunk, mode),
  );
  return hunks.join("\\n");
}
`;

/** The worktree version — the edit the hero is reviewing. */
const PATCH_TS_AFTER = `import { parseHunks } from "./parse";
import type { Mode } from "./types";
import { buildPatch, emptyPlan, headerFor, keepSide, renderHunk } from "./plan";

/** Minimal patch for the selected
 *  hunks or lines. */
export function buildSelection(
  file: string,
  patch: string,
  mode: Mode,
) {
  const hunks = parseHunks(patch);
  if (!hunks.length) {
    return emptyPlan(file);
  }
  const keep = keepSide(mode);

  const picked = hunks.filter(
    (hunk) => hunk.selected,
  );
  if (!picked.length) {
    throw new Error("nothing picked");
  }

  const header = headerFor(file, mode);
  const texts = picked.map((hunk) =>
    renderHunk(hunk, keep),
  );
  return buildPatch(header, texts);
}
`;

const APP_TSX_BEFORE = `export function App({ repo }: Props) {
  const [focus, setFocus] =
    useState<PanelId>("files");
  const data = useRepoData(repo);

  return (
    <box flexDirection="row">
      <Sidebar focus={focus} />
      <MainPane data={data.main} />
    </box>
  );
}
`;

const APP_TSX_AFTER = `export function App({ repo }: Props) {
  const [focus, setFocus] =
    useState<PanelId>("files");
  const [modal, setModal] =
    useState<ActiveModal | null>(null);
  const data = useRepoData(repo);

  return (
    <box flexDirection="row">
      <Sidebar focus={focus} />
      <MainPane data={data.main} />
      <ModalHost active={modal} />
    </box>
  );
}
`;

const REBASE_TS_BEFORE = `export async function runTodoRebase(
  repo: string,
  plan: TodoLine[],
) {
  const dir = await mktemp();
  try {
    await writeTodo(dir, plan);
    return await runGit(repo, REBASE);
  } finally {
    await cleanup(dir);
  }
}
`;

const REBASE_TS_AFTER = `export async function runTodoRebase(
  repo: string,
  plan: TodoLine[],
) {
  const dir = await mktemp();
  try {
    await writeTodo(dir, plan);
    const editor = sequenceEditor(dir);
    return await runGit(repo, REBASE, {
      editor,
    });
  } finally {
    await cleanup(dir);
  }
}
`;

const CELLS_TS = `import { charWidth } from "./width";

/** Terminal-cell width of a string,
 *  tabs already expanded. */
export function cellWidth(text: string) {
  let total = 0;
  for (const char of text) {
    total += charWidth(char);
  }
  return total;
}
`;

/**
 * Filler modules so the explorer and the fuzzy filter have a plausible tree to
 * browse. Contents are irrelevant (they are never opened) — the point is depth
 * and realistic names for the subsequence match to hit.
 */
const TREE: Array<[string, string]> = [
  // rootMarkers for lsp/servers.ts — without one the typescript server never
  // starts, so the code-nav shot would capture an empty hover.
  ["package.json", '{\n  "name": "stage",\n  "type": "module"\n}\n'],
  ["tsconfig.json", '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n'],
  ["src/core/gitRunner.ts", "export const runGit = () => {};\n"],
  ["src/core/status.ts", "export const parseStatus = () => [];\n"],
  ["src/core/mutations.ts", "export const enqueue = () => {};\n"],
  ["src/core/diffs.ts", "export const loadDiff = () => \"\";\n"],
  ["src/core/watcher.ts", "export const watch = () => {};\n"],
  ["src/ui/components/Panel.tsx", "export const Panel = () => null;\n"],
  ["src/ui/components/Footer.tsx", "export const Footer = () => null;\n"],
  ["src/ui/components/SidePanels.tsx", "export const SidePanels = () => null;\n"],
  ["src/ui/components/StagingPane.tsx", "export const StagingPane = () => null;\n"],
  ["src/ui/controllers/useStaging.ts", "export const useStaging = () => ({});\n"],
  ["src/ui/keys.ts", "export const KEY_BINDINGS = [];\n"],
  ["src/lib/text.ts", "export const fitText = (s: string) => s;\n"],
  ["src/lib/list.ts", "export const clampIndex = (n: number) => n;\n"],
  ["src/search/fffClient.ts", "export const search = () => [];\n"],
  ["src/hunkdiff/core/parse.ts", "export const parseHunks = () => [];\n"],
  // Several patch-ish names so the fuzzy-filter shot returns a full list rather
  // than two lonely rows.
  ["src/core/patchBuild.ts", "export const buildCustomPatch = () => {};\n"],
  ["src/ui/lib/patchLayout.ts", "export const patchRows = () => [];\n"],
  ["src/hunkdiff/core/patchParse.ts", "export const parsePatch = () => [];\n"],
  ["src/core/dispatch.ts", "export const dispatch = () => {};\n"],
  ["src/hunkdiff/core/width.ts", "export const charWidth = () => 1;\n"],
  // patch.ts's own imports must RESOLVE: an unresolved module makes the code-nav
  // shot capture a diagnostic ("Cannot find module") in the info strip instead of
  // the hover signature it is supposed to show.
  [
    "src/core/types.ts",
    'export interface Hunk {\n  selected: boolean;\n  lines: string[];\n}\n\nexport type Mode = "stage" | "unstage" | "discard";\n',
  ],
  [
    "src/core/parse.ts",
    'import type { Hunk } from "./types";\n\n/** Parse a unified diff into hunks. */\nexport function parseHunks(patch: string): Hunk[] {\n  return patch.split("@@").map((lines) => ({\n    selected: false,\n    lines: [lines],\n  }));\n}\n',
  ],
  [
    "src/core/plan.ts",
    'import type { Hunk, Mode } from "./types";\n\nexport const emptyPlan = (file: string) => `--- a/${file}`;\nexport const keepSide = (mode: Mode) => (mode === "stage" ? "old" : "new");\nexport const headerFor = (file: string, mode: Mode) => `--- a/${file}`;\nexport const renderHunk = (hunk: Hunk, keep: string) => hunk.lines.join("\\n");\nexport const buildPatch = (header: string, texts: string[]) => [header, ...texts].join("\\n");\n',
  ],
];

/** History, oldest first. Subjects are stage's own, so the panel reads true. */
const HISTORY: Array<{ subject: string; files: Array<[string, string]> }> = [
  {
    subject: "ci: embed fff on Linux",
    files: [[".github/workflows/ci.yml", "name: ci\non: [push]\n"], ...TREE],
  },
  {
    subject: "rebase menu + B mark for the todo planner",
    files: [["src/core/rebase.ts", REBASE_TS_BEFORE]],
  },
  {
    subject: "parity trio: a select-all, d discard, s stash",
    files: [["src/ui/App.tsx", APP_TSX_BEFORE]],
  },
  {
    subject: "move commit up/down in the rebase plan",
    files: [["src/core/patch.ts", PATCH_TS_BEFORE], ["README.md", "# stage\n"]],
  },
];

/**
 * Build the repo at `root` and leave it in the working state the mockups show:
 * three modified files, one staged addition, one untracked file.
 */
export async function seedFixture(root: string) {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await git(root, ["init", "-q"]);

  for (const [index, commit] of HISTORY.entries()) {
    for (const [file, body] of commit.files) {
      await write(root, file, body);
    }
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-q", "-m", commit.subject], EPOCH + index * 3600);
  }

  // A local bare remote, pushed BEFORE the newest commit: the status panel then
  // renders real upstream tracking (`main ↑1`) instead of "(no upstream)".
  const remote = path.join(path.dirname(root), "remote.git");
  // Removed, not just re-inited: `init --bare` over an existing repository keeps
  // its refs, and a caller with a FIXED root (the stills) shares this path
  // between runs. The fixture's commit dates are derived from the day, so
  // yesterday's remote holds a `main` that today's history cannot fast-forward
  // — the push is rejected and the whole seed fails.
  await rm(remote, { recursive: true, force: true });
  await git(root, ["init", "-q", "--bare", remote]);
  await git(root, ["remote", "add", "origin", remote]);
  await git(root, ["push", "-q", "-u", "origin", "HEAD~1:refs/heads/main"]);
  await git(root, ["branch", "--set-upstream-to=origin/main", "main"]);

  // The stash is created BEFORE the working state is written — `stash push`
  // takes the whole worktree, so seeding it later would swallow the very
  // changes the mockups are supposed to show.
  await write(root, "src/search/grep.ts", "export const grep = () => [];\n");
  await git(root, ["add", "src/search/grep.ts"]);
  await git(root, ["stash", "push", "-q", "-m", "wip: grep worker"], EPOCH + 5 * 3600);

  // The working state under review.
  await write(root, "src/core/patch.ts", PATCH_TS_AFTER);
  await write(root, "src/ui/App.tsx", APP_TSX_AFTER);
  await write(root, "src/core/rebase.ts", REBASE_TS_AFTER);
  await write(root, "src/lib/cells.ts", CELLS_TS);
  await write(root, "notes.md", "- staging editor: line selection\n- fff: cap the query\n");
  await git(root, ["add", "src/lib/cells.ts"]);

  return root;
}

/**
 * A repository stopped in the middle of a merge, for the conflict flows.
 *
 * Separate from `seedFixture` because a merge needs a CLEAN tree, and that
 * fixture ends with modified files on purpose. Here the history is short and
 * the conflict is small: a resolve view is only readable when both sides fit
 * on screen together.
 *
 * The merge is expected to FAIL. `git merge` exits non-zero on a conflict, so
 * it is run through a tolerant call — the failure is the state we want, and
 * stage reads it from the `.git` marker files rather than from any output.
 */
export async function seedConflictFixture(root: string) {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await git(root, ["init", "-q"]);

  await write(
    root,
    "src/core/retry.ts",
    `export async function retry(run: () => Promise<void>) {\n` +
      `  for (let attempt = 0; attempt < 3; attempt++) {\n` +
      `    try {\n` +
      `      await run();\n` +
      `      return;\n` +
      `    } catch {\n` +
      `      await sleep(100);\n` +
      `    }\n` +
      `  }\n` +
      `}\n`,
  );
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-q", "-m", "retry: three attempts, fixed backoff"], EPOCH);

  // The other branch makes the delay grow.
  await git(root, ["checkout", "-q", "-b", "backoff"]);
  await write(
    root,
    "src/core/retry.ts",
    `export async function retry(run: () => Promise<void>) {\n` +
      `  for (let attempt = 0; attempt < 3; attempt++) {\n` +
      `    try {\n` +
      `      await run();\n` +
      `      return;\n` +
      `    } catch {\n` +
      `      await sleep(100 * 2 ** attempt);\n` +
      `    }\n` +
      `  }\n` +
      `}\n`,
  );
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-q", "-m", "retry: back off exponentially"], EPOCH + 3600);

  // main changes the SAME line to something else: a raised attempt count.
  await git(root, ["checkout", "-q", "main"]);
  await write(
    root,
    "src/core/retry.ts",
    `export async function retry(run: () => Promise<void>) {\n` +
      `  for (let attempt = 0; attempt < 5; attempt++) {\n` +
      `    try {\n` +
      `      await run();\n` +
      `      return;\n` +
      `    } catch {\n` +
      `      await sleep(250);\n` +
      `    }\n` +
      `  }\n` +
      `}\n`,
  );
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-q", "-m", "retry: five attempts, longer wait"], EPOCH + 2 * 3600);

  const merge = Bun.spawn(["git", ...IDENTITY, "merge", "backoff"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  await merge.exited;

  return root;
}

/**
 * A repository where GOING somewhere is worth watching.
 *
 * The shared fixture cannot serve the code-nav flow: its `parse.ts`, `types.ts`
 * and `plan.ts` are one-line stubs that exist so patch.ts's imports RESOLVE
 * (without that, the flow records a "Cannot find module" diagnostic instead of
 * a signature). A jump into a nine-line stub lands on an empty pane, which is
 * what made the recorded jump read as nothing happening.
 *
 * So the destination is the point here: `formatDuration` is a real function
 * with a doc comment and branches, long enough to fill the pane it lands in,
 * and reached from a CALL rather than from an import specifier — hovering an
 * import prints a resolved absolute path (see the mockups README), and jumping
 * from one looks like following an import rather than asking what a function
 * does.
 */
export async function seedCodeNavFixture(root: string) {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await git(root, ["init", "-q"]);

  // tsserver needs a project, or every symbol resolves to `any` and the hover
  // has nothing to say.
  await write(
    root,
    "tsconfig.json",
    `${JSON.stringify(
      { compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["src"] },
      null,
      2,
    )}\n`,
  );
  await write(
    root,
    "src/core/units.ts",
    'export type Unit = "auto" | "ms" | "s" | "m";\n',
  );
  await write(
    root,
    "src/core/duration.ts",
    `import type { Unit } from "./units";

/**
 * Render a millisecond count the way a log line wants to read it.
 *
 * Under a second stays in milliseconds: "0.4s" hides the difference
 * between 400ms and 440ms.
 */
export function formatDuration(ms: number, unit: Unit = "auto"): string {
  if (ms < 0) {
    throw new RangeError("a duration cannot be negative");
  }
  if (unit === "ms" || (unit === "auto" && ms < 1000)) {
    return \`\${Math.round(ms)}ms\`;
  }

  const seconds = ms / 1000;
  if (unit === "s" || (unit === "auto" && seconds < 90)) {
    return \`\${seconds.toFixed(1)}s\`;
  }

  const minutes = seconds / 60;
  if (unit === "m" || (unit === "auto" && minutes < 90)) {
    return \`\${minutes.toFixed(1)}m\`;
  }
  return \`\${(minutes / 60).toFixed(1)}h\`;
}
`,
  );
  // The reading surface. The call to formatDuration sits EARLY, so the cursor
  // reaches it in few hops and the clip spends its time on the jump.
  await write(
    root,
    "src/core/report.ts",
    `import { formatDuration } from "./duration";

export const summary = (ms: number) => \`\${formatDuration(ms)} elapsed\`;

export interface Run {
  name: string;
  ok: boolean;
  elapsedMs: number;
}

export function slowest(runs: Run[]): Run | null {
  let worst: Run | null = null;
  for (const run of runs) {
    if (!worst || run.elapsedMs > worst.elapsedMs) {
      worst = run;
    }
  }
  return worst;
}

export function failures(runs: Run[]): string[] {
  return runs.filter((run) => !run.ok).map((run) => run.name);
}
`,
  );
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-q", "-m", "report: summarize a run"], EPOCH);

  // One modified file, so the git panels are not empty behind the reading pane.
  await write(root, "notes.md", "- report: show the slowest run first\n");
  return root;
}
