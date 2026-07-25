import { useRef, useState } from "react";
import type { MenuItem } from "../components/Modals";
import type { DiffTerminal } from "./mainContent";
import type { BindingHandlers, ControllerContext } from "./context";

export interface DiffingState {
  /** The MARKED side; every diffable selection becomes the other side. */
  ref: string;
  /** Short display form ("origin/main" for a refs/remotes/… ref). */
  label: string;
  /** lazygit's swap: the view swaps the endpoints (and says so — the shown
   *  from/to follow the REAL arg order, see buildDiffingContent). Survives
   *  re-marking a new base, lazygit's behavior. */
  reverse: boolean;
}

/**
 * Diffing mode (lazygit's W / <c-e>): the menu marks a ref, the main pane
 * then renders `git diff <ref> <selected>` for every diffable selection
 * (the rendering itself lives in buildMainContent's diffing gate — this
 * controller owns only the state and the menu verbs). Deliberately NOT an
 * isolated keyboard mode: the whole point is moving through panels while
 * the mark holds, so contextChain is untouched and esc exits through the
 * shell's layer-peel.
 */
export function useDiffingMode(
  ctx: ControllerContext,
  deps: {
    /** The focused panel's diffable selection, primary terminal first. */
    terminals: () => DiffTerminal[];
  },
) {
  const [diffing, setDiffing] = useState<DiffingState | null>(null);
  // Ref mirror: the menu's onPick closures run after arbitrary renders.
  const diffingRef = useRef<DiffingState | null>(null);
  const set = (next: DiffingState | null) => {
    diffingRef.current = next;
    setDiffing(next);
  };

  const enter = (ref: string, label = ref) => {
    set({ ref, label, reverse: diffingRef.current?.reverse ?? false });
    ctx.showNotice(`diffing ${label} — select any ref to compare against it`);
  };

  const exit = () => {
    if (diffingRef.current === null) {
      return false;
    }
    set(null);
    ctx.showNotice("exited diffing mode");
    return true;
  };

  const promptForRef = () => {
    ctx.openModal({
      kind: "input",
      title: "Diff against ref",
      placeholder: "branch, tag, or sha",
      initial: diffingRef.current?.ref ?? "",
      onSubmit: (value) => {
        const ref = value.trim();
        // A leading dash would reach git as a flag, not a rev.
        if (ref === "" || ref.startsWith("-")) {
          ctx.showNotice("✗ not a ref");
          return;
        }
        ctx.closeModal();
        enter(ref);
      },
    });
  };

  const openMenu = () => {
    const terminals = deps.terminals();
    const active = diffingRef.current;
    const items: MenuItem[] = [
      ...terminals.map((terminal) => ({
        label: `diff ${terminal.label}`,
        // Always "mark": picking REPLACES the base (lazygit's re-mark), it
        // does not diff against the current one.
        description: "mark as the diff base",
      })),
      { label: "enter ref to diff…", description: "type any rev" },
      ...(active
        ? [
            {
              label: "swap direction",
              description: active.reverse ? "restore marked-ref-first order" : "swap the endpoints",
            },
            { label: "exit diffing mode", description: `unmark ${active.label}` },
          ]
        : []),
    ];
    ctx.openModal({
      kind: "menu",
      title: active ? `Diffing ${active.label}` : "Diffing",
      items,
      selectedIndex: 0,
      onPick: (index) => {
        ctx.closeModal();
        const picked = terminals[index];
        if (picked) {
          enter(picked.ref, picked.label);
          return;
        }
        const rest = index - terminals.length;
        if (rest === 0) {
          promptForRef();
          return;
        }
        const current = diffingRef.current;
        if (rest === 1 && current) {
          set({ ...current, reverse: !current.reverse });
          ctx.showNotice(current.reverse ? "diff direction restored" : "diff direction reversed");
          return;
        }
        exit();
      },
    });
  };

  const handlers: BindingHandlers = {
    "diff.menu": openMenu,
  };

  return { diffing, exit, handlers };
}
