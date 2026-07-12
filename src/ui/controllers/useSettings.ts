import { useCallback, useRef, useState } from "react";
import {
  DIFF_CONTEXT_MAX,
  DIFF_LAYOUTS,
  SCROLL_SPEED_MAX,
  SIDEBAR_WIDTHS,
  saveConfig,
  type DiffLayoutMode,
} from "../../core/config";
import { availableThemeIds, resolveChunkTheme, type ChunkTheme } from "../theme";

export type SettingsRowId =
  | "theme"
  | "diffLayout"
  | "wrap"
  | "sidebarWidth"
  | "diffContext"
  | "scrollSpeed"
  | "confirmOnQuit"
  | "transparentBackground"
  | "keybinds";

export interface SettingsRow {
  id: SettingsRowId;
  label: string;
  value: string;
  /** false = informational row (no ‹ › affordance). */
  cyclable: boolean;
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
  theme: ChunkTheme;
  diffLayout: DiffLayoutMode;
  wrap: boolean;
  sidebarWidth: number;
  diffContext: number;
  scrollSpeed: number;
  confirmOnQuit: boolean;
  transparentBackground: boolean;
}

/**
 * Owns every live-cyclable preference: the state+ref pairs, the settings-modal
 * row list, and the cycle dispatch (which applies live and persists via
 * saveConfig). Adding a setting means touching THIS file plus config.ts — the
 * row list and the cycle switch sit side by side so they cannot drift.
 */
export function useSettings(
  initial: InitialSettings,
  keyOverrideCount: number,
  onSaveError: (error: unknown) => void,
) {
  const theme = useSettingState(initial.theme);
  const diffLayout = useSettingState(initial.diffLayout);
  const wrap = useSettingState(initial.wrap);
  const sidebarWidth = useSettingState(initial.sidebarWidth);
  const diffContext = useSettingState(initial.diffContext);
  const scrollSpeed = useSettingState(initial.scrollSpeed);
  const confirmOnQuit = useSettingState(initial.confirmOnQuit);
  const transparentBackground = useSettingState(initial.transparentBackground);

  // The single source for the settings rows this render: the modal renders
  // it, the keyboard gate derives its row count from it, and cycle() switches
  // on row id — adding a row cannot silently miss a site.
  const rows: SettingsRow[] = [
    { id: "theme", label: "Theme", value: theme.value.id, cyclable: true },
    { id: "diffLayout", label: "Diff layout", value: diffLayout.value, cyclable: true },
    { id: "wrap", label: "Wrap lines", value: wrap.value ? "on" : "off", cyclable: true },
    {
      id: "sidebarWidth",
      label: "Sidebar width",
      value: `${Math.round(sidebarWidth.value * 100)}%`,
      cyclable: true,
    },
    {
      id: "diffContext",
      label: "Diff context",
      value: `${diffContext.value} line${diffContext.value === 1 ? "" : "s"}`,
      cyclable: true,
    },
    {
      id: "scrollSpeed",
      label: "Scroll speed",
      value: `${scrollSpeed.value} row${scrollSpeed.value === 1 ? "" : "s"}`,
      cyclable: true,
    },
    {
      id: "confirmOnQuit",
      label: "Confirm quit",
      value: confirmOnQuit.value ? "on" : "off",
      cyclable: true,
    },
    {
      id: "transparentBackground",
      label: "Transparency",
      value: transparentBackground.value ? "on" : "off",
      cyclable: true,
    },
    {
      id: "keybinds",
      label: "Keybinds",
      value:
        keyOverrideCount === 0
          ? "defaults (edit in config.json)"
          : `${keyOverrideCount} override${keyOverrideCount === 1 ? "" : "s"} (config.json)`,
      cyclable: false,
    },
  ];

  const cycle = (rowIndex: number, direction: 1 | -1) => {
    const row = rows[rowIndex];
    if (!row?.cyclable) {
      return;
    }
    if (row.id === "theme") {
      const ids = availableThemeIds();
      const index = Math.max(0, ids.indexOf(theme.ref.current.id));
      const nextId = ids[(index + direction + ids.length) % ids.length]!;
      theme.set(resolveChunkTheme(nextId));
      // The renderer re-highlights reactively from its theme prop, so a
      // theme switch needs no manual re-highlight anywhere.
      void saveConfig({ theme: nextId }).catch(onSaveError);
    } else if (row.id === "diffLayout") {
      const index = DIFF_LAYOUTS.indexOf(diffLayout.ref.current);
      const next = DIFF_LAYOUTS[(index + direction + DIFF_LAYOUTS.length) % DIFF_LAYOUTS.length]!;
      diffLayout.set(next);
      void saveConfig({ diffLayout: next }).catch(onSaveError);
    } else if (row.id === "wrap") {
      const next = !wrap.ref.current;
      wrap.set(next);
      void saveConfig({ wrap: next }).catch(onSaveError);
    } else if (row.id === "sidebarWidth") {
      // A hand-edited off-preset value (e.g. 0.33) enters the cycle at the
      // nearest preset rather than snapping to the list's start.
      const index = SIDEBAR_WIDTHS.reduce(
        (best, width, i) =>
          Math.abs(width - sidebarWidth.ref.current) <
          Math.abs(SIDEBAR_WIDTHS[best]! - sidebarWidth.ref.current)
            ? i
            : best,
        0,
      );
      const next =
        SIDEBAR_WIDTHS[(index + direction + SIDEBAR_WIDTHS.length) % SIDEBAR_WIDTHS.length]!;
      sidebarWidth.set(next);
      void saveConfig({ sidebarWidth: next }).catch(onSaveError);
    } else if (row.id === "diffContext") {
      const steps = DIFF_CONTEXT_MAX + 1; // 0..MAX inclusive, wrapping
      const next = (diffContext.ref.current + direction + steps) % steps;
      diffContext.set(next);
      void saveConfig({ diffContext: next }).catch(onSaveError);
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
    }
  };

  return {
    theme,
    diffLayout,
    wrap,
    sidebarWidth,
    diffContext,
    scrollSpeed,
    confirmOnQuit,
    transparentBackground,
    rows,
    cycle,
  };
}
