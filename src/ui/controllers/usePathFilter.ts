import { useRef, useState } from "react";
import type { LogPathFilter } from "../../core/commits";
import type { BindingHandlers, ControllerContext } from "./context";

/** Ceiling on typeahead suggestions fed to the path prompt — keeps the JS-side
 *  per-keystroke ranking bounded on very large repos (off-list paths still work,
 *  submitted as a typed literal). */
const SUGGESTION_CAP = 10000;

export interface PathFilterState {
  pathspec: string;
  /** True only when pathspec exactly names a tracked file (rename following). */
  follow: boolean;
}

/**
 * Path-filter mode (lazygit's <c-s> "filter by path"): scopes the commits panel
 * to `git log … -- <pathspec>`, distinct from and composable with the `/`
 * client-side list filter. Deliberately NOT an isolated keyboard context (like
 * diffing mode): the mark holds while the user moves through panels, so
 * contextChain is untouched and esc exits through the shell's layer-peel.
 *
 * The state doubles as the LogPathFilter the batch refresh feeds loadCommits —
 * enter/exit bump the refresh so the panel re-queries. Repo-relative, so it
 * dies with the App remount on a repo switch (Session's key={repo.root}).
 */
export function usePathFilter(
  ctx: ControllerContext,
  deps: {
    /** The tracked-file corpus (membership decides --follow and seeds suggestions). */
    repoPaths: () => string[];
  },
) {
  const [pathFilter, setPathFilter] = useState<PathFilterState | null>(null);
  // Ref mirror: the batch-refresh effect and the typeahead's onSubmit closure
  // both read the live value after arbitrary renders.
  const filterRef = useRef<PathFilterState | null>(null);
  const set = (next: PathFilterState | null) => {
    filterRef.current = next;
    setPathFilter(next);
  };

  const active = () => filterRef.current !== null;

  /** The value the batch refresh hands loadCommits (undefined when inactive). */
  const asLogFilter = (): LogPathFilter | undefined => filterRef.current ?? undefined;

  const enter = (pathspec: string) => {
    const trimmed = pathspec.trim();
    // A leading dash would reach git as a flag, not a pathspec.
    if (trimmed === "" || trimmed.startsWith("-")) {
      ctx.showNotice("✗ not a pathspec");
      return;
    }
    const follow = deps.repoPaths().includes(trimmed);
    set({ pathspec: trimmed, follow });
    ctx.showNotice(`log filtered to ${trimmed} — esc to clear`);
    ctx.bumpRefresh();
  };

  const exit = () => {
    if (filterRef.current === null) {
      return false;
    }
    set(null);
    ctx.showNotice("log filter cleared");
    ctx.bumpRefresh();
    return true;
  };

  const openPrompt = () => {
    // Files first, then each file's parent directories (deduped) with a
    // trailing `/` — one flat corpus the typeahead fuzzy-ranks itself.
    const files = deps.repoPaths();
    const dirs = new Set<string>();
    for (const path of files) {
      let slash = path.indexOf("/");
      while (slash !== -1) {
        dirs.add(`${path.slice(0, slash)}/`);
        slash = path.indexOf("/", slash + 1);
      }
    }
    // The typeahead ranks the corpus in JS, O(N) per keystroke; a huge monorepo
    // (100k+ tracked files) would make each key laggy. Bound the suggestion set
    // — an off-list path is still filterable, the modal submits the typed
    // literal when nothing matches (git resolves the pathspec directly).
    const suggestions = [...files, ...dirs].slice(0, SUGGESTION_CAP);
    ctx.openModal({
      kind: "typeahead",
      title: "Filter log by path",
      placeholder: "path, dir/, or glob",
      suggestions,
      onSubmit: (value) => {
        ctx.closeModal();
        enter(value);
      },
    });
  };

  const handlers: BindingHandlers = {
    "commits.filterPath": openPrompt,
  };

  return { pathFilter, active, asLogFilter, enter, exit, handlers };
}
