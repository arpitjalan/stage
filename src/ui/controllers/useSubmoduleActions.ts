import path from "node:path";
import { useRef } from "react";
import {
  addSubmodule,
  bulkDeinitSubmodules,
  bulkInitSubmodules,
  bulkUpdateRecursiveSubmodules,
  bulkUpdateSubmodules,
  drainMutations,
  initSubmodule,
  removeSubmodule,
  setSubmoduleUrl,
  updateSubmodule,
} from "../../core/mutations";
import type { Submodule } from "../../core/types";
import type { BindingHandlers, ControllerContext } from "./context";

/**
 * Submodules-panel actions (the files slot's third tab), lazygit's submodule
 * controller adapted (pkg/gui/controllers/submodules_controller.go @080da5c):
 * `space` DESCENDS into the submodule (a repo-stack push — esc pops back, see
 * Session.tsx), `u`/`i` update/init, `d` removes through a two-semantics menu,
 * `n` adds, `e` edits the URL, `b` opens the bulk menu. Every removal path is
 * confirm-gated with a message stating exactly what is destroyed.
 */
export function useSubmoduleActions(
  ctx: ControllerContext,
  deps: {
    selectedSubmodule: () => Submodule | undefined;
    /** True while a custom patch is being built — its in-memory state would be
     *  silently dropped by the enter remount. */
    patchActive?: () => boolean;
    /** Session's remount descent; absent = descending unavailable (never in
     *  practice — main.tsx and the harness both render Session). */
    enterRepo?: (path: string, label: string) => Promise<string | null>;
  },
) {
  // True while an enter is in flight (drain + detect are real awaits).
  const enteringRef = useRef(false);

  const enter = (submodule: Submodule) => {
    if (submodule.state === "uninitialized") {
      ctx.showNotice("not initialized — u to update");
      return;
    }
    // The one in-memory thing the remount would silently destroy (the
    // worktree-switch precedent).
    if (deps.patchActive?.()) {
      ctx.showNotice("custom patch active — apply or reset it first (ctrl+p)");
      return;
    }
    // Re-entrancy: the drain/detect awaits leave the old App interactive, so a
    // second space could race two descents (the worktree-switch precedent).
    if (enteringRef.current) {
      return;
    }
    enteringRef.current = true;
    void (async () => {
      try {
        await drainMutations();
        const target = path.resolve(ctx.repo.root, submodule.path);
        const error = await deps.enterRepo?.(target, submodule.name);
        if (error !== null && error !== undefined) {
          ctx.showNotice(`✗ ${error}`);
        }
        // Success needs no notice here: the NEW App mounts with Session's
        // "entered submodule …" as its initial notice.
      } finally {
        enteringRef.current = false;
      }
    })();
  };

  const confirmRemove = (submodule: Submodule) => {
    ctx.openModal({
      kind: "menu",
      title: `Remove submodule ${submodule.name}`,
      selectedIndex: 0,
      items: [
        { label: "remove (keep git dir)" },
        { label: "remove including git dir", danger: true },
      ],
      onPick: (index) => {
        ctx.closeModal();
        const deleteGitDir = index === 1;
        ctx.openModal({
          kind: "confirm",
          // ConfirmModal renders ONE fitText line — the name lives in the
          // title so the semantics can never be the part truncated away.
          title: `Remove ${submodule.name}?`,
          message: deleteGitDir
            ? "also deletes its git dir — unpushed commits lost"
            : "config + working tree removed; git dir is kept",
          // Reached through a menu pick — a repeat Enter must not blow through.
          requireYes: true,
          action: () =>
            ctx.runAction(`removing submodule ${submodule.name}`, `removed ${submodule.name}`, () =>
              removeSubmodule(ctx.repo.root, {
                path: submodule.path,
                name: submodule.name,
                deleteGitDir,
              }),
            ),
        });
      },
    });
  };

  const openAddModal = () => {
    ctx.openModal({
      kind: "input",
      title: "Add submodule — clone URL",
      placeholder: "url",
      initial: "",
      onSubmit: (rawUrl) => {
        ctx.closeModal();
        const url = rawUrl.trim();
        if (url === "") {
          return;
        }
        // Suggest the repo basename (minus a trailing slash / ".git") as the
        // name, then the same as the path.
        const base = url.replace(/\/+$/, "").replace(/\.git$/, "");
        const suggested = base.split("/").pop() ?? "";
        ctx.openModal({
          kind: "input",
          title: "Submodule name",
          placeholder: "name",
          initial: suggested,
          onSubmit: (rawName) => {
            ctx.closeModal();
            const name = rawName.trim();
            if (name === "") {
              return;
            }
            ctx.openModal({
              kind: "input",
              title: "Submodule path",
              placeholder: "path",
              initial: name,
              onSubmit: (rawPath) => {
                ctx.closeModal();
                const subPath = rawPath.trim();
                if (subPath === "") {
                  return;
                }
                void ctx.runAction(`adding submodule ${name}`, `added submodule ${name}`, () =>
                  addSubmodule(ctx.repo.root, { name, path: subPath, url }),
                );
              },
            });
          },
        });
      },
    });
  };

  const openEditUrlModal = (submodule: Submodule) => {
    ctx.openModal({
      kind: "input",
      title: `Edit URL for ${submodule.name}`,
      placeholder: "url",
      initial: submodule.url,
      onSubmit: (rawUrl) => {
        ctx.closeModal();
        const url = rawUrl.trim();
        if (url === "") {
          return;
        }
        void ctx.runAction(
          `updating url for ${submodule.name}`,
          `updated url for ${submodule.name}`,
          () => setSubmoduleUrl(ctx.repo.root, { name: submodule.name, path: submodule.path, url }),
        );
      },
    });
  };

  const openBulkMenu = () => {
    ctx.openModal({
      kind: "menu",
      title: "Bulk submodule actions",
      selectedIndex: 0,
      items: [
        { label: "init all" },
        { label: "update all" },
        { label: "update all (recursive, --init)" },
        { label: "deinit all", danger: true },
      ],
      onPick: (index) => {
        ctx.closeModal();
        if (index === 0) {
          void ctx.runAction("initializing submodules", "initialized submodules", () =>
            bulkInitSubmodules(ctx.repo.root),
          );
        } else if (index === 1) {
          void ctx.runAction("updating submodules", "updated submodules", () =>
            bulkUpdateSubmodules(ctx.repo.root),
          );
        } else if (index === 2) {
          void ctx.runAction("updating submodules", "updated submodules", () =>
            bulkUpdateRecursiveSubmodules(ctx.repo.root),
          );
        } else {
          ctx.openModal({
            kind: "confirm",
            title: "Deinit all submodules?",
            message: "working trees cleared; git dirs kept",
            requireYes: true,
            action: () =>
              ctx.runAction("deinitializing submodules", "deinitialized submodules", () =>
                bulkDeinitSubmodules(ctx.repo.root),
              ),
          });
        }
      },
    });
  };

  const handlers: BindingHandlers = {
    "submodules.enter": () => {
      const submodule = deps.selectedSubmodule();
      if (submodule) {
        enter(submodule);
      }
    },
    "submodules.update": () => {
      const submodule = deps.selectedSubmodule();
      if (submodule) {
        void ctx.runAction(`updating ${submodule.name}`, `updated ${submodule.name}`, () =>
          updateSubmodule(ctx.repo.root, submodule.path),
        );
      }
    },
    "submodules.init": () => {
      const submodule = deps.selectedSubmodule();
      if (submodule) {
        void ctx.runAction(`initializing ${submodule.name}`, `initialized ${submodule.name}`, () =>
          initSubmodule(ctx.repo.root, submodule.path),
        );
      }
    },
    "submodules.remove": () => {
      const submodule = deps.selectedSubmodule();
      if (submodule) {
        confirmRemove(submodule);
      }
    },
    "submodules.add": () => openAddModal(),
    "submodules.editUrl": () => {
      const submodule = deps.selectedSubmodule();
      if (submodule) {
        openEditUrlModal(submodule);
      }
    },
    "submodules.bulk": () => openBulkMenu(),
  };

  return { handlers };
}
