import type { ThemeMode } from "@opentui/core";
import { useCallback, useRef, useState } from "react";
import {
  DEFAULT_AUTO_FETCH_INTERVAL,
  DEFAULT_DIFF_CONTEXT,
  DEFAULT_EXPANDED_PANEL_WEIGHT,
  DEFAULT_RENAME_THRESHOLD,
  DEFAULT_SCROLL_SPEED,
  DEFAULT_SIDEBAR_WIDTH,
  DIFF_CONTEXT_MAX,
  DIFF_LAYOUTS,
  EXPANDED_PANEL_WEIGHTS,
  PULL_MODES,
  RENAME_THRESHOLD_MAX,
  RENAME_THRESHOLD_MIN,
  RENAME_THRESHOLD_STEP,
  SCROLL_SPEED_MAX,
  SIDEBAR_WIDTHS,
  saveConfig,
  type StageConfig,
  type DiffLayoutMode,
  type PullMode,
  type SidebarSide,
} from "../../core/config";
import { BRANCH_SORTS, type BranchSort } from "../../core/branches";
import { REMOTE_BRANCH_SORTS, type RemoteBranchSort } from "../../core/remotes";
import { allBindingIds, bindingDisplayById, bindingLabelById } from "../keys";
import {
  AUTO_THEME_ID,
  availableThemeIds,
  isThemeSelection,
  resolveThemeSelection,
  type AutoThemePair,
  type StageTheme,
} from "../theme";

/** The settings modal's sections; tab/[/] cycle through them in this order. */
export type SettingsTab = "theme" | "options" | "keys" | "about";
export const SETTINGS_TABS: readonly SettingsTab[] = ["theme", "options", "keys", "about"];

/** The auto row's display label; the filter matches it too — a label that
 *  says "terminal" and then refuses the query "terminal" reads broken.
 *  It names the BEHAVIOUR (follow the terminal's light/dark mode and swap
 *  between two chosen themes), not "match terminal", which promises matching
 *  COLOURS — something auto has never done, and the name a palette-derived
 *  theme would want. The ☀/☾ marks in the list say WHICH two. */
export const AUTO_THEME_LABEL = "auto (follow terminal light/dark)";

/** The theme-tab display text for a selection. */
export function themeSelectionLabel(id: string): string {
  return id === AUTO_THEME_ID ? AUTO_THEME_LABEL : id;
}

/** Theme SELECTIONS matching a narrowing filter (case-insensitive substring
 *  over the DISPLAYED text): the "auto" pseudo-entry first, then every id. */
export function filterThemeIds(filter: string): readonly string[] {
  const query = filter.trim().toLowerCase();
  const ids = [AUTO_THEME_ID, ...availableThemeIds()];
  return query === ""
    ? ids
    : ids.filter((id) => themeSelectionLabel(id).toLowerCase().includes(query));
}

export type SettingsRowId =
  | "diffLayout"
  | "wrap"
  | "sidebarWidth"
  | "sidebarSide"
  | "expandFocusedPanel"
  | "diffContext"
  | "renameThreshold"
  | "scrollSpeed"
  | "confirmOnQuit"
  | "transparentBackground"
  | "fileTree"
  | "commandLog"
  | "commitGraph"
  | "explorerIgnored"
  | "autoFetch"
  | "disableForcePushing"
  | "updateCheck"
  | "pullMode"
  | "codeNav"
  | "branchSort"
  | "remoteBranchSort";

/** Options-tab sections, in render order. A row carries its group rather than
 *  the list carrying headers: the cursor keeps indexing `optionsRows` exactly
 *  as before, and the modal derives a header wherever the group changes. */
export const SETTINGS_GROUPS = ["Diff", "Interface", "Git", "Behavior"] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];

export interface SettingsRow {
  id: SettingsRowId;
  group: SettingsGroup;
  label: string;
  value: string;
}

/** Options-tab rows matching a narrowing filter (case-insensitive substring
 *  over the label, the id AND the group — the group headers are on screen, so
 *  "interface" reading as a query is the behavior the layout already promises;
 *  the id catches config.json spellings like `renameThreshold`). The VALUE is
 *  deliberately not searched: "on" would match half the list. */
export function filterOptionsRows(rows: SettingsRow[], filter: string): SettingsRow[] {
  const query = filter.trim().toLowerCase();
  return query === ""
    ? rows
    : rows.filter(
        (row) =>
          row.label.toLowerCase().includes(query) ||
          row.id.toLowerCase().includes(query) ||
          row.group.toLowerCase().includes(query),
      );
}

/** The two editable identity rows on the about tab, in cursor order. The
 *  ordinal IS the about-tab selectedIndex, so the enter/click dispatch maps a
 *  cursor position straight to its scope. */
export const IDENTITY_SCOPES = ["repo", "global"] as const;

/** One about-tab row. The first five are read-only diagnostics; a row WITH a
 *  scope is an editable identity row (selectable, enter opens the form). */
export interface AboutRow {
  label: string;
  value: string;
  /** Present only on the two identity rows — marks them navigable/editable. */
  scope?: (typeof IDENTITY_SCOPES)[number];
}

/** One keys-tab row: a binding with its LIVE keys and override state. */
export interface KeysRow {
  id: string;
  /** The binding's human label — `plan.moveDown` does not say what it does. */
  label: string;
  /** Live display ("" while disabled). */
  display: string;
  state: "default" | "custom" | "disabled";
}

/** The context an id belongs to ("global.settings" → "global"); the keys tab
 *  draws a header per context, the way the help reference already does. */
export function keysRowGroup(id: string): string {
  const dot = id.indexOf(".");
  return dot === -1 ? id : id.slice(0, dot);
}

/**
 * Collect each context's rows into one contiguous run, in the order the
 * contexts first appear. Without this a context can span several runs, and the
 * settings modal would then draw its header once per run — which React sees as
 * duplicate keys and answers by duplicating or dropping rows.
 */
function groupByContext(rows: KeysRow[]): KeysRow[] {
  const order: string[] = [];
  const sections = new Map<string, KeysRow[]>();
  for (const row of rows) {
    const group = keysRowGroup(row.id);
    let section = sections.get(group);
    if (section === undefined) {
      section = [];
      sections.set(group, section);
      order.push(group);
    }
    section.push(row);
  }
  return order.flatMap((group) => sections.get(group) ?? []);
}

/** Keys-tab rows matching a narrowing filter (case-insensitive substring over
 *  the id AND the label — searching "stash" should find `stash.apply` whether
 *  the user is thinking in ids or in words). */
export function filterKeysRows(rows: KeysRow[], filter: string): KeysRow[] {
  const query = filter.trim().toLowerCase();
  return query === ""
    ? rows
    : rows.filter(
        (row) => row.id.toLowerCase().includes(query) || row.label.toLowerCase().includes(query),
      );
}

/** The preset nearest `value`, so a hand-edited off-preset number (0.33, 2.7)
 *  enters a cycle where it sits rather than snapping to the list's start. */
function nearestPreset(presets: readonly number[], value: number): number {
  return presets.reduce(
    (best, preset, index) =>
      Math.abs(preset - value) < Math.abs(presets[best]! - value) ? index : best,
    0,
  );
}

/**
 * One live setting as a state+ref lockstep pair: repeated cycle keys landing
 * in one tick must each advance from the previous press (state would still
 * show the last render). Every write goes through `set`, which updates both —
 * the invariant the hand-written pairs used to carry per comment.
 */
function useSettingState<T>(initial: T) {
  const [value, setValue] = useState(initial);
  const ref = useRef(initial);
  const set = useCallback((next: T) => {
    ref.current = next;
    setValue(next);
  }, []);
  return { value, ref, set } as const;
}

export interface InitialSettings {
  theme: StageTheme;
  /** What the user PICKED: a theme id, or "auto" (theme above is its resolution). */
  themeSelection: string;
  /** Config-defined themeLight/themeDark targets for the auto selection. */
  themeAuto: AutoThemePair;
  diffLayout: DiffLayoutMode;
  wrap: boolean;
  sidebarWidth: number;
  sidebarSide: SidebarSide;
  expandFocusedPanel: boolean;
  expandedPanelWeight: number;
  diffContext: number;
  renameThreshold: number;
  scrollSpeed: number;
  confirmOnQuit: boolean;
  transparentBackground: boolean;
  fileTree: boolean;
  commandLog: boolean;
  commitGraph: boolean;
  explorerIgnored: boolean;
  autoFetch: boolean;
  autoFetchInterval: number;
  disableForcePushing: boolean;
  /** Launch-time check for a newer release (a notice only, never installs). */
  updateCheck: boolean;
  pullMode: PullMode;
  branchSort: BranchSort;
  remoteBranchSort: RemoteBranchSort;
  /** Code navigation (LSP go-to-definition / jump-to-symbol) master switch. */
  codeNav: boolean;
  /** Default parent dir for new worktrees (config-file only, no row). */
  worktreeDefaultPath: string | undefined;
  /** Custom forge hosts for the browser/PR verbs (config-file only, no row). */
  services: Record<string, string> | undefined;
}

/**
 * Owns every live-cyclable preference: the state+ref pairs, the settings-modal
 * row lists (one per tab), and the cycle dispatch (which applies live and
 * persists via saveConfig). Adding a setting means touching THIS file plus
 * config.ts — the row list and the cycle switch sit side by side so they
 * cannot drift.
 *
 * The theme is not a cyclable row: the theme tab's cursor previews it (a
 * render-time derivation in the shell), and commitTheme — enter — is the only
 * path that applies AND persists it.
 */
export function useSettings(
  initial: InitialSettings,
  keyOverrideIds: readonly string[],
  onSaveError: (error: unknown) => void,
  /** Live terminal mode for the "auto" selection (the shell owns the renderer). */
  getThemeMode: () => ThemeMode | null,
) {
  const theme = useSettingState(initial.theme);
  const themeSelection = useSettingState(initial.themeSelection);
  // State+ref pair (not a bare ref): the theme tab renders ☀/☾ markers on
  // the target rows, so a change must repaint.
  const themeAuto = useSettingState(initial.themeAuto);
  /** Resolve a selection ("auto" or a theme id) against the CURRENT mode.
   *  Stable (everything inside is a ref or a stable setter) so the shell's
   *  renderer subscription effect doesn't resubscribe every render. */
  const resolveSelection = useCallback(
    (selection: string) => resolveThemeSelection(selection, getThemeMode(), themeAuto.ref.current),
    [getThemeMode, themeAuto.ref],
  );
  const diffLayout = useSettingState(initial.diffLayout);
  const wrap = useSettingState(initial.wrap);
  const sidebarWidth = useSettingState(initial.sidebarWidth);
  const sidebarSide = useSettingState(initial.sidebarSide);
  const expandFocusedPanel = useSettingState(initial.expandFocusedPanel);
  const expandedPanelWeight = useSettingState(initial.expandedPanelWeight);
  const diffContext = useSettingState(initial.diffContext);
  const renameThreshold = useSettingState(initial.renameThreshold);
  const scrollSpeed = useSettingState(initial.scrollSpeed);
  const confirmOnQuit = useSettingState(initial.confirmOnQuit);
  const transparentBackground = useSettingState(initial.transparentBackground);
  const fileTree = useSettingState(initial.fileTree);
  // The strip's LIVE visibility. The options row toggles AND persists (the
  // startup default); the @ menu flips only the live value — session-only by
  // design, so the shell calls commandLog.set directly.
  const commandLog = useSettingState(initial.commandLog);
  const commitGraph = useSettingState(initial.commitGraph);
  const explorerIgnored = useSettingState(initial.explorerIgnored);
  // The background-fetch timer's live switch: the shell's effect re-arms on
  // every change, so the toggle applies immediately, no restart. The interval
  // has no settings row (config-file only) but still lives HERE so the
  // config-editor reload applies it live like every other numeric pref.
  const autoFetch = useSettingState(initial.autoFetch);
  const autoFetchInterval = useSettingState(initial.autoFetchInterval);
  const disableForcePushing = useSettingState(initial.disableForcePushing);
  // Latched at mount by useUpdateCheck, so a mid-session toggle takes effect at
  // the NEXT launch (see the comment there — a live re-arm would pop a notice
  // over the settings modal the user is standing in). It lives here for the
  // config-editor reload and the row, like every other pref.
  const updateCheck = useSettingState(initial.updateCheck);
  // Read at pull time via the ref (the handler lives in a controller).
  const pullMode = useSettingState(initial.pullMode);
  // Panel ORDER, so the batch refresh reads these refs when it reloads the
  // branch lists; the `s` menus write them through the same setters.
  const branchSort = useSettingState(initial.branchSort);
  const remoteBranchSort = useSettingState(initial.remoteBranchSort);
  // The code-nav master switch. useCodeNav reads the ref for the session-level
  // short-circuit; the lazy config read stays the spawn layer's source of truth.
  const codeNav = useSettingState(initial.codeNav);
  // Config-file only (like the interval): lives here so a config-editor
  // reload applies it live.
  const worktreeDefaultPath = useSettingState(initial.worktreeDefaultPath);
  // Config-file only (custom forge hosts): here so a reload applies it live.
  const services = useSettingState(initial.services);

  /** Set + persist the branch orders. The `s` menus and the options rows
   *  share these write paths, the toggleFileTree precedent. */
  const setBranchSort = (next: BranchSort) => {
    branchSort.set(next);
    void saveConfig({ branchSort: next }).catch(onSaveError);
  };
  const setRemoteBranchSort = (next: RemoteBranchSort) => {
    remoteBranchSort.set(next);
    void saveConfig({ remoteBranchSort: next }).catch(onSaveError);
  };

  /** Write the LIVE sidebar width to the config file. The divider drag sets
   *  the value through `sidebarWidth.set` on every column it crosses and calls
   *  this once on release: a write per column would rewrite config.json dozens
   *  of times per gesture, and only the released width is a decision. */
  const persistSidebarWidth = () => {
    void saveConfig({ sidebarWidth: sidebarWidth.ref.current }).catch(onSaveError);
  };

  /** Flip the files-panel tree view and persist — the ` binding and the
   *  options row share this one write path. */
  const toggleFileTree = () => {
    const next = !fileTree.ref.current;
    fileTree.set(next);
    void saveConfig({ fileTree: next }).catch(onSaveError);
  };

  // The theme-tab PREVIEW never lands here: the shell derives it from the
  // modal cursor at render time (so it can't desync under batched keys and
  // vanishes with the modal). Committing and a terminal mode flip (while the
  // selection is "auto") are the only theme writes.
  /** Apply AND persist a selection; the checkmark (themeSelection.value) follows. */
  const commitTheme = (selection: string) => {
    themeSelection.set(selection);
    theme.set(resolveSelection(selection));
    void saveConfig({ theme: selection }).catch(onSaveError);
  };

  /** The terminal answered (or changed) its light/dark mode: re-resolve auto. */
  const onThemeModeChange = useCallback(() => {
    if (themeSelection.ref.current === AUTO_THEME_ID) {
      theme.set(resolveSelection(AUTO_THEME_ID));
    }
  }, [themeSelection.ref, theme.set, resolveSelection]);

  /** Set one auto target (L/D on a theme-tab row) and persist it. Works with
   *  ANY committed selection — configuring the targets before switching to
   *  auto is the natural order — but only repaints the theme when the
   *  committed selection is auto (the caller's notice explains the scope). */
  const setAutoTarget = (mode: "light" | "dark", id: string) => {
    themeAuto.set({ ...themeAuto.ref.current, [mode]: id });
    if (themeSelection.ref.current === AUTO_THEME_ID) {
      theme.set(resolveSelection(AUTO_THEME_ID));
    }
    void saveConfig(mode === "light" ? { themeLight: id } : { themeDark: id }).catch(onSaveError);
  };

  /**
   * Adopt a freshly RELOADED config (the in-$EDITOR flow) — the file is now
   * the source of truth, so every pref resets to its value or its default
   * (same fallbacks main.tsx applies at startup). Nothing is saved back:
   * echoing the file into itself would clobber a concurrent hand edit.
   */
  const applyLoadedConfig = (config: StageConfig) => {
    // No theme key ≠ "reset to default": the session theme may come from the
    // --theme flag or an in-modal commit, neither of which the file records.
    // A file WITH a theme wins (editing it is the explicit gesture).
    themeAuto.set({ light: config.themeLight, dark: config.themeDark });
    const requested = config.theme ?? themeSelection.ref.current;
    const resolved = resolveSelection(requested);
    // A typo'd theme resolves to a fallback; the selection must follow it
    // (same normalization as startup) so the checkmark stays truthful.
    themeSelection.set(isThemeSelection(requested) ? requested : resolved.id);
    theme.set(resolved);
    diffLayout.set(config.diffLayout ?? "auto");
    wrap.set(config.wrap ?? true);
    sidebarWidth.set(config.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH);
    sidebarSide.set(config.sidebarSide ?? "left");
    expandFocusedPanel.set(config.expandFocusedPanel ?? false);
    expandedPanelWeight.set(config.expandedPanelWeight ?? DEFAULT_EXPANDED_PANEL_WEIGHT);
    diffContext.set(config.diffContext ?? DEFAULT_DIFF_CONTEXT);
    renameThreshold.set(config.renameThreshold ?? DEFAULT_RENAME_THRESHOLD);
    scrollSpeed.set(config.scrollSpeed ?? DEFAULT_SCROLL_SPEED);
    confirmOnQuit.set(config.confirmOnQuit ?? false);
    transparentBackground.set(config.transparentBackground ?? false);
    fileTree.set(config.fileTree ?? false);
    commandLog.set(config.commandLog ?? false);
    commitGraph.set(config.commitGraph ?? true);
    explorerIgnored.set(config.explorerIgnored ?? true);
    autoFetch.set(config.autoFetch ?? true);
    autoFetchInterval.set(config.autoFetchInterval ?? DEFAULT_AUTO_FETCH_INTERVAL);
    disableForcePushing.set(config.disableForcePushing ?? false);
    updateCheck.set(config.updateCheck ?? true);
    pullMode.set(config.pullMode ?? "auto");
    branchSort.set(config.branchSort ?? "date");
    remoteBranchSort.set(config.remoteBranchSort ?? "date");
    codeNav.set(config.codeNav ?? true);
    worktreeDefaultPath.set(config.worktreeDefaultPath);
    services.set(config.services);
  };

  // The single source for the options-tab rows this render: the modal renders
  // it, the keyboard gate derives its row count from it, and cycle() switches
  // on row id — adding a row cannot silently miss a site.
  // Grouped and ordered for READING: related settings sit together, and the
  // modal draws a header wherever `group` changes. Labels are spelled out —
  // the old abbreviations ("Rename sim.", "Remote sort") were forced by a
  // fixed 14-cell label column that the right-aligned value layout retired.
  const optionsRows: SettingsRow[] = [
    { id: "diffLayout", group: "Diff", label: "Diff layout", value: diffLayout.value },
    { id: "wrap", group: "Diff", label: "Wrap lines", value: wrap.value ? "on" : "off" },
    {
      id: "diffContext",
      group: "Diff",
      label: "Diff context",
      value: `${diffContext.value} line${diffContext.value === 1 ? "" : "s"}`,
    },
    {
      id: "renameThreshold",
      group: "Diff",
      label: "Rename similarity",
      value: `${renameThreshold.value}%`,
    },
    {
      id: "sidebarWidth",
      group: "Interface",
      label: "Sidebar width",
      value: `${Math.round(sidebarWidth.value * 100)}%`,
    },
    {
      id: "sidebarSide",
      group: "Interface",
      label: "Sidebar side",
      value: sidebarSide.value,
    },
    {
      id: "expandFocusedPanel",
      group: "Interface",
      label: "Expand focused panel",
      value: expandFocusedPanel.value ? `${expandedPanelWeight.value}×` : "off",
    },
    {
      id: "fileTree",
      group: "Interface",
      label: "File tree",
      value: fileTree.value ? "on" : "off",
    },
    {
      id: "commitGraph",
      group: "Interface",
      label: "Commit graph",
      value: commitGraph.value ? "on" : "off",
    },
    {
      id: "commandLog",
      group: "Interface",
      label: "Command log",
      value: commandLog.value ? "on" : "off",
    },
    // "Ignored files" (not "Explorer ignored") because it is the clearer name,
    // not because of width.
    {
      id: "explorerIgnored",
      group: "Interface",
      label: "Ignored files",
      value: explorerIgnored.value ? "on" : "off",
    },
    {
      id: "transparentBackground",
      group: "Interface",
      label: "Transparency",
      value: transparentBackground.value ? "on" : "off",
    },
    {
      id: "scrollSpeed",
      group: "Interface",
      label: "Scroll speed",
      value: `${scrollSpeed.value} row${scrollSpeed.value === 1 ? "" : "s"}`,
    },
    { id: "autoFetch", group: "Git", label: "Auto fetch", value: autoFetch.value ? "on" : "off" },
    {
      id: "disableForcePushing",
      group: "Git",
      label: "Force push",
      value: disableForcePushing.value ? "disabled" : "allowed",
    },
    { id: "pullMode", group: "Git", label: "Pull mode", value: pullMode.value },
    { id: "branchSort", group: "Git", label: "Branch sort", value: branchSort.value },
    {
      id: "remoteBranchSort",
      group: "Git",
      label: "Remote branch sort",
      value: remoteBranchSort.value,
    },
    {
      id: "confirmOnQuit",
      group: "Behavior",
      label: "Confirm on quit",
      value: confirmOnQuit.value ? "on" : "off",
    },
    {
      id: "codeNav",
      group: "Behavior",
      label: "Code navigation",
      value: codeNav.value ? "on" : "off",
    },
    {
      id: "updateCheck",
      group: "Behavior",
      label: "Update check",
      value: updateCheck.value ? "on" : "off",
    },
  ];

  // Keys-tab rows: EVERY binding with its LIVE display (bindingDisplayById —
  // a row here can never disagree with dispatch) and its override state.
  // The shell owns the actions (record/disable/reset live in App).
  const overridden = new Set(keyOverrideIds);
  // Grouped by context here, at the SOURCE, not just when rendering: the
  // cursor indexes this array, so display order has to equal row order or j/k
  // would jump around the grouped list. allBindingIds returns PRIMARY-context
  // order, in which one id prefix can appear in several separate runs.
  const keysRows: KeysRow[] = groupByContext(
    allBindingIds().map((id) => {
      const display = bindingDisplayById(id);
      return {
        id,
        label: bindingLabelById(id),
        display,
        state: (overridden.has(id)
          ? display === ""
            ? "disabled"
            : "custom"
          : "default") as KeysRow["state"],
      };
    }),
  );

  // Takes the row ID, not its position: the options tab filters, so a cursor
  // index addresses the NARROWED list while this switch reads the full one —
  // an index would cycle whatever setting happened to sit at that offset.
  const cycle = (rowId: SettingsRowId | null, direction: 1 | -1) => {
    const row = optionsRows.find((candidate) => candidate.id === rowId);
    if (!row) {
      return;
    }
    if (row.id === "diffLayout") {
      const index = DIFF_LAYOUTS.indexOf(diffLayout.ref.current);
      const next = DIFF_LAYOUTS[(index + direction + DIFF_LAYOUTS.length) % DIFF_LAYOUTS.length]!;
      diffLayout.set(next);
      void saveConfig({ diffLayout: next }).catch(onSaveError);
    } else if (row.id === "wrap") {
      const next = !wrap.ref.current;
      wrap.set(next);
      void saveConfig({ wrap: next }).catch(onSaveError);
    } else if (row.id === "sidebarWidth") {
      const index = nearestPreset(SIDEBAR_WIDTHS, sidebarWidth.ref.current);
      const next =
        SIDEBAR_WIDTHS[(index + direction + SIDEBAR_WIDTHS.length) % SIDEBAR_WIDTHS.length]!;
      sidebarWidth.set(next);
      void saveConfig({ sidebarWidth: next }).catch(onSaveError);
    } else if (row.id === "sidebarSide") {
      const next: SidebarSide = sidebarSide.ref.current === "left" ? "right" : "left";
      sidebarSide.set(next);
      void saveConfig({ sidebarSide: next }).catch(onSaveError);
    } else if (row.id === "expandFocusedPanel") {
      // One cycle over `off` + the presets: position 0 is off, so a weight row
      // that does nothing (the toggle off) is unrepresentable.
      const steps = EXPANDED_PANEL_WEIGHTS.length + 1;
      const position = expandFocusedPanel.ref.current
        ? nearestPreset(EXPANDED_PANEL_WEIGHTS, expandedPanelWeight.ref.current) + 1
        : 0;
      const next = (position + direction + steps) % steps;
      if (next === 0) {
        expandFocusedPanel.set(false);
        // Only the flag is written: the stored weight is a hand-edited or
        // imported value the settings row has no business clobbering on its
        // way past off.
        void saveConfig({ expandFocusedPanel: false }).catch(onSaveError);
      } else {
        const weight = EXPANDED_PANEL_WEIGHTS[next - 1]!;
        expandFocusedPanel.set(true);
        expandedPanelWeight.set(weight);
        void saveConfig({ expandFocusedPanel: true, expandedPanelWeight: weight }).catch(
          onSaveError,
        );
      }
    } else if (row.id === "diffContext") {
      const steps = DIFF_CONTEXT_MAX + 1; // 0..MAX inclusive, wrapping
      const next = (diffContext.ref.current + direction + steps) % steps;
      diffContext.set(next);
      void saveConfig({ diffContext: next }).catch(onSaveError);
    } else if (row.id === "renameThreshold") {
      // 5..100 in steps of 5, wrapping (the diffContext idiom); a hand-edited
      // off-step value enters at the nearest step. The )/( nudge CLAMPS instead
      // (App.tsx) — same split diffContext's }/{ nudge and this row already make.
      const count = (RENAME_THRESHOLD_MAX - RENAME_THRESHOLD_MIN) / RENAME_THRESHOLD_STEP + 1;
      const index = Math.round(
        (renameThreshold.ref.current - RENAME_THRESHOLD_MIN) / RENAME_THRESHOLD_STEP,
      );
      const next =
        ((index + direction + count) % count) * RENAME_THRESHOLD_STEP + RENAME_THRESHOLD_MIN;
      renameThreshold.set(next);
      void saveConfig({ renameThreshold: next }).catch(onSaveError);
    } else if (row.id === "scrollSpeed") {
      // 1..MAX inclusive, wrapping.
      const next =
        ((scrollSpeed.ref.current - 1 + direction + SCROLL_SPEED_MAX) % SCROLL_SPEED_MAX) + 1;
      scrollSpeed.set(next);
      void saveConfig({ scrollSpeed: next }).catch(onSaveError);
    } else if (row.id === "confirmOnQuit") {
      const next = !confirmOnQuit.ref.current;
      confirmOnQuit.set(next);
      void saveConfig({ confirmOnQuit: next }).catch(onSaveError);
    } else if (row.id === "transparentBackground") {
      const next = !transparentBackground.ref.current;
      transparentBackground.set(next);
      void saveConfig({ transparentBackground: next }).catch(onSaveError);
    } else if (row.id === "fileTree") {
      toggleFileTree();
    } else if (row.id === "commandLog") {
      const next = !commandLog.ref.current;
      commandLog.set(next);
      void saveConfig({ commandLog: next }).catch(onSaveError);
    } else if (row.id === "commitGraph") {
      const next = !commitGraph.ref.current;
      commitGraph.set(next);
      void saveConfig({ commitGraph: next }).catch(onSaveError);
    } else if (row.id === "explorerIgnored") {
      const next = !explorerIgnored.ref.current;
      explorerIgnored.set(next);
      void saveConfig({ explorerIgnored: next }).catch(onSaveError);
    } else if (row.id === "autoFetch") {
      const next = !autoFetch.ref.current;
      autoFetch.set(next);
      void saveConfig({ autoFetch: next }).catch(onSaveError);
    } else if (row.id === "disableForcePushing") {
      const next = !disableForcePushing.ref.current;
      disableForcePushing.set(next);
      void saveConfig({ disableForcePushing: next }).catch(onSaveError);
    } else if (row.id === "updateCheck") {
      const next = !updateCheck.ref.current;
      updateCheck.set(next);
      void saveConfig({ updateCheck: next }).catch(onSaveError);
    } else if (row.id === "pullMode") {
      const index = PULL_MODES.indexOf(pullMode.ref.current);
      const next = PULL_MODES[(index + direction + PULL_MODES.length) % PULL_MODES.length]!;
      pullMode.set(next);
      void saveConfig({ pullMode: next }).catch(onSaveError);
    } else if (row.id === "branchSort") {
      const index = BRANCH_SORTS.indexOf(branchSort.ref.current);
      const next = BRANCH_SORTS[(index + direction + BRANCH_SORTS.length) % BRANCH_SORTS.length]!;
      setBranchSort(next);
    } else if (row.id === "remoteBranchSort") {
      const index = REMOTE_BRANCH_SORTS.indexOf(remoteBranchSort.ref.current);
      const next =
        REMOTE_BRANCH_SORTS[
          (index + direction + REMOTE_BRANCH_SORTS.length) % REMOTE_BRANCH_SORTS.length
        ]!;
      setRemoteBranchSort(next);
    } else if (row.id === "codeNav") {
      // Owns `codeNav` — NOT the `lsp` section — so an off/on cycle can't
      // clobber a user's per-server map.
      const next = !codeNav.ref.current;
      codeNav.set(next);
      void saveConfig({ codeNav: next }).catch(onSaveError);
    }
  };

  return {
    theme,
    themeSelection,
    themeAuto,
    setAutoTarget,
    /** Resolve a theme-tab cursor selection for the render-time preview. The
     *  mode arrives as an ARGUMENT (the shell's render-reactive state, not the
     *  ref) so a live mode flip re-derives a previewed auto row. */
    previewTheme: (selection: string, mode: ThemeMode | null) =>
      resolveThemeSelection(selection, mode, themeAuto.ref.current),
    onThemeModeChange,
    diffLayout,
    wrap,
    sidebarWidth,
    persistSidebarWidth,
    sidebarSide,
    expandFocusedPanel,
    expandedPanelWeight,
    diffContext,
    renameThreshold,
    scrollSpeed,
    confirmOnQuit,
    transparentBackground,
    fileTree,
    toggleFileTree,
    commandLog,
    commitGraph,
    explorerIgnored,
    autoFetch,
    autoFetchInterval,
    disableForcePushing,
    updateCheck,
    pullMode,
    branchSort,
    setBranchSort,
    remoteBranchSort,
    setRemoteBranchSort,
    codeNav,
    worktreeDefaultPath,
    services,
    optionsRows,
    keysRows,
    cycle,
    commitTheme,
    applyLoadedConfig,
  };
}
