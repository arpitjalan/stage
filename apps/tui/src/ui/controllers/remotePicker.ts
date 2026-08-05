import type { Remote } from "../../core/types";
import type { ControllerContext } from "./context";

/** lazygit's getSuggestedRemote. */
export function suggestedRemote(remotes: Remote[]): string {
  return remotes.find((remote) => remote.name === "origin")?.name ?? remotes[0]?.name ?? "origin";
}

/**
 * The remote picker every remote-targeting action shares: no remotes refuses, a
 * single remote goes straight through (lazygit always prompts — for the common
 * one-remote repo that prompt is pure friction), several open a menu.
 *
 * `extra` suppresses that shortcut — an escape hatch reachable only once a menu
 * is on screen would not be reachable at all in a one-remote repo.
 */
export function pickRemote(
  ctx: ControllerContext,
  remotes: Remote[],
  title: string,
  then: (remote: string) => void,
  extra?: { label: string; description: string; run: () => void },
) {
  if (remotes.length === 0) {
    ctx.showNotice("no remotes configured");
    return;
  }
  if (remotes.length === 1 && !extra) {
    then(remotes[0]!.name);
    return;
  }
  ctx.openModal({
    kind: "menu",
    title,
    selectedIndex: 0,
    items: [
      ...remotes.map((remote) => ({ label: remote.name, description: remote.urls[0] })),
      ...(extra ? [{ label: extra.label, description: extra.description }] : []),
    ],
    onPick: (index) => {
      ctx.closeModal();
      if (extra && index === remotes.length) {
        extra.run();
        return;
      }
      then(remotes[index]!.name);
    },
  });
}
