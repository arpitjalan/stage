/**
 * `stage --import` — translate a lazygit config into stage's.
 *
 * Sits beside main.tsx rather than in core/ or ui/ because it composes both: the
 * keymap and its lazygit map live in src/ui, the config schema in src/core, and
 * core may not import ui.
 *
 * Three rules the whole thing hangs on:
 *
 * - ONLY WHAT THEY CHANGED. A lazygit config.yml holds overrides, not a full
 *   settings dump, so anything equal to lazygit's default is left alone —
 *   translating defaults would pin stage's keys to lazygit's for every binding
 *   the user never touched. `lazygit -c` gives the INSTALLED version's defaults
 *   when the binary is there; LAZYGIT_DEFAULTS (v0.58.1) is the fallback.
 * - REPLACE ONE KEY, KEEP THE ROW. A stage row often carries several keys
 *   (main.back is esc, h and ←) while lazygit has one field per key, so each
 *   mapping names the single spec that path owns and the others survive.
 * - REPORT, NEVER GUESS. Anything that cannot be translated faithfully — no
 *   counterpart, a key stage's notation cannot express, a collision — is listed
 *   for the user instead of being approximated into the file.
 */

import {
  CONFIG_PATHS,
  configPath,
  saveConfig,
  saveKeyOverrides,
  type CommandPrompt,
  type CustomCommand,
  type CustomCommandOutput,
  type StageConfig,
} from "./core/config";
import { readState, saveState } from "./core/state";
import { compileCustomCommands } from "./ui/customCommands";
import {
  bindingsClaimingSpec,
  defaultSpecsForBinding,
  overrideConflicts,
  parseKeyNotation,
  specToNotation,
  type KeyContext,
} from "./ui/keys";
import { LAZYGIT_DEFAULTS, LAZYGIT_MAP, LAZYGIT_VERSION } from "./ui/lazygitKeys";

export interface ImportReport {
  /** The lazygit config that was read, or null when none was found. */
  source: string | null;
  /** Which lazygit release the defaults came from (installed binary, or ours). */
  defaultsFrom: string;
  /** One line per translated setting or binding. */
  imported: string[];
  /** One line per thing deliberately not translated, each saying why. */
  skipped: string[];
}

/**
 * Tokens for the SAME key that stage spells differently. Only respellings belong
 * here — never a substitution.
 *
 * `<c-j>` was in this table mapped to `<a-down>`, which is wrong: alt+↓ is a
 * different key, right only for commits.moveDownCommit because stage's own row
 * happens to pair them. A user who binds squash to ctrl+j would have been handed
 * alt+↓ silently. It is unexpressible instead, and reported — which costs
 * nothing for the default case, since an unchanged path is never translated.
 */
const REWRITES: Record<string, string> = {
  "<backtab>": "<s-tab>", // the same key, and lazygit's own default for prevBlock-alt2
  ",": "<comma>", // a bare comma is stage's alias separator
};

/** Settings whose name AND meaning already match, so a value copies straight
 *  over. Two are the same axis in a different shape (showGraph's enum against
 *  our boolean, wrapLinesInStagingView's narrower scope) and gui.theme is a
 *  colour table rather than a highlighting id; all are reported and left at
 *  stage's default — a guessed translation would be worse than the default the
 *  user can see and change.
 *
 *  gui.splitDiff is not in that group at all. It splits lazygit's MAIN WINDOW
 *  into unstaged and staged panes, each still a unified diff; stage renders
 *  both sections unconditionally and spends `diffLayout` on something
 *  perpendicular — whether one diff shows old and new side by side. Nothing to
 *  translate, and nothing lost: `always` is what stage already does. */
const SETTINGS: Array<{ path: readonly string[]; field: keyof StageConfig }> = [
  { path: ["gui", "scrollHeight"], field: "scrollSpeed" },
  { path: ["gui", "showFileTree"], field: "fileTree" },
  { path: ["gui", "showCommandLog"], field: "commandLog" },
  { path: ["gui", "sidePanelWidth"], field: "sidebarWidth" },
  { path: ["gui", "expandFocusedSidePanel"], field: "expandFocusedPanel" },
  { path: ["gui", "expandedSidePanelWeight"], field: "expandedPanelWeight" },
  { path: ["gui", "screenMode"], field: "screenMode" },
  { path: ["git", "diffContextSize"], field: "diffContext" },
  { path: ["git", "renameSimilarityThreshold"], field: "renameThreshold" },
  { path: ["git", "localBranchSortOrder"], field: "branchSort" },
  { path: ["git", "remoteBranchSortOrder"], field: "remoteBranchSort" },
  { path: ["git", "autoFetch"], field: "autoFetch" },
  { path: ["git", "disableForcePushing"], field: "disableForcePushing" },
  { path: ["refresher", "fetchInterval"], field: "autoFetchInterval" },
  { path: ["confirmOnQuit"], field: "confirmOnQuit" },
];

const NOT_TRANSLATED: Array<{ path: string; why: string }> = [
  {
    path: "gui.splitDiff",
    why: "stage always shows both; tab switches sides in the staging editor",
  },
  { path: "gui.log.showGraph", why: "an enum against stage's boolean; left at its default" },
  {
    path: "gui.wrapLinesInStagingView",
    why: "stage's gui.wrap covers diffs, the staging editor and commit bodies; left at its default",
  },
  { path: "gui.theme", why: "a colour table; stage's theme is one highlighting id" },
];

function readAt(root: unknown, path: readonly string[]): unknown {
  let node = root;
  for (const segment of path) {
    if (typeof node !== "object" || node === null) {
      return undefined;
    }
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/**
 * Where their config is, WITHOUT reading or writing anything — the first-run
 * prompt needs to know one exists before it offers to import it.
 *
 * An explicit path wins; otherwise `lazygit --print-config-dir` (authoritative —
 * on macOS it answers ~/Library/Application Support/lazygit and IGNORES
 * XDG_CONFIG_HOME, so the env alone cannot be trusted to find it), then the
 * conventional XDG spot for when the binary is not installed.
 */
export async function findLazygitConfig(explicit?: string): Promise<string | null> {
  if (explicit) {
    return (await Bun.file(explicit).exists()) ? explicit : null;
  }
  const candidates: string[] = [];
  try {
    const probe = Bun.spawn(["lazygit", "--print-config-dir"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const dir = (await new Response(probe.stdout).text()).trim();
    await probe.exited;
    if (dir) {
      candidates.push(`${dir}/config.yml`);
    }
  } catch {
    // No lazygit on PATH: fall through to the conventional locations.
  }
  const home = process.env["HOME"] ?? "";
  const xdg = process.env["XDG_CONFIG_HOME"];
  candidates.push(`${xdg ?? `${home}/.config`}/lazygit/config.yml`);
  for (const candidate of candidates) {
    if (await Bun.file(candidate).exists()) {
      return candidate;
    }
  }
  return null;
}

/** The installed lazygit's own defaults, so "did they change it?" stays true
 *  across releases; ours is the fallback when the binary is absent. */
async function loadDefaults(): Promise<{ values: Record<string, string>; from: string }> {
  try {
    const probe = Bun.spawn(["lazygit", "-c"], { stdout: "pipe", stderr: "ignore" });
    const text = await new Response(probe.stdout).text();
    await probe.exited;
    const parsed = Bun.YAML.parse(text) as Record<string, unknown>;
    const keybinding = parsed?.["keybinding"];
    if (typeof keybinding === "object" && keybinding !== null) {
      const values: Record<string, string> = {};
      for (const [section, body] of Object.entries(keybinding as Record<string, unknown>)) {
        for (const [leaf, value] of Object.entries((body ?? {}) as Record<string, unknown>)) {
          values[`${section}.${leaf}`] = Array.isArray(value) ? value.join(",") : String(value);
        }
      }
      if (Object.keys(values).length > 0) {
        return { values, from: "the installed lazygit" };
      }
    }
  } catch {
    // Not installed, or a dump we cannot read: our snapshot is still correct
    // for every path that has not changed since v0.58.1.
  }
  return { values: LAZYGIT_DEFAULTS, from: `our v${LAZYGIT_VERSION} snapshot` };
}

/** Their key in stage's notation, or null when stage cannot express it. */
function translateKey(lazygitValue: string): string | null {
  const atoms = lazygitValue.split(",").map((atom) => atom.trim());
  const spelled = atoms.map((atom) => REWRITES[atom] ?? atom);
  // A bare comma splits into empty atoms, so the rewrite has to happen on the
  // WHOLE value before splitting can be trusted.
  const value = lazygitValue.trim() === "," ? "<comma>" : spelled.join(",");
  return parseKeyNotation(value) === null ? null : value;
}

/**
 * lazygit's `context` values → stage's. Their remoteBranches panel is stage's
 * remotes panel (a tree whose rows are remotes AND their branches), so both land
 * there. Absent on purpose: `status` (stage binds no custom commands to the
 * status panel), `subCommits` and `commitFiles` (isolated modes that own their
 * whole key chain — see CUSTOM_CONTEXTS).
 */
const COMMAND_CONTEXTS: Record<string, string> = {
  global: "global",
  files: "files",
  worktrees: "worktrees",
  localBranches: "branches",
  remotes: "remotes",
  remoteBranches: "remotes",
  tags: "tags",
  commits: "commits",
  reflogCommits: "reflog",
  stash: "stash",
};

/** Prompt fields stage has no equivalent for. Each only changes what the user
 *  SEES while answering, never what the shell runs, so a command carrying one is
 *  imported with the field dropped and a line in the report. */
const PROMPT_EXTRAS = ["initialValue", "suggestions", "valueFormat", "labelFormat"] as const;

/** Command fields in the same category. `after.checkForConflicts` is not here:
 *  stage checks for conflicts after every custom command already. */
const COMMAND_EXTRAS = ["loadingText", "outputTitle"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** One lazygit prompt → one stage prompt, collecting report lines. */
function translatePrompt(
  raw: Record<string, unknown>,
  where: string,
  report: ImportReport,
): CommandPrompt {
  for (const field of PROMPT_EXTRAS) {
    if (raw[field] !== undefined) {
      report.skipped.push(`${where}: prompts.${field} has no stage equivalent — dropped`);
    }
  }
  const options = Array.isArray(raw["options"])
    ? raw["options"].flatMap((one) => {
        const option = asRecord(one);
        const value = asString(option?.["value"]);
        if (option === null || value === undefined) {
          return [];
        }
        if (option["key"] !== undefined) {
          report.skipped.push(`${where}: a per-option shortcut key is not supported — dropped`);
        }
        // lazygit renders name then description as two label halves; stage has
        // one label, so they join rather than one being lost.
        const name = asString(option["name"]);
        const description = asString(option["description"]);
        const label = [name, description].filter(Boolean).join(" — ");
        return [{ value, ...(label === "" ? {} : { label }) }];
      })
    : undefined;
  // A confirm's body is the message under lazygit's title; stage's confirm shows
  // the title alone, so an empty title borrows the body rather than asking
  // nothing at all.
  const title = asString(raw["title"]) ?? "";
  const body = asString(raw["body"]);
  if (body !== undefined && title !== "") {
    report.skipped.push(`${where}: a confirm body is not shown — the title asks it`);
  }
  return {
    type: asString(raw["type"]) ?? "",
    key: asString(raw["key"]) ?? "",
    title: title === "" ? (body ?? "") : title,
    ...(options === undefined ? {} : { options }),
    ...(raw["command"] === undefined ? {} : { command: asString(raw["command"]) ?? "" }),
    ...(raw["filter"] === undefined ? {} : { filter: asString(raw["filter"]) ?? "" }),
  };
}

/**
 * `customCommands` → stage's, entry by entry.
 *
 * The command TEMPLATE copies verbatim: stage speaks lazygit's template surface
 * now, so a translation table would be a second dialect to keep in sync. What it
 * cannot speak (`{{if}}`, `runCommand`, a field needing an extra git call) is
 * caught by compileCustomCommands — the real validator, the one the app runs —
 * and that whole entry is reported rather than written. Never half a shell
 * command: unlike a keybinding, a mistranslation here RUNS.
 *
 * A multi-context entry ("commits, subCommits") expands into one stage command
 * per mappable context, since the key fires in each of them in lazygit.
 */
function translateCustomCommands(raw: unknown, report: ImportReport): CustomCommand[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: CustomCommand[] = [];
  raw.forEach((one, index) => {
    const entry = asRecord(one);
    const where = `customCommands[${index}]`;
    if (entry === null) {
      report.skipped.push(`${where}: not a command`);
      return;
    }
    if (entry["commandMenu"] !== undefined) {
      report.skipped.push(
        `${where}: a commandMenu (several commands under one key) is not supported yet`,
      );
      return;
    }
    const key = asString(entry["key"]);
    const command = asString(entry["command"]);
    if (key === undefined || command === undefined) {
      report.skipped.push(`${where}: needs both a key and a command`);
      return;
    }
    const translatedKey = translateKey(key);
    if (translatedKey === null) {
      report.skipped.push(`${where}: stage cannot express the key "${key}"`);
      return;
    }
    for (const field of COMMAND_EXTRAS) {
      if (entry[field] !== undefined) {
        report.skipped.push(`${where}: ${field} has no stage equivalent — dropped`);
      }
    }
    // 'log', 'logWithPty' and 'popup' all mean "show me the output somewhere
    // stage has no surface for". The command still runs identically, so it is
    // downgraded rather than refused.
    const rawOutput = asString(entry["output"]);
    let output: CustomCommandOutput | undefined;
    if (rawOutput === "none" || rawOutput === "terminal") {
      output = rawOutput;
    } else if (rawOutput !== undefined) {
      output = "none";
      report.skipped.push(
        `${where}: output "${rawOutput}" has no stage surface — output discarded`,
      );
    }
    const prompts = Array.isArray(entry["prompts"])
      ? entry["prompts"].flatMap((prompt) => {
          const record = asRecord(prompt);
          return record === null ? [] : [translatePrompt(record, where, report)];
        })
      : undefined;

    const contexts = (asString(entry["context"]) ?? "global")
      .split(",")
      .map((one) => one.trim())
      .filter((one) => one !== "");
    const mapped = contexts.filter((one) => COMMAND_CONTEXTS[one] !== undefined);
    for (const missing of contexts.filter((one) => COMMAND_CONTEXTS[one] === undefined)) {
      report.skipped.push(`${where}: context "${missing}" has no stage panel for custom commands`);
    }
    for (const context of mapped) {
      const candidate: CustomCommand = {
        key: translatedKey,
        context: COMMAND_CONTEXTS[context]!,
        command,
        ...(output === undefined ? {} : { output }),
        ...(entry["description"] === undefined
          ? {}
          : { description: asString(entry["description"]) ?? "" }),
        ...(prompts === undefined ? {} : { prompts }),
      };
      // The app's own compiler decides whether this is usable — template fields,
      // prompt chain, key notation and context all at once.
      const compiled = compileCustomCommands([candidate]);
      if (compiled.errors.length > 0) {
        report.skipped.push(`${where}: ${compiled.errors[0]}`);
        continue;
      }
      // Custom commands are matched BEFORE the table, so an imported key silently
      // wins over a built-in in that panel. lazygit behaves the same way; the
      // user still deserves to know which verb they just covered.
      const shadowed = compiled.commands[0]?.keys.flatMap((spec) =>
        bindingsClaimingSpec(spec, candidate.context as KeyContext),
      );
      if (shadowed !== undefined && shadowed.length > 0) {
        report.skipped.push(
          `${where}: "${translatedKey}" in ${candidate.context} now shadows ${shadowed.join(", ")}`,
        );
      }
      out.push(candidate);
      report.imported.push(
        `customCommands → ${candidate.context}: ${translatedKey} = ${command.length > 40 ? `${command.slice(0, 40)}…` : command}`,
      );
    }
  });
  return out;
}

export async function importLazygitConfig(options?: { source?: string }): Promise<ImportReport> {
  const source = await findLazygitConfig(options?.source);
  const report: ImportReport = { source, defaultsFrom: "", imported: [], skipped: [] };
  if (!source) {
    return report;
  }
  let config: Record<string, unknown>;
  try {
    config = (Bun.YAML.parse(await Bun.file(source).text()) ?? {}) as Record<string, unknown>;
  } catch (error) {
    report.skipped.push(
      `${source} is not valid YAML (${error instanceof Error ? error.message.split("\n")[0] : "parse failed"})`,
    );
    return report;
  }
  const defaults = await loadDefaults();
  report.defaultsFrom = defaults.from;

  // ── keybindings ────────────────────────────────────────────────────────────
  const keys: Record<string, string> = {};
  for (const [path, mapping] of Object.entries(LAZYGIT_MAP)) {
    const [section, ...rest] = path.split(".");
    const raw = readAt(config["keybinding"], [section!, rest.join(".")]);
    if (raw === undefined) {
      continue; // not in their file: still lazygit's default
    }
    // A scalar or a list of them; anything else in that slot is their typo,
    // not a key we should guess at.
    const value = Array.isArray(raw)
      ? raw.map((one) => String(one)).join(",")
      : typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean"
        ? String(raw)
        : null;
    if (value === null) {
      report.skipped.push(`${path}: not a key ("${JSON.stringify(raw)}")`);
      continue;
    }
    if (value === defaults.values[path]) {
      continue; // unchanged
    }
    if (mapping.unmapped !== undefined) {
      report.skipped.push(`${path}: ${mapping.unmapped}`);
      continue;
    }
    const translated = translateKey(value);
    if (translated === null) {
      report.skipped.push(`${path}: stage cannot express "${value}"`);
      continue;
    }
    for (const { id, spec } of mapping.ids ?? []) {
      // Replace the ONE key this path owns; the row's others stay. DEDUPED
      // because defaultSpecsForBinding unions across contexts, and a row that
      // appears in many of them repeats its keys — global.quit lives in twelve,
      // so a naive keep produced "Q,<c-c>,<c-c>,…" eleven times over.
      const kept = [...new Set(defaultSpecsForBinding(id).map(specToNotation))].filter(
        (one) => one !== spec,
      );
      keys[id] = [translated, ...kept].join(",");
      report.imported.push(`${path} → ${id} = ${keys[id]}`);
    }
  }
  if (Object.keys(config["keybinding"] ?? {}).length > 0) {
    // Their five digits against stage's six panels: theirs apply, the explorer
    // keeps its own rather than being handed a key they never chose.
    const jump = readAt(config["keybinding"], ["universal", "jumpToBlock"]);
    if (Array.isArray(jump) && jump.length < 6) {
      report.skipped.push(
        `universal.jumpToBlock: ${jump.length} keys for stage's 6 panels — the explorer keeps its own`,
      );
    }
  }

  // A translated map must not disable anything; drop the entries that would.
  for (const conflict of overrideConflicts(keys)) {
    const offender = keys[conflict.buriedBy] !== undefined ? conflict.buriedBy : conflict.id;
    delete keys[offender];
    report.imported = report.imported.filter((line) => !line.includes(`→ ${offender} =`));
    report.skipped.push(
      `${offender}: would have left "${conflict.id}" unreachable — kept stage's key`,
    );
  }

  // ── settings ───────────────────────────────────────────────────────────────
  const settings: Partial<StageConfig> = {};
  for (const { path, field } of SETTINGS) {
    const value = readAt(config, path);
    if (value === undefined) {
      continue;
    }
    (settings as Record<string, unknown>)[field] = value;
    report.imported.push(
      `${path.join(".")} → ${CONFIG_PATHS[field].join(".")} = ${JSON.stringify(value)}`,
    );
  }
  for (const { path, why } of NOT_TRANSLATED) {
    if (readAt(config, path.split(".")) !== undefined) {
      report.skipped.push(`${path}: ${why}`);
    }
  }

  const commands = translateCustomCommands(config["customCommands"], report);
  if (commands.length > 0) {
    settings.customCommands = commands;
  }

  if (Object.keys(settings).length > 0) {
    await saveConfig(settings);
  }
  if (Object.keys(keys).length > 0) {
    await saveKeyOverrides(keys);
  }
  return report;
}

/**
 * The first-run decision: is there a lazygit config worth OFFERING to import?
 *
 * Returns its path for the caller to put in front of the user, or null when
 * there is nothing to ask — and in the null case settles onboarding then and
 * there, so the check costs one state read on every later launch instead of a
 * config probe and a lazygit spawn.
 *
 * `source` overrides where to look, as `--import` does: without it the probe
 * spawns `lazygit --print-config-dir`, which on macOS answers ~/Library and
 * IGNORES XDG_CONFIG_HOME — a test that only set the env would read the
 * developer's real config.
 *
 * A stage config.json already on disk means this user has configured stage, so
 * no offer is made: an import replaces keys, and a prompt that could overwrite
 * settings someone chose is worse than making them type `stage --import`.
 */
export async function pendingLazygitImport(options?: { source?: string }): Promise<string | null> {
  const state = await readState();
  if (state.onboarded) {
    return null;
  }
  if (await Bun.file(configPath()).exists()) {
    await saveState({ onboarded: true });
    return null;
  }
  const source = await findLazygitConfig(options?.source);
  if (!source) {
    await saveState({ onboarded: true });
  }
  return source;
}
