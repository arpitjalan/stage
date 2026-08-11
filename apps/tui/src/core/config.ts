import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRANCH_SORTS, type BranchSort } from "./branches";
import { REMOTE_BRANCH_SORTS, type RemoteBranchSort } from "./remotes";

export type DiffLayoutMode = "auto" | "split" | "stack";

/** Which side of the terminal the sidebar (git panels / explorer / search)
 *  occupies. STAGE-ONLY — lazygit's side panels are always on the left. */
export type SidebarSide = "left" | "right";

/** How much room the FOCUSED area gets (lazygit's gui.screenMode + its
 *  --screen-mode flag). Session state: +/_ never write it back, and the config
 *  value drives it only at startup and on a config-editor reload. */
export type ScreenMode = "normal" | "half" | "full";

export type PullMode = "auto" | "merge" | "rebase" | "ff-only";

/** Where a resolved custom command's output goes. "none" runs it through the
 *  serialized mutation queue and reports via a notice; "terminal" suspends the
 *  TUI and hands over stdio for interactive commands (gh, an editor). */
export type CustomCommandOutput = "none" | "terminal";

/** A choice in a `menu` prompt. `label` (if given) is shown; `value` is what
 *  the chosen option interpolates as through {{.Form.KEY}}. */
export interface CommandPromptOption {
  value: string;
  label?: string;
}

/** One question asked before a custom command runs. The answer is bound to
 *  {{.Form.<key>}} in the command template. `input` reads free text; `menu`
 *  picks one `options` entry; `menuFromCommand` picks a line of `command`'s
 *  stdout; `confirm` is a yes/no gate (declining aborts the whole command).
 *  Structurally typed here; deeper checks at compile time. */
export interface CommandPrompt {
  type: string;
  /** Names the answer: referenced as {{.Form.<key>}} in the command. */
  key: string;
  /** Modal heading shown while asking. */
  title: string;
  /** Choices for a `menu` prompt (ignored by other types). */
  options?: CommandPromptOption[];
  /** Shell command whose stdout lines become the menu (menuFromCommand only);
   *  templated like the outer command (selection + earlier answers). */
  command?: string;
  /** Optional regex over each stdout line (menuFromCommand): non-matching lines
   *  drop, group 1 = value, group 2 = label. */
  filter?: string;
}

/** One user-defined command from config.json. Fields are structurally typed
 *  here; key notation, context validity, and the command template are checked
 *  when the bindings are compiled (compileCustomCommands, ui layer). */
export interface CustomCommand {
  /** Trigger, lazygit key notation ("x", "<c-p>"). */
  key: string;
  /** The KeyContext it is active in ("commits", "files", "branches", …). */
  context: string;
  /** Shell command template with {{placeholder}} interpolation. */
  command: string;
  output?: CustomCommandOutput;
  /** Footer/help label; falls back to the command text. */
  description?: string;
  /** Questions asked (in order) before the command runs; answers feed
   *  {{.Form.<key>}}. Absent/empty = run immediately (Part 1 behavior). */
  prompts?: CommandPrompt[];
}

/** User preferences from config.json (all optional). */
export interface StageConfig {
  /** Any hunkdiff theme id, e.g. "github-dark-default", or "auto" to follow
   *  the terminal's light/dark background (OSC 11). */
  theme?: string;
  /** Theme "auto" resolves to this id on a light terminal (default github-light-default). */
  themeLight?: string;
  /** Theme "auto" resolves to this id on a dark terminal (default github-dark-default). */
  themeDark?: string;
  /** Read-only diff layout; "auto" (default) picks split when the pane is wide. */
  diffLayout?: DiffLayoutMode;
  /** Wrap long lines (diff views, staging editor, commit bodies) instead of clipping. */
  wrap?: boolean;
  /** Sidebar width as a fraction of the terminal (lazygit's sidePanelWidth).
   *  Drag the gap between the sidebar and the main pane to change it. */
  sidebarWidth?: number;
  /** Which side the sidebar sits on; default "left". */
  sidebarSide?: SidebarSide;
  /** Give the focused panel a bigger share of the sidebar's height, shrinking
   *  the others rather than hiding them (lazygit's gui.expandFocusedSidePanel).
   *  Default off. */
  expandFocusedPanel?: boolean;
  /** How much bigger, as a MULTIPLIER on the panel's normal share (lazygit's
   *  gui.expandedSidePanelWeight); only read while `expandFocusedPanel` is on.
   *  Out-of-range values are pulled into range rather than dropped. */
  expandedPanelWeight?: number;
  /** Screen mode the app starts in, and returns to on a reload — see ScreenMode. */
  screenMode?: ScreenMode;
  /** Context lines around view-diff hunks (lazygit's diffContextSize). */
  diffContext?: number;
  /** Rename-detection similarity threshold, percent (lazygit's
   *  git.renameSimilarityThreshold); )/( nudge it live. */
  renameThreshold?: number;
  /** Rows one j/k scrolls the main diff pane (lazygit's scrollHeight). */
  scrollSpeed?: number;
  /** Ask before quitting on q (ctrl+c always quits immediately). */
  confirmOnQuit?: boolean;
  /** Stop painting neutral surfaces so terminal transparency shows through. */
  transparentBackground?: boolean;
  /** Files panel as a collapsible directory tree instead of flat paths. */
  fileTree?: boolean;
  /** Show the command-log strip at startup (@ toggles it for the session). */
  commandLog?: boolean;
  /** Graph lanes in the commits panel (lazygit's git.log.showGraph; default on). */
  commitGraph?: boolean;
  /** Default parent directory offered for new worktrees: relative = against the
   *  repo root, ~ expands. STAGE-ONLY — lazygit has no worktree config section
   *  at all (its only `worktrees` key is a keybinding group). */
  worktreeDefaultPath?: string;
  /** Show gitignored entries (greyed) in the explorer; default on. */
  explorerIgnored?: boolean;
  /** How `pull` integrates upstream work: "auto" (default) adds no flag and
   *  defers to git's own pull.rebase/pull.ff config — modern lazygit's stance
   *  (it removed git.pull.mode for exactly this reason). The explicit modes
   *  exist for control from stage without touching git config. */
  pullMode?: PullMode;
  /** Local-branch order in the branches panel (lazygit's `s` menu /
   *  git.localBranchSortOrder). "recency" = last checked out first. */
  branchSort?: BranchSort;
  /** Remote-branch order in the remotes tab (lazygit's remoteBranchSortOrder);
   *  no "recency" — the reflog only records local checkouts. */
  remoteBranchSort?: RemoteBranchSort;
  /** Background `git fetch` on an interval (lazygit's git.autoFetch; default on).
   *  Quiet on failure and constructionally unable to prompt for credentials. */
  autoFetch?: boolean;
  /** Seconds between background fetches (lazygit's refresher.fetchInterval). */
  autoFetchInterval?: number;
  /** Never offer a force push (lazygit's git.disableForcePushing; default off).
   *  A rejected push then reports what happened and stops, so nothing stage
   *  offers can discard commits on a remote. */
  disableForcePushing?: boolean;
  // A boolean where lazygit has an enum (update.method: prompt / background /
  // never). Its "background" mode installs with no prompt, which stage never
  // does, so two of the three values have no meaning here. This note sits
  // ABOVE the doc comment deliberately: the website's config table takes the
  // doc block immediately before the field, and anything between the two
  // breaks that match (parseFields, apps/website/scripts/docs/config.ts).
  /**
   * At launch, stage asks GitHub for the newest release, one time each day
   * (default on). stage shows a notice and does not install the release. The
   * `stage update` command installs it.
   */
  updateCheck?: boolean;
  /**
   * Keybinding overrides: binding id → lazygit-style key notation, e.g.
   * {"files.stage": "x", "global.quit": "<c-q>", "files.stash": "<disabled>"}.
   * Values stay unvalidated here — setKeyOverrides owns ALL validation
   * (including value types), so a bad entry fails loudly at startup instead of
   * being silently dropped.
   */
  keys?: Record<string, unknown>;
  /**
   * User-defined commands. Structurally-invalid entries are dropped at load;
   * entries whose key/context/template fail validation are reported (and
   * skipped) when compiled, so one bad command never disables the rest.
   */
  customCommands?: CustomCommand[];
  /**
   * Custom forge hosts for the browser/PR verbs (lazygit's `services`):
   * git-domain → "provider:web-domain", e.g.
   * {"git.acme.com": "github:git.acme.com"}. github.com/gitlab.com/etc. work
   * with no config; this only names self-hosted or Enterprise instances.
   * Values are validated where they're consumed (hostingService), so a bad
   * entry degrades that one host rather than failing load.
   */
  services?: Record<string, string>;
  /**
   * Language servers for code navigation (go-to-definition in file views).
   * `false` disables the whole feature; a per-server `false` disables one
   * (keyed by the server id — e.g. "typescript", "rust", "go", "python"); a
   * `{ command }` overrides that server's spawn argv (also the test hook).
   * Where two servers claim the same files, the faster one is preferred when
   * it is on PATH ("tsgo" over "typescript", "ty" over "python") — neither is
   * ever installed by accident, so having it is the request to use it. The
   * other answers when the first is absent, disabled, or failed this session,
   * so {"tsgo": false} is how you keep tsserver. Absent = the built-in table,
   * discovered on PATH. Read lazily by src/lsp at spawn-resolution time, NOT
   * threaded through Session props.
   */
  lsp?: false | Record<string, false | { command?: string[] }>;
  /**
   * The code-navigation feature master switch (the options-tab "Code nav"
   * toggle). Default true. Kept SEPARATE from `lsp` so toggling it off/on can't
   * clobber a user's per-server map: `lsp: false` is the hard config-only off,
   * this owns the live toggle. Read lazily by src/lsp at spawn-resolution time.
   */
  codeNav?: boolean;
}

/** Keep the lsp section well-formed: `false` (feature off) passes through; a
 *  map keeps `false` per-server entries and `{ command }` overrides with a
 *  non-empty string[] command. Anything else for an entry is dropped (the
 *  parseServices pattern), so one bad entry never disables the rest. */
function parseLspSection(
  value: unknown,
): false | Record<string, false | { command?: string[] }> | undefined {
  if (value === false) {
    return false;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const lsp: Record<string, false | { command?: string[] }> = {};
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === false) {
      lsp[id] = false;
      continue;
    }
    if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const command = (entry as Record<string, unknown>).command;
      if (
        Array.isArray(command) &&
        command.length > 0 &&
        command.every((part) => typeof part === "string")
      ) {
        lsp[id] = { command: command as string[] };
      }
    }
  }
  return Object.keys(lsp).length > 0 ? lsp : undefined;
}

const CUSTOM_COMMAND_OUTPUTS: readonly CustomCommandOutput[] = ["none", "terminal"];

/** Structurally extract the `prompts` array: each prompt keeps its string
 *  type/key/title (missing → "" so compile reports it, rather than silently
 *  vanishing) and, for menus, well-formed options. A non-array or a non-object
 *  entry is skipped; compile then catches a {{.Form.X}} pointing at the gap. */
function parseCommandPrompts(value: unknown): CommandPrompt[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const prompts: CommandPrompt[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const raw = entry as Record<string, unknown>;
    const prompt: CommandPrompt = {
      type: typeof raw.type === "string" ? raw.type : "",
      key: typeof raw.key === "string" ? raw.key : "",
      title: typeof raw.title === "string" ? raw.title : "",
    };
    if (Array.isArray(raw.options)) {
      prompt.options = raw.options
        .filter(
          (opt): opt is Record<string, unknown> =>
            typeof opt === "object" &&
            opt !== null &&
            typeof (opt as Record<string, unknown>).value === "string",
        )
        .map((opt) => ({
          value: opt.value as string,
          label: typeof opt.label === "string" ? (opt.label as string) : undefined,
        }));
    }
    if (typeof raw.command === "string") {
      prompt.command = raw.command;
    }
    if (typeof raw.filter === "string") {
      prompt.filter = raw.filter;
    }
    prompts.push(prompt);
  }
  return prompts.length > 0 ? prompts : undefined;
}

/** Keep string→string entries; the "provider:webDomain" shape and provider
 *  validity are checked in hostingService (where a bad entry degrades one host,
 *  not load). A non-object, or an empty result, yields undefined. */
function parseServices(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const services: Record<string, string> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === "string") {
      services[key] = val;
    }
  }
  return Object.keys(services).length > 0 ? services : undefined;
}

/** Keep entries that are objects with string key/context/command; a valid
 *  optional output/description/prompts. Deeper validation happens at compile
 *  time. */
function parseCustomCommands(value: unknown): CustomCommand[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const commands: CustomCommand[] = [];
  for (const entry of value) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as Record<string, unknown>).key !== "string" ||
      typeof (entry as Record<string, unknown>).context !== "string" ||
      typeof (entry as Record<string, unknown>).command !== "string"
    ) {
      continue;
    }
    const raw = entry as Record<string, unknown>;
    commands.push({
      key: raw.key as string,
      context: raw.context as string,
      command: raw.command as string,
      output: CUSTOM_COMMAND_OUTPUTS.includes(raw.output as CustomCommandOutput)
        ? (raw.output as CustomCommandOutput)
        : undefined,
      description: typeof raw.description === "string" ? raw.description : undefined,
      prompts: parseCommandPrompts(raw.prompts),
    });
  }
  return commands.length > 0 ? commands : undefined;
}

export function configPath() {
  // XDG_CONFIG_HOME is the platform convention on Linux (and a clean override
  // everywhere); fall back to ~/.config.
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "stage", "config.json");
}

export const DIFF_LAYOUTS: readonly DiffLayoutMode[] = ["auto", "split", "stack"];

/** Cycle order for +/_ — WRAPPING in both directions, probed against lazygit
 *  0.58.1: the third `+` is normal again, so one key alone reaches every mode
 *  and gets back out. */
export const SCREEN_MODES: readonly ScreenMode[] = ["normal", "half", "full"];

export const PULL_MODES: readonly PullMode[] = ["auto", "merge", "rebase", "ff-only"];

export const SIDEBAR_SIDES: readonly SidebarSide[] = ["left", "right"];

/** Settings-modal presets; hand-edited values anywhere in the bounds are kept. */
export const SIDEBAR_WIDTHS: readonly number[] = [0.2, 0.25, 0.3, 0.35, 0.4];
export const DEFAULT_SIDEBAR_WIDTH = 0.3;
// Below 0.15 the panels can't fit their chrome on small terminals; above 0.5
// the main pane loses the room the diff renderer needs. Exported because the
// divider drag clamps to them too — a dragged fraction the loader would reject
// on the next launch is a setting that silently forgets itself.
export const SIDEBAR_WIDTH_MIN = 0.15;
export const SIDEBAR_WIDTH_MAX = 0.5;

/** Settings-modal presets for the expanded panel's multiplier. Unlike
 *  SIDEBAR_WIDTHS these span the WHOLE accepted range, so no weight exists
 *  that only hand-editing can reach. */
export const EXPANDED_PANEL_WEIGHTS: readonly number[] = [1.5, 2, 3, 4];
export const DEFAULT_EXPANDED_PANEL_WEIGHT = 2; // lazygit's own default
// Below 1 the "expanded" panel would be SHORTER than it is unfocused; by 4 the
// other panels are pinned at their minHeight, so a bigger number changes no
// pixel — measured, not assumed.
const EXPANDED_PANEL_WEIGHT_MIN = 1;
const EXPANDED_PANEL_WEIGHT_MAX = 4;

export const DEFAULT_DIFF_CONTEXT = 3; // git's own -U default
export const DIFF_CONTEXT_MAX = 12;

// git's own default rename threshold is 50%; )/( step by 5, clamped 5–100.
export const DEFAULT_RENAME_THRESHOLD = 50;
export const RENAME_THRESHOLD_MIN = 5;
export const RENAME_THRESHOLD_MAX = 100;
export const RENAME_THRESHOLD_STEP = 5;
export const DEFAULT_SCROLL_SPEED = 2;
export const SCROLL_SPEED_MAX = 10;

export const DEFAULT_AUTO_FETCH_INTERVAL = 60; // lazygit's refresher.fetchInterval
// The floor exists for sanity (a 0/negative interval would spin); the ceiling
// (1 day) only rejects obvious typos — anything slower is "off".
const AUTO_FETCH_INTERVAL_MIN = 1;
const AUTO_FETCH_INTERVAL_MAX = 86400;

/**
 * Where each setting LIVES IN THE FILE. The internal shape stays flat (62 read
 * sites across main.tsx and the settings controllers never learn about
 * nesting); this table is the only place that knows the on-disk schema, and it
 * mirrors lazygit's as closely as the two feature sets allow — `gui.` / `git.` /
 * `refresher.` grouping, and lazygit's own leaf names wherever the semantics
 * match. Where they do NOT match, stage keeps its own leaf and the divergence is
 * stated: renaming `wrap` to lazygit's wrapLinesInStagingView would claim a
 * staging-only scope this one does not have. `diffLayout` is not lazygit's
 * splitDiff renamed — that one splits the main window into unstaged and staged
 * panes (stage shows both sections always), while this one chooses whether a
 * single diff renders old and new side by side.
 *
 * Only the importer reads lazygit's own YAML (Bun.YAML.parse), so a same-path
 * type difference — our boolean git.log.showGraph against its enum — is the
 * importer's translation to make, never a paste hazard here.
 */
export const CONFIG_PATHS = {
  theme: ["gui", "theme"],
  themeLight: ["gui", "themeLight"],
  themeDark: ["gui", "themeDark"],
  diffLayout: ["gui", "diffLayout"],
  wrap: ["gui", "wrap"],
  sidebarWidth: ["gui", "sidePanelWidth"],
  // Stage's own leaf: lazygit has no such option, so there is nothing to mirror.
  sidebarSide: ["gui", "sidebarSide"],
  // lazygit's leaves, stage's names: it spells both the column and one panel
  // inside it "side panel", where stage says sidebar for the column and panel
  // for one of the five.
  expandFocusedPanel: ["gui", "expandFocusedSidePanel"],
  expandedPanelWeight: ["gui", "expandedSidePanelWeight"],
  screenMode: ["gui", "screenMode"],
  scrollSpeed: ["gui", "scrollHeight"],
  fileTree: ["gui", "showFileTree"],
  commandLog: ["gui", "showCommandLog"],
  transparentBackground: ["gui", "transparentBackground"],
  explorerIgnored: ["gui", "explorerIgnored"],
  diffContext: ["git", "diffContextSize"],
  renameThreshold: ["git", "renameSimilarityThreshold"],
  branchSort: ["git", "localBranchSortOrder"],
  remoteBranchSort: ["git", "remoteBranchSortOrder"],
  commitGraph: ["git", "log", "showGraph"],
  pullMode: ["git", "pull", "mode"],
  autoFetch: ["git", "autoFetch"],
  disableForcePushing: ["git", "disableForcePushing"],
  worktreeDefaultPath: ["git", "worktreeDefaultPath"],
  autoFetchInterval: ["refresher", "fetchInterval"],
  // lazygit nests this under `update` too (update.method); the leaf differs
  // because the value does — see StageConfig.updateCheck.
  updateCheck: ["update", "check"],
  confirmOnQuit: ["confirmOnQuit"],
  keys: ["keybinding"],
  customCommands: ["customCommands"],
  services: ["services"],
  lsp: ["lsp"],
  codeNav: ["codeNav"],
} as const satisfies Record<keyof StageConfig, readonly string[]>;

/** Read one setting out of the raw file object, following its path. */
function readAt(raw: Record<string, unknown>, path: readonly string[]): unknown {
  let node: unknown = raw;
  for (const segment of path) {
    if (typeof node !== "object" || node === null) {
      return undefined;
    }
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/** Write one setting into a raw file object, creating parents and PRESERVING
 *  every sibling — a shallow spread would drop gui.theme when gui.wrap saves. */
function writeAt(raw: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let node = raw;
  for (const segment of path.slice(0, -1)) {
    const existing = node[segment];
    const child =
      typeof existing === "object" && existing !== null && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>) }
        : {};
    node[segment] = child;
    node = child;
  }
  node[path[path.length - 1]!] = value;
}

/** Deep-set each field at its own path: a shallow spread would clobber a whole
 *  section (saving gui.wrap would delete gui.theme). */
function applyFields(raw: Record<string, unknown>, updates: Partial<StageConfig>): void {
  for (const [field, value] of Object.entries(updates)) {
    writeAt(raw, CONFIG_PATHS[field as keyof StageConfig], value);
  }
}

/**
 * Flat settings as the FILE shape — nested, under lazygit's names.
 *
 * For the one writer that is not this module: the website's mockup generator
 * writes a config.json straight into a temp home. It spelled the nesting itself
 * and went on writing FLAT keys when the schema moved, so every capture
 * silently ignored its theme and diff layout. There is one nesting rule and it
 * lives here.
 */
export function toConfigFile(updates: Partial<Omit<StageConfig, "keys">>): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  applyFields(raw, updates);
  return raw;
}

/** An integer in [min, max], or undefined (bad values fall back to defaults). */
function integerInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

/** Load the config file; malformed or missing files fall back to defaults. */
export async function loadConfig(): Promise<StageConfig> {
  const raw = await readRawConfig();
  // Every field comes through CONFIG_PATHS, so the file's shape lives in ONE
  // place and the validation below stays exactly as it was.
  const at = (field: keyof StageConfig) => readAt(raw, CONFIG_PATHS[field]);
  // Typed readers: `typeof at(x) === "boolean" ? at(x)` cannot narrow across two
  // calls the way a property access did, so the check and the value share one.
  const bool = (field: keyof StageConfig): boolean | undefined => {
    const value = at(field);
    return typeof value === "boolean" ? value : undefined;
  };
  const str = (field: keyof StageConfig): string | undefined => {
    const value = at(field);
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  const fraction = (field: keyof StageConfig, min: number, max: number): number | undefined => {
    const value = at(field);
    return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
      ? value
      : undefined;
  };
  /**
   * A finite number PULLED INTO [min, max]; anything not a number still falls
   * back to the default.
   *
   * The one reader here that clamps instead of rejecting, because it reads a
   * MULTIPLIER: out of range means "as big as it goes", not a typo, and lazygit
   * ships the same key with no validation at all — its users write 8. Rejecting
   * turned that into the default 2, which is the opposite of what was asked
   * for, and silent about it.
   */
  const clamped = (field: keyof StageConfig, min: number, max: number): number | undefined => {
    const value = at(field);
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(Math.max(value, min), max)
      : undefined;
  };
  return {
    theme: str("theme"),
    themeLight: str("themeLight"),
    themeDark: str("themeDark"),
    diffLayout: DIFF_LAYOUTS.includes(at("diffLayout") as DiffLayoutMode)
      ? (at("diffLayout") as DiffLayoutMode)
      : undefined,
    wrap: bool("wrap"),
    sidebarWidth: fraction("sidebarWidth", SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX),
    sidebarSide: SIDEBAR_SIDES.includes(at("sidebarSide") as SidebarSide)
      ? (at("sidebarSide") as SidebarSide)
      : undefined,
    expandFocusedPanel: bool("expandFocusedPanel"),
    expandedPanelWeight: clamped(
      "expandedPanelWeight",
      EXPANDED_PANEL_WEIGHT_MIN,
      EXPANDED_PANEL_WEIGHT_MAX,
    ),
    screenMode: SCREEN_MODES.includes(at("screenMode") as ScreenMode)
      ? (at("screenMode") as ScreenMode)
      : undefined,
    diffContext: integerInRange(at("diffContext"), 0, DIFF_CONTEXT_MAX),
    renameThreshold: integerInRange(
      at("renameThreshold"),
      RENAME_THRESHOLD_MIN,
      RENAME_THRESHOLD_MAX,
    ),
    scrollSpeed: integerInRange(at("scrollSpeed"), 1, SCROLL_SPEED_MAX),
    confirmOnQuit: bool("confirmOnQuit"),
    transparentBackground: bool("transparentBackground"),
    fileTree: bool("fileTree"),
    pullMode: PULL_MODES.includes(at("pullMode") as PullMode)
      ? (at("pullMode") as PullMode)
      : undefined,
    branchSort: BRANCH_SORTS.includes(at("branchSort") as BranchSort)
      ? (at("branchSort") as BranchSort)
      : undefined,
    remoteBranchSort: REMOTE_BRANCH_SORTS.includes(at("remoteBranchSort") as RemoteBranchSort)
      ? (at("remoteBranchSort") as RemoteBranchSort)
      : undefined,
    commandLog: bool("commandLog"),
    commitGraph: bool("commitGraph"),
    worktreeDefaultPath: str("worktreeDefaultPath"),
    explorerIgnored: bool("explorerIgnored"),
    autoFetch: bool("autoFetch"),
    disableForcePushing: bool("disableForcePushing"),
    autoFetchInterval: integerInRange(
      at("autoFetchInterval"),
      AUTO_FETCH_INTERVAL_MIN,
      AUTO_FETCH_INTERVAL_MAX,
    ),
    updateCheck: bool("updateCheck"),
    keys: parseKeysSection(at("keys")),
    customCommands: parseCustomCommands(at("customCommands")),
    services: parseServices(at("services")),
    lsp: parseLspSection(at("lsp")),
    codeNav: bool("codeNav"),
  };
}

// Saves are read-modify-write; rapid settings cycling fires them concurrently,
// so they chain like mutations.ts's enqueue — a stale read can never clobber a
// field another save just wrote.
let saveChain: Promise<unknown> = Promise.resolve();

/**
 * Merge updates into config.json, preserving keys this version doesn't know
 * about (forward compatibility) and creating the file/directory on first save.
 */
export function saveConfig(updates: Partial<Omit<StageConfig, "keys">>) {
  const next = saveChain.then(async () => {
    const raw = await readRawConfig();
    const merged = { ...raw };
    applyFields(merged, updates);
    const file = configPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await Bun.write(file, `${JSON.stringify(merged, null, 2)}\n`);
  });
  // A failed save must not wedge every later one.
  saveChain = next.catch(() => {});
  return next;
}

/**
 * Merge keybinding overrides into config.json's "keys" section (null removes
 * one — reset to default). Kept separate from saveConfig, which deliberately
 * cannot touch "keys": settings rows and the key recorder are different
 * write paths with different validation owners.
 */
export function saveKeyOverrides(updates: Record<string, string | null>) {
  const next = saveChain.then(async () => {
    const raw = await readRawConfig();
    // "keybinding", lazygit's own section name (CONFIG_PATHS.keys).
    const current = readAt(raw, CONFIG_PATHS.keys);
    const existing =
      typeof current === "object" && current !== null && !Array.isArray(current)
        ? (current as Record<string, unknown>)
        : {};
    const keys: Record<string, unknown> = { ...existing };
    for (const [id, value] of Object.entries(updates)) {
      if (value === null) {
        delete keys[id];
      } else {
        keys[id] = value;
      }
    }
    const merged: Record<string, unknown> = { ...raw };
    writeAt(merged, CONFIG_PATHS.keys, keys);
    if (Object.keys(keys).length === 0) {
      delete merged[CONFIG_PATHS.keys[0]!];
    }
    const file = configPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await Bun.write(file, `${JSON.stringify(merged, null, 2)}\n`);
  });
  saveChain = next.catch(() => {});
  return next;
}

/** Wait for every queued config write to land (tests drain this before
 *  tearing down a temp XDG home — a straggler would write into the NEXT
 *  test's sandbox or the real ~/.config). */
export function flushConfigWrites(): Promise<unknown> {
  return saveChain;
}

async function readRawConfig(): Promise<Record<string, unknown>> {
  try {
    const file = Bun.file(configPath());
    if (!(await file.exists())) {
      return {};
    }
    const parsed: unknown = await file.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Keep every entry untouched; setKeyOverrides validates ids, values, notation. */
function parseKeysSection(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
