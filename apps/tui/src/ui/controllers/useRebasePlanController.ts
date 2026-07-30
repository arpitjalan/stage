import { useRef, useState } from "react";
import { commitMessage, executeInteractivePlan } from "../../core/mutations";
import {
  planFromEntries,
  planRebaseRange,
  type PlanCommit,
  type PlanStep,
} from "../../core/rebase";
import { clampIndex } from "../../lib/list";
import type { BindingHandlers, ControllerContext } from "./context";

export type PlanRowAction = "pick" | "reword" | "squash" | "fixup" | "drop" | "edit";

/** A rebase plan is a hand-edited list; beyond this it isn't a real workflow. */
const MAX_PLAN_COMMITS = 1000;

export interface PlanRow {
  sha: string;
  subject: string;
  action: PlanRowAction;
  /** The captured new message, when action is "reword". */
  message?: string;
}

export interface RebasePlanState {
  baseArgs: string[];
  /** Display order: newest first, matching the commits panel. */
  entries: PlanRow[];
  cursor: number;
}

/** git rejects a squash/fixup with no commit before it on the todo; every
 *  commit dropped leaves nothing to rebase. Validate the executable (todo)
 *  order before running so the failure is a clear notice, not a raw git abort. */
function validatePlanShape(steps: readonly PlanStep[]): string | null {
  let hasBase = false;
  for (const step of steps) {
    if ((step.action === "squash" || step.action === "fixup") && !hasBase) {
      return `cannot ${step.action} the oldest commit — nothing before it to meld into`;
    }
    if (step.action !== "drop") {
      hasBase = true;
    }
  }
  if (!steps.some((step) => step.action !== "drop")) {
    return "every commit is dropped — nothing to rebase";
  }
  return null;
}

/**
 * The rebase-plan editor: build a plan in memory (reorder, retag, capture
 * reword messages) and execute it as ONE interactive rebase. Nothing touches
 * the repo until execute — cancel discards with zero side effects. Rendering
 * happens in RebasePlanPane from this state; the shell routes `plan.*` here.
 */
export function useRebasePlanController(
  ctx: ControllerContext,
  deps: { onEnter: () => void; onExit: () => void },
) {
  const [plan, setPlan] = useState<RebasePlanState | null>(null);
  // Ref-lockstep (the settings/resolve idiom): batched keystrokes must branch
  // on what the previous handler set, not this render's snapshot.
  const planRef = useRef<RebasePlanState | null>(null);
  const applyPlan = (
    update: RebasePlanState | null | ((current: RebasePlanState | null) => RebasePlanState | null),
  ) => {
    const next = typeof update === "function" ? update(planRef.current) : update;
    planRef.current = next;
    setPlan(next);
  };
  const busyRef = useRef(false);
  // Guards the reword message fetch: a second `r` during the (async) first
  // fetch must not double-open the modal or double-shell-out.
  const openingRewordRef = useRef(false);

  const exitPlan = () => {
    applyPlan(null);
    deps.onExit();
  };

  /** `edit` pre-tags the selected commit (lazygit's `e` on a commit: the rebase
   *  is meant to STOP there). The plan still has to be executed, so the editor
   *  doubles as the preview lazygit does without. */
  const enterPlan = async (fromSha: string, options?: { edit?: boolean }) => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    try {
      const range = await planRebaseRange(ctx.repo.root, fromSha);
      if ("error" in range) {
        ctx.showNotice(range.error);
        return;
      }
      if (range.commits.length < 2) {
        ctx.showNotice("need at least two commits to rebase — select an older one");
        return;
      }
      // A plan is a hand-edited list; thousands of rows is never a real
      // workflow and would strain the renderer. Refuse rather than window.
      if (range.commits.length > MAX_PLAN_COMMITS) {
        ctx.showNotice(
          `range too large (${range.commits.length} commits) — select a closer commit`,
        );
        return;
      }
      const entries = range.commits.map((commit) => ({
        ...commit,
        action: options?.edit && commit.sha === fromSha ? ("edit" as const) : ("pick" as const),
      }));
      applyPlan({
        baseArgs: range.baseArgs,
        entries,
        // Land the cursor on the tagged row, not row 0 — by sha, since the
        // plan's order is the renderer's business, not this function's.
        cursor: options?.edit
          ? Math.max(
              0,
              entries.findIndex((e) => e.sha === fromSha),
            )
          : 0,
      });
      deps.onEnter();
    } catch (error) {
      ctx.reportError(error);
    } finally {
      busyRef.current = false;
    }
  };

  /**
   * Open the editor on a range the CALLER already resolved (the rebase menu's
   * interactive item hands over planBranchRebase's result). Unlike enterPlan,
   * a branch rebase of a single commit is legitimate, so the floor is >= 1 (not
   * 2); the MAX_PLAN_COMMITS cap is kept. baseArgs carries `--onto` untouched.
   */
  const enterPlanWithRange = (range: { baseArgs: string[]; commits: PlanCommit[] }) => {
    if (busyRef.current) {
      return;
    }
    if (range.commits.length === 0) {
      ctx.showNotice("nothing to rebase");
      return;
    }
    if (range.commits.length > MAX_PLAN_COMMITS) {
      ctx.showNotice(`range too large (${range.commits.length} commits) — select a closer commit`);
      return;
    }
    applyPlan({
      baseArgs: range.baseArgs,
      entries: range.commits.map((commit) => ({ ...commit, action: "pick" as const })),
      cursor: 0,
    });
    deps.onEnter();
  };

  /** Replace the entry at `index`, returning a new state. */
  const withEntry = (
    state: RebasePlanState,
    index: number,
    update: (entry: PlanRow) => PlanRow,
  ): RebasePlanState => ({
    ...state,
    entries: state.entries.map((entry, i) => (i === index ? update(entry) : entry)),
  });

  const setAction = (action: Exclude<PlanRowAction, "reword">) =>
    applyPlan((current) =>
      current
        ? withEntry(current, current.cursor, (entry) => ({ ...entry, action, message: undefined }))
        : current,
    );

  const move = (delta: number) =>
    applyPlan((current) => {
      if (!current) {
        return current;
      }
      const target = current.cursor + delta;
      if (target < 0 || target >= current.entries.length) {
        return current;
      }
      const entries = [...current.entries];
      [entries[current.cursor], entries[target]] = [entries[target]!, entries[current.cursor]!];
      return { ...current, entries, cursor: target };
    });

  /** `r`: open the commit modal to capture a new message, then tag the row
   *  reword. The action only changes on submit — cancel leaves it as-is. */
  const openReword = async (state: RebasePlanState) => {
    if (openingRewordRef.current) {
      return;
    }
    const entry = state.entries[state.cursor];
    if (!entry) {
      return;
    }
    const sha = entry.sha;
    openingRewordRef.current = true;
    let initial: string;
    try {
      // Cached message (a re-reword) needs no fetch; the first reword shells
      // out for the commit's current message.
      initial = entry.message ?? (await commitMessage(ctx.repo.root, sha));
    } catch (error) {
      ctx.reportError(error);
      return;
    } finally {
      openingRewordRef.current = false;
    }
    // The fetch's await let plan keys run: the user may have cancelled the
    // mode, or reordered this row. Bail if the plan is gone; otherwise the
    // capture tags BY SHA (not the stale position) so the message can never
    // land on a different commit that a reorder slid into that slot.
    if (!planRef.current) {
      return;
    }
    ctx.openModal({
      kind: "commit",
      mode: "reword",
      sha,
      initial,
      onCapture: (message) => {
        ctx.closeModal();
        applyPlan((current) => {
          if (!current) {
            return current;
          }
          const target = current.entries.findIndex((row) => row.sha === sha);
          return target < 0
            ? current
            : withEntry(current, target, (row) => ({ ...row, action: "reword", message }));
        });
      },
    });
  };

  const execute = (state: RebasePlanState) => {
    const executable = planFromEntries(state.baseArgs, planStepsOf(state));
    const shapeError = validatePlanShape(executable.steps);
    if (shapeError) {
      ctx.showNotice(shapeError);
      return;
    }
    const count = state.entries.length;
    ctx.confirm(
      "Execute rebase plan?",
      `Rewrite ${count} commit${count === 1 ? "" : "s"} on this branch.`,
      () => {
        exitPlan();
        return ctx.runAction(
          "rebasing",
          "rebased",
          () => executeInteractivePlan(ctx.repo.root, executable),
          ctx.conflictInterceptor,
          // An `edit` step parks the rebase (exit 0): name the amend stop
          // instead of reporting "rebased". A conflict throws, so this never
          // masks the conflict notice.
          ctx.rebaseStopNotice,
        );
      },
    );
  };

  const handlers: BindingHandlers = {
    "plan.cancel": () => exitPlan(),
    "plan.down": () =>
      applyPlan((current) =>
        current
          ? { ...current, cursor: clampIndex(current.cursor + 1, current.entries.length) }
          : current,
      ),
    "plan.up": () =>
      applyPlan((current) =>
        current
          ? { ...current, cursor: clampIndex(current.cursor - 1, current.entries.length) }
          : current,
      ),
    "plan.first": () => applyPlan((current) => (current ? { ...current, cursor: 0 } : current)),
    "plan.last": () =>
      applyPlan((current) =>
        current ? { ...current, cursor: current.entries.length - 1 } : current,
      ),
    "plan.moveDown": () => move(1),
    "plan.moveUp": () => move(-1),
    "plan.pick": () => setAction("pick"),
    "plan.squash": () => setAction("squash"),
    "plan.fixup": () => setAction("fixup"),
    "plan.drop": () => setAction("drop"),
    "plan.edit": () => setAction("edit"),
    "plan.reword": () => {
      const current = planRef.current;
      if (current) {
        void openReword(current);
      }
    },
    "plan.execute": () => {
      const current = planRef.current;
      if (current) {
        execute(current);
      }
    },
  };

  return { plan, enterPlan, enterPlanWithRange, exitPlan, handlers };
}

/** The plan's rows as todo steps (display order; planFromEntries reverses). */
function planStepsOf(state: RebasePlanState): PlanStep[] {
  return state.entries.map((entry) =>
    entry.action === "reword"
      ? { action: "reword", sha: entry.sha, message: entry.message ?? "" }
      : { action: entry.action, sha: entry.sha },
  );
}
