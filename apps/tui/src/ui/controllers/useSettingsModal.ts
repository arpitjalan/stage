import type { KeyEvent } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { useRef } from "react";
import {
  flushConfigWrites,
  loadConfig,
  saveKeyOverrides,
  type ScreenMode,
} from "../../core/config";
import { clampIndex } from "../../lib/list";
import { compileCustomCommands, type CompiledCommand } from "../customCommands";
import { configFileIsParseable, openConfigInEditor } from "../lib/configEditor";
import {
  bindingsMatchingKey,
  defaultSpecsForBinding,
  isEnterKey,
  isEscapeKey,
  isQuitKey,
  keyEventToNotation,
  matchesBindingId,
  matchKeySpec,
  setKeyOverrides,
  type KeySpec,
} from "../keys";
import { AUTO_THEME_ID } from "../theme";
import type { ActiveModal, ControllerContext } from "./context";
import type { IdentityScope } from "../../core/identity";
import {
  filterKeysRows,
  filterOptionsRows,
  filterThemeIds,
  IDENTITY_SCOPES,
  SETTINGS_TABS,
  type SettingsRowId,
  type SettingsTab,
  type useSettings,
} from "./useSettings";

// Settings modal-local cycle keys, fixed by design (like confirm y/n).
const SETTINGS_PREV: KeySpec[] = [{ char: "h" }, { special: "left" }];
const SETTINGS_NEXT: KeySpec[] = [
  { char: "l" },
  { special: "right" },
  { special: "space" },
  { special: "enter" },
];

export type SettingsModalState = Extract<ActiveModal, { kind: "settings" }>;

/**
 * The settings modal's whole behavior: tab transitions, the keybinding
 * recorder, the config-in-$EDITOR session, mouse handlers, and the modal's
 * keyboard gate (handleKey — the shell's dispatcher calls it for every key
 * while the modal is up). Shared by the keyboard gate and the modal's mouse
 * handlers so the two input paths cannot drift; everything reads/writes
 * through applyModal.
 */
export function useSettingsModal(
  ctx: ControllerContext,
  settings: ReturnType<typeof useSettings>,
  deps: {
    /** The shell's lockstep modal writer (ref + state) — transitions must
     *  keep the modal seq, so this is applyModal, never openModal. */
    applyModal: (updater: (current: ActiveModal | null) => ActiveModal | null) => void;
    /** Live modal read (the ref) for the mouse handlers, which fire from
     *  render-stable callbacks and must see what the previous write set. */
    activeModal: () => ActiveModal | null;
    /** Live key-override map (the shell's state+ref lockstep). */
    overrides: () => Record<string, string>;
    applyOverridesState: (next: Record<string, string>) => void;
    /** KEY_BINDINGS is module state outside React — this is the render-world
     *  recompute signal for memoized hint derivations. */
    bumpHints: () => void;
    /** The terminal's live light/dark mode (ref read, render-independent). */
    themeMode: () => "light" | "dark" | null;
    /** A config reload that hides the command-log strip must drop its focus. */
    onCommandLogHidden: () => void;
    /** Screen mode is App state, not a persisted setting, so applyLoadedConfig
     *  cannot reach it — without this the reload's "config.json applied" would
     *  be false for the one key it skipped. */
    onScreenMode: (mode: ScreenMode) => void;
    setCustomCommands: (commands: CompiledCommand[]) => void;
    /** Open the identity editor for one scope (reads current values first, then
     *  opens — owned by the shell's identity controller). About-tab enter/click. */
    openIdentityForm: (scope: IdentityScope) => void;
  },
) {
  const renderer = useRenderer();
  const editingConfigRef = useRef(false);

  const settingsTabState = (current: SettingsModalState, tab: SettingsTab): SettingsModalState => ({
    ...current,
    tab,
    filter: "",
    filterEditing: false,
    recording: false,
    // Entering the theme tab puts the cursor on the committed selection.
    selectedIndex:
      tab === "theme"
        ? Math.max(0, filterThemeIds("").indexOf(settings.themeSelection.ref.current))
        : 0,
  });
  /** The binding under the keys-tab cursor, respecting the active filter. */
  const selectedKeysRowId = (modal: SettingsModalState): string | null => {
    const rows = filterKeysRows(settings.keysRows, modal.filter);
    return rows[clampIndex(modal.selectedIndex, rows.length)]?.id ?? null;
  };
  /** The setting at an options-tab position within the FILTERED list — what
   *  every cycle site must hand `settings.cycle`. */
  const optionsRowIdAt = (modal: SettingsModalState, index: number): SettingsRowId | null => {
    const rows = filterOptionsRows(settings.optionsRows, modal.filter);
    return rows[clampIndex(index, rows.length)]?.id ?? null;
  };
  const selectTab = (tab: SettingsTab) =>
    deps.applyModal((current) =>
      current?.kind === "settings" ? settingsTabState(current, tab) : current,
    );
  const rowCount = (modal: SettingsModalState) =>
    modal.tab === "theme"
      ? filterThemeIds(modal.filter).length
      : modal.tab === "options"
        ? filterOptionsRows(settings.optionsRows, modal.filter).length
        : // The about tab's only navigable rows are the two identity rows —
          // j/k/wheel move the cursor between THEM (the fact rows are inert).
          modal.tab === "about"
          ? IDENTITY_SCOPES.length
          : filterKeysRows(settings.keysRows, modal.filter).length;
  /** L/D on a theme-tab row: set it as the auto light/dark target. Always
   *  writes (targets are configurable BEFORE switching to auto); the notice
   *  carries the scope when nothing visibly changes. */
  const setAutoTarget = (mode: "light" | "dark", id: string) => {
    if (id === AUTO_THEME_ID) {
      ctx.showNotice("✗ pick a concrete theme as the auto target");
      return;
    }
    settings.setAutoTarget(mode, id);
    // The bare notice implies "applied now" — only true when the committed
    // selection is auto AND the target matches the terminal's current mode
    // (an unanswered query resolves as dark). Every other case says when the
    // target will matter.
    const effectiveMode = deps.themeMode() === "light" ? "light" : "dark";
    const suffix =
      settings.themeSelection.ref.current !== AUTO_THEME_ID
        ? " (used when theme is auto)"
        : mode !== effectiveMode
          ? ` (used when the terminal is ${mode})`
          : "";
    ctx.showNotice(`theme${mode === "light" ? "Light" : "Dark"} = ${id}${suffix}`);
  };

  /** Click: first click selects (previewing on the theme tab), a click on the
   *  already-selected row activates it (commit theme / cycle option). */
  const rowClick = (index: number) => {
    const modal = deps.activeModal();
    if (modal?.kind !== "settings") {
      return;
    }
    // Recording owns the input: a click must not retarget the capture row.
    if (modal.recording) {
      return;
    }
    if (index !== modal.selectedIndex) {
      deps.applyModal((current) =>
        current?.kind === "settings" ? { ...current, selectedIndex: index } : current,
      );
      return;
    }
    if (modal.tab === "theme") {
      const ids = filterThemeIds(modal.filter);
      const id = ids[clampIndex(index, ids.length)];
      if (id) {
        settings.commitTheme(id);
      }
    } else if (modal.tab === "options") {
      settings.cycle(optionsRowIdAt(modal, index), 1);
    } else if (modal.tab === "about") {
      // Clicking the already-selected identity row opens its editor (enter's twin).
      const scope = IDENTITY_SCOPES[clampIndex(index, IDENTITY_SCOPES.length)];
      if (scope) {
        deps.openIdentityForm(scope);
      }
    } else {
      // Activating a keys row records its next keypress (enter does the same).
      deps.applyModal((current) =>
        current?.kind === "settings" ? { ...current, recording: true } : current,
      );
    }
  };

  /** Wheel: move the cursor (the theme tab previews as it goes). */
  const scroll = (delta: 1 | -1) => {
    const modal = deps.activeModal();
    if (modal?.kind !== "settings") {
      return;
    }
    if (modal.recording) {
      return;
    }
    const count = rowCount(modal);
    if (count === 0) {
      return;
    }
    deps.applyModal((current) =>
      current?.kind === "settings"
        ? { ...current, selectedIndex: clampIndex(current.selectedIndex + delta, count) }
        : current,
    );
  };

  // ── keybinding recorder (keys tab) ──────────────────────────────────────────
  /** One table+file+hints change; setKeyOverrides is all-or-nothing, so a
   *  refused map (unreachable via the serializer) leaves everything intact. */
  const applyBindingChange = (
    nextMap: Record<string, string>,
    persist: Record<string, string | null>,
    notice: string,
  ) => {
    const previous = deps.overrides();
    const errors = setKeyOverrides(nextMap);
    if (errors.length > 0) {
      ctx.showNotice(`✗ ${errors[0]}`);
      return false;
    }
    deps.applyOverridesState(nextMap);
    void saveKeyOverrides(persist).catch(() => {
      // Disk refused (read-only config dir, disk full): REVERT the live
      // table so this session never diverges from what the next launch
      // will read — a binding that silently evaporates on restart is worse
      // than one that never applied.
      setKeyOverrides(previous);
      deps.applyOverridesState(previous);
      deps.bumpHints();
      ctx.showNotice("✗ could not write config.json — binding reverted");
    });
    deps.bumpHints();
    ctx.showNotice(notice);
    return true;
  };

  /** Returns false to KEEP recording (the event has no notation spelling). */
  const recordBindingKey = (id: string, key: KeyEvent) => {
    const notation = keyEventToNotation(key);
    if (!notation) {
      ctx.showNotice("✗ that key cannot be recorded — press another, esc cancels");
      return false;
    }
    // Recording a key the DEFAULT already covers restores the default (an
    // override would read "custom" and silently drop the other aliases).
    if (defaultSpecsForBinding(id).some((spec) => matchKeySpec(spec, key))) {
      if (id in deps.overrides()) {
        const rest = { ...deps.overrides() };
        delete rest[id];
        return applyBindingChange(rest, { [id]: null }, `${id} = ${notation} (default restored)`);
      }
      ctx.showNotice(`${id} already uses ${notation} by default`);
      return true;
    }
    const conflicts = bindingsMatchingKey(key, id);
    const suffix = conflicts.length > 0 ? ` — also bound: ${conflicts.join(", ")}` : "";
    return applyBindingChange(
      { ...deps.overrides(), [id]: notation },
      { [id]: notation },
      `${id} = ${notation}${suffix}`,
    );
  };

  const disableBinding = (id: string) => {
    // The one in-app lockout: `,` is the settings modal's only opener and
    // the `e` config escape hatch lives INSIDE the modal — disabling this
    // binding would strand the user with hand-editing as the only way back.
    // (config.json can still disable it; that is a deliberate outside edit.)
    if (id === "global.settings") {
      ctx.showNotice("✗ global.settings cannot be disabled from here — remap it instead");
      return;
    }
    applyBindingChange(
      { ...deps.overrides(), [id]: "<disabled>" },
      { [id]: "<disabled>" },
      `${id} disabled`,
    );
  };

  const resetBinding = (id: string) => {
    if (!(id in deps.overrides())) {
      ctx.showNotice(`${id} already uses its default`);
      return;
    }
    const rest = { ...deps.overrides() };
    delete rest[id];
    applyBindingChange(rest, { [id]: null }, `${id} reset to default`);
  };

  /**
   * The lazygit open-config trick, reachable from every settings tab: suspend
   * the TUI, run $EDITOR on config.json (blocking), resume, then RELOAD at
   * this controlled moment — no fs watcher, no echo loop. Key overrides
   * re-validate all-or-nothing (invalid = notice + keep the old table, never
   * exit mid-session the way startup does); every other pref resets to the
   * file's value or its default.
   */
  const editConfigInEditor = async () => {
    // One session at a time: spawnSync blocks re-entry while the editor is
    // up, but the reload tail after resume is async — a queued second `e`
    // (or a double click) must not reopen the editor mid-reload.
    if (editingConfigRef.current) {
      return;
    }
    editingConfigRef.current = true;
    try {
      await runConfigEditSession();
    } catch (error) {
      // Anything the session throws must become a notice, never the
      // unhandledRejection path (which tears the whole app down).
      ctx.reportError(error);
    } finally {
      editingConfigRef.current = false;
    }
  };

  const runConfigEditSession = async () => {
    // A recorder write may still be queued; it must land before the editor
    // reads the file (and before the reload re-reads it).
    await flushConfigWrites().catch(() => {});
    // suspend/resume can throw on exotic terminals; the editor result decides
    // the reload, but a resume failure must never leave the app wedged.
    try {
      renderer.suspend();
    } catch {
      // Not suspendable (tests, pipes): the editor still gets the terminal.
    }
    let result: Awaited<ReturnType<typeof openConfigInEditor>>;
    try {
      result = await openConfigInEditor(ctx.repo.root);
    } finally {
      try {
        renderer.resume();
      } catch {
        // Nothing to resume when suspend was a no-op.
      }
    }
    if (!result.ok) {
      ctx.showNotice(`✗ ${result.error} — config unchanged`);
      return;
    }
    if (!(await configFileIsParseable())) {
      // Reloading would silently reset every pref to its default.
      ctx.showNotice("✗ config.json is not valid JSON — config unchanged");
      return;
    }
    const config = await loadConfig();
    const keyErrors = setKeyOverrides(config.keys ?? {});
    if (keyErrors.length > 0) {
      ctx.showNotice(`✗ invalid "keybinding" in config.json — kept previous keybindings`);
    } else {
      // setKeyOverrides accepted, so every value is a valid notation string.
      deps.applyOverridesState((config.keys ?? {}) as Record<string, string>);
      ctx.showNotice("config.json applied");
    }
    settings.applyLoadedConfig(config);
    deps.onScreenMode(config.screenMode ?? "normal");
    // A reload that hides the strip must also drop its focus, or the isolated
    // key mode survives on an invisible strip (same guard as the @ menu's hide).
    if (!(config.commandLog ?? false)) {
      deps.onCommandLogHidden();
    }
    const compiled = compileCustomCommands(config.customCommands);
    deps.setCustomCommands(compiled.commands);
    // A key-override error (shown above) is more important; don't clobber it.
    if (compiled.errors.length > 0 && keyErrors.length === 0) {
      ctx.showNotice(`✗ ${compiled.errors[0]}`);
    }
    deps.bumpHints();
    // Re-enter the current tab so the theme cursor lands on the (possibly
    // new) committed theme — otherwise the derived preview keeps painting
    // whatever the cursor sat on before the edit.
    deps.applyModal((current) =>
      current?.kind === "settings" ? settingsTabState(current, current.tab) : current,
    );
  };

  /** The modal's keyboard gate: every keypress while the settings modal is
   *  up routes here (the shell's dispatcher owns the switch on modal kind). */
  const handleKey = (modal: SettingsModalState, key: KeyEvent) => {
    // The theme preview is derived from this state at render time, so
    // every update here moves it for free.
    const update = (patch: (current: SettingsModalState) => Partial<SettingsModalState>) =>
      deps.applyModal((current) =>
        current?.kind === "settings" ? { ...current, ...patch(current) } : current,
      );
    // Where the cursor lands when the filtered list changes: stick to
    // the row it sat on if it survived the narrowing, else the top.
    const refilter = (current: SettingsModalState, filter: string) => {
      if (current.tab === "keys" || current.tab === "options") {
        const rowsFor = (query: string) =>
          current.tab === "keys"
            ? filterKeysRows(settings.keysRows, query)
            : filterOptionsRows(settings.optionsRows, query);
        const before = rowsFor(current.filter);
        const selected = before[clampIndex(current.selectedIndex, before.length)]?.id;
        const after = rowsFor(filter);
        return {
          filter,
          selectedIndex: Math.max(
            0,
            after.findIndex((row) => row.id === selected),
          ),
        };
      }
      const before = filterThemeIds(current.filter);
      const previewed = before[clampIndex(current.selectedIndex, before.length)];
      const after = filterThemeIds(filter);
      return {
        filter,
        selectedIndex: Math.max(0, previewed ? after.indexOf(previewed) : 0),
      };
    };

    // RECORDING owns the keyboard outright: the next keypress becomes
    // the selected binding's key. Only esc / ctrl+c escape (and are
    // therefore not recordable themselves — lazygit has the same rule).
    if (modal.tab === "keys" && modal.recording) {
      if (isEscapeKey(key) || (key.ctrl && isQuitKey(key))) {
        update(() => ({ recording: false }));
        return;
      }
      const id = selectedKeysRowId(modal);
      if (!id || recordBindingKey(id, key)) {
        update(() => ({ recording: false }));
      }
      return;
    }

    // Filter editing (every tab but about, whose two rows need no search):
    // printable keys belong to the query — same isolation rule as the panel
    // `/` filter. On options this is what keeps `l`/`e`/digits out of the
    // cycle, section and edit-config handlers below.
    if (modal.tab !== "about" && modal.filterEditing) {
      if (isEnterKey(key)) {
        update(() => ({ filterEditing: false }));
      } else if (isEscapeKey(key)) {
        update((current) => ({ ...refilter(current, ""), filterEditing: false }));
      } else if (isQuitKey(key) && key.ctrl) {
        // ctrl+c must stay an escape hatch even while typing (plain q
        // is filter text); like everywhere else it force-closes.
        ctx.closeModal();
      } else if (key.name === "backspace") {
        // Backspace past an empty query dismisses the filter, exactly
        // like the panel filter bars.
        update((current) =>
          current.filter === ""
            ? { filterEditing: false }
            : refilter(current, current.filter.slice(0, -1)),
        );
      } else if (
        key.sequence &&
        key.sequence.length === 1 &&
        key.sequence >= " " &&
        !key.ctrl &&
        !key.meta &&
        !key.option
      ) {
        update((current) => refilter(current, current.filter + key.sequence));
      }
      return;
    }

    // Section switching: tab / shift+tab, plus lazygit's [ and ].
    const tabDelta =
      key.name === "tab"
        ? key.shift
          ? -1
          : 1
        : key.sequence === "]"
          ? 1
          : key.sequence === "["
            ? -1
            : 0;
    if (tabDelta !== 0) {
      const index = SETTINGS_TABS.indexOf(modal.tab);
      selectTab(SETTINGS_TABS[(index + tabDelta + SETTINGS_TABS.length) % SETTINGS_TABS.length]!);
      return;
    }

    // Section by number — the shortcut the nav pane prints beside each row.
    // Safe as a fixed modal-local matcher for the same reason `e` below is:
    // the settings chain is ISOLATED, so a digit here can never reach the
    // panel jumps, and filter editing has already returned above with the
    // digit treated as text.
    if (!key.ctrl && !key.meta && !key.option && /^[1-9]$/.test(key.sequence ?? "")) {
      const section = SETTINGS_TABS[Number(key.sequence) - 1];
      if (section) {
        selectTab(section);
        return;
      }
    }

    // Config-in-$EDITOR from ANY tab (a fixed modal-local key, like the
    // cycle keys; inside filter editing `e` stays text — handled above).
    if (matchKeySpec({ char: "e" }, key)) {
      void editConfigInEditor();
      return;
    }

    if (modal.tab === "theme") {
      const moveTo = (target: (index: number, last: number) => number) =>
        update((current) => {
          const ids = filterThemeIds(current.filter);
          return {
            selectedIndex: clampIndex(target(current.selectedIndex, ids.length - 1), ids.length),
          };
        });
      if (matchesBindingId("list.down", key)) {
        moveTo((index) => index + 1);
      } else if (matchesBindingId("list.up", key)) {
        moveTo((index) => index - 1);
      } else if (matchesBindingId("list.first", key)) {
        moveTo(() => 0);
      } else if (matchesBindingId("list.last", key)) {
        moveTo((_index, last) => last);
      } else if (isEnterKey(key) || matchKeySpec({ special: "space" }, key)) {
        const ids = filterThemeIds(modal.filter);
        const id = ids[clampIndex(modal.selectedIndex, ids.length)];
        if (id) {
          settings.commitTheme(id);
        }
      } else if (
        // Lowercase char + shift, like every sh() binding: matchKeySpec's
        // shifted-letter branch (uppercase sequence OR name+shift) only
        // fires for lowercase specs — an uppercase char silently loses
        // the kitty-protocol name+shift reporting mode.
        matchKeySpec({ char: "l", shift: true }, key) ||
        matchKeySpec({ char: "d", shift: true }, key)
      ) {
        const ids = filterThemeIds(modal.filter);
        const id = ids[clampIndex(modal.selectedIndex, ids.length)];
        if (id) {
          setAutoTarget(matchKeySpec({ char: "l", shift: true }, key) ? "light" : "dark", id);
        }
      } else if (key.sequence === "/") {
        update(() => ({ filterEditing: true }));
      } else if (isEscapeKey(key) && modal.filter !== "") {
        // First esc clears a kept filter; the next one closes.
        update((current) => refilter(current, ""));
      } else if (
        isEscapeKey(key) ||
        isQuitKey(key) ||
        matchesBindingId("global.settings", key) ||
        matchesBindingId("global.quit", key)
      ) {
        ctx.closeModal(); // an uncommitted preview dies with the modal
      }
      return;
    }

    const count = rowCount(modal);
    const moveRow = (delta: number) =>
      update((current) => ({
        selectedIndex: clampIndex(current.selectedIndex + delta, count),
      }));
    if (matchesBindingId("list.down", key)) {
      moveRow(1);
    } else if (matchesBindingId("list.up", key)) {
      moveRow(-1);
    } else if (matchesBindingId("list.first", key)) {
      update(() => ({ selectedIndex: 0 }));
    } else if (matchesBindingId("list.last", key)) {
      update(() => ({ selectedIndex: Math.max(0, count - 1) }));
    } else if (modal.tab === "options" && SETTINGS_PREV.some((spec) => matchKeySpec(spec, key))) {
      settings.cycle(optionsRowIdAt(modal, modal.selectedIndex), -1);
    } else if (modal.tab === "options" && SETTINGS_NEXT.some((spec) => matchKeySpec(spec, key))) {
      settings.cycle(optionsRowIdAt(modal, modal.selectedIndex), 1);
    } else if (modal.tab === "keys" && isEnterKey(key)) {
      // No-op on an empty filtered list: recording would be invisible
      // (the capture indicator lives on the selected row).
      if (rowCount(modal) > 0) {
        update(() => ({ recording: true }));
      }
    } else if (modal.tab === "keys" && matchKeySpec({ char: "d" }, key)) {
      const id = selectedKeysRowId(modal);
      if (id) {
        disableBinding(id);
      }
    } else if (modal.tab === "keys" && matchKeySpec({ char: "u" }, key)) {
      const id = selectedKeysRowId(modal);
      if (id) {
        resetBinding(id);
      }
    } else if (modal.tab === "about" && isEnterKey(key)) {
      // Enter on the cursored identity row opens its editor (the whole feature).
      const scope = IDENTITY_SCOPES[clampIndex(modal.selectedIndex, IDENTITY_SCOPES.length)];
      if (scope) {
        deps.openIdentityForm(scope);
      }
    } else if (modal.tab !== "about" && key.sequence === "/") {
      update(() => ({ filterEditing: true }));
    } else if (modal.tab !== "about" && isEscapeKey(key) && modal.filter !== "") {
      // First esc clears a kept filter; the next one closes.
      update((current) => refilter(current, ""));
    } else if (
      isEscapeKey(key) ||
      isQuitKey(key) ||
      matchesBindingId("global.settings", key) ||
      matchesBindingId("global.quit", key)
    ) {
      ctx.closeModal();
    }
  };

  return { selectTab, rowClick, scroll, editConfigInEditor, handleKey };
}
