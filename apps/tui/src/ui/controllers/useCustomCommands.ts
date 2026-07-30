import { useRenderer } from "@opentui/react";
import { logAction, logCommand } from "../../core/cmdlog";
import {
  parseMenuOptions,
  resolveCommandTemplate,
  type CommandContext,
} from "../../core/customCommands";
import { drainMutations, runCustomShellCommand } from "../../core/mutations";
import type { CompiledCommand } from "../customCommands";
import { runShellCommandInTerminal } from "../lib/shellCommand";
import type { ActiveModal, ControllerContext } from "./context";

/**
 * Custom-command execution: template resolution against the live selection,
 * the prompt-chain walk (input/menu/menuFromCommand/confirm), and the two
 * output modes (terminal handover vs detached-with-notice). The commands
 * themselves compile in ui/customCommands; the shell dispatches matches here.
 */
export function useCustomCommands(
  ctx: ControllerContext,
  deps: {
    /** Live modal read for the menuFromCommand identity guard — an esc
     *  during load must not let the stale menu pop back over a successor. */
    activeModal: () => ActiveModal | null;
    /** Whatever commit-ish is selected — lazygit's three panel-specific slots
     *  (SelectedCommit / LocalCommit / ReflogCommit / SubCommit) all read it. */
    selectedCommit: () => { hash: string; subject: string; author: string } | undefined;
    selectedBranch: () => { name: string; upstream?: string } | undefined;
    /** The "selected file" is context-specific: the explorer has its own cursor. */
    selectedFile: (
      context: CompiledCommand["context"],
    ) => { path: string; origPath?: string; status?: string } | undefined;
    selectedStash: () => { ref: string; summary: string } | undefined;
    /** The remotes panel is a tree: a remote row answers its own name, a branch
     *  row answers its OWNING remote (lazygit keeps SelectedRemote set while you
     *  are in its remoteBranches panel) plus the branch itself. */
    selectedRemote: () => { remote?: string; branch?: string } | undefined;
    selectedTag: () => string | undefined;
    selectedWorktree: () => { name: string; path: string } | undefined;
    selectedSubmodule: () => { name: string; path: string } | undefined;
    /** The checked-out branch, or undefined for detached/unresolved HEAD. */
    currentBranch: () => string | undefined;
  },
) {
  const renderer = useRenderer();
  const root = ctx.repo.root;

  const buildCommandContext = (context: CompiledCommand["context"]): CommandContext => {
    const commit = deps.selectedCommit();
    const branch = deps.selectedBranch();
    const file = deps.selectedFile(context);
    const stash = deps.selectedStash();
    const worktree = deps.selectedWorktree();
    const submodule = deps.selectedSubmodule();
    const remote = deps.selectedRemote();
    // lazygit keeps ONE upstream string too, but exposes the halves. Split at the
    // FIRST slash: a remote name cannot contain one, a branch name can
    // ("origin/feature/x" is remote "origin", branch "feature/x").
    const slash = branch?.upstream?.indexOf("/") ?? -1;
    const upstream =
      branch?.upstream !== undefined && slash > 0
        ? {
            remote: branch.upstream.slice(0, slash),
            branch: branch.upstream.slice(slash + 1),
          }
        : undefined;
    // lazygit's StashEntry.Index is the number, not the ref — its own idiom is
    // `stash@{{{.SelectedStashEntry.Index}}}`. stage holds the whole ref, so the
    // number comes back out of it rather than being counted separately (the
    // visible list is filtered; a positional index would drift under a filter).
    const stashIndex = stash?.ref.match(/^stash@\{(\d+)\}$/)?.[1];
    const commitFields = commit && {
      Hash: commit.hash,
      Sha: commit.hash,
      Name: commit.subject,
      AuthorName: commit.author,
    };
    return {
      ".SelectedFile.Name": file?.path,
      ".SelectedFile.PreviousName": file?.origPath,
      ".SelectedFile.ShortStatus": file?.status,
      ".SelectedPath": file?.path,
      ".SelectedCommit.Hash": commitFields?.Hash,
      ".SelectedCommit.Sha": commitFields?.Sha,
      ".SelectedCommit.Name": commitFields?.Name,
      ".SelectedCommit.AuthorName": commitFields?.AuthorName,
      ".SelectedLocalCommit.Hash": commitFields?.Hash,
      ".SelectedLocalCommit.Sha": commitFields?.Sha,
      ".SelectedLocalCommit.Name": commitFields?.Name,
      ".SelectedLocalCommit.AuthorName": commitFields?.AuthorName,
      ".SelectedReflogCommit.Hash": commitFields?.Hash,
      ".SelectedReflogCommit.Sha": commitFields?.Sha,
      ".SelectedReflogCommit.Name": commitFields?.Name,
      ".SelectedReflogCommit.AuthorName": commitFields?.AuthorName,
      ".SelectedSubCommit.Hash": commitFields?.Hash,
      ".SelectedSubCommit.Sha": commitFields?.Sha,
      ".SelectedSubCommit.Name": commitFields?.Name,
      ".SelectedSubCommit.AuthorName": commitFields?.AuthorName,
      ".SelectedLocalBranch.Name": branch?.name,
      ".SelectedLocalBranch.UpstreamRemote": upstream?.remote,
      ".SelectedLocalBranch.UpstreamBranch": upstream?.branch,
      ".CheckedOutBranch.Name": deps.currentBranch(),
      ".SelectedRemote.Name": remote?.remote,
      ".SelectedRemoteBranch.Name": remote?.branch,
      ".SelectedRemoteBranch.RemoteName": remote?.branch === undefined ? undefined : remote.remote,
      ".SelectedTag.Name": deps.selectedTag(),
      ".SelectedStashEntry.Index": stashIndex,
      ".SelectedStashEntry.Name": stash?.summary,
      ".SelectedWorktree.Name": worktree?.name,
      ".SelectedWorktree.Path": worktree?.path,
      ".SelectedSubmodule.Name": submodule?.name,
      ".SelectedSubmodule.Path": submodule?.path,
      ".RepoRoot": root,
    };
  };

  const executeCustomCommand = async (command: string, output: CompiledCommand["output"]) => {
    // Custom commands run OUTSIDE the mutation queue; draining it first lets
    // in-flight internal writes finish, minimizing an index.lock race.
    await drainMutations();
    // Custom commands run outside the mutation queue, so gitRunner's logged
    // context never sees them — log the resolved line explicitly. After the
    // drain, so in-flight mutations' commands land first (the order they ran).
    if (output === "terminal") {
      logAction("running command in terminal");
      logCommand(command);
      // Hand over the real terminal (same suspend/resume dance as $EDITOR).
      try {
        renderer.suspend();
      } catch {
        // Not suspendable (tests/pipes): the command still gets the terminal.
      }
      let result: ReturnType<typeof runShellCommandInTerminal>;
      try {
        result = runShellCommandInTerminal(root, command);
      } finally {
        try {
          renderer.resume();
        } catch {
          // Nothing to resume when suspend was a no-op.
        }
      }
      ctx.showNotice(
        !result.ok
          ? `✗ ${result.error}`
          : result.exitCode === null
            ? "command cancelled"
            : result.exitCode === 0
              ? "command finished"
              : `command exited ${result.exitCode}`,
      );
      ctx.bumpRefresh();
      return;
    }
    // "none": run detached from the queue, report via the notice. The command
    // line logs INSIDE the action closure so it lands under runAction's
    // action line, never before it.
    void ctx.runAction("running command", "command finished", async () => {
      logCommand(command);
      const res = await runCustomShellCommand(root, command);
      if (res.exitCode !== 0) {
        // First line only (notice convention); the throw routes to reportError.
        const firstLine = (res.stderr.trim() || res.stdout.trim()).split("\n")[0];
        throw new Error(firstLine || `command exited ${res.exitCode}`);
      }
    });
  };

  // Walk a command's prompt chain one modal at a time, threading answers
  // through the closure — no shared chain state, so batched keys can never
  // advance a stale step: each modal callback opens the next synchronously
  // (openModal writes activeModalRef in lockstep), and any modal closing
  // without opening a successor (esc, a declined confirm) aborts cleanly. The
  // base case (index past the last prompt) resolves selection + answers,
  // previews, and runs — identical to a no-prompt command.
  const runPromptChain = (cmd: CompiledCommand, index: number, form: Record<string, string>) => {
    if (index >= cmd.prompts.length) {
      const resolved = resolveCommandTemplate(cmd.command, buildCommandContext(cmd.context), form);
      if ("error" in resolved) {
        // A last input/menu prompt's modal is still open (its gate advances
        // without closing); dismiss it so the notice isn't trapped behind it.
        // With runCustomCommand's up-front check this only fires if the
        // selection vanished mid-chain (a background refresh removed the item).
        ctx.closeModal();
        ctx.showNotice(resolved.error);
        return;
      }
      ctx.openModal({
        kind: "confirm",
        title: "Run this command?",
        message: resolved.command,
        requireYes: true,
        action: () => executeCustomCommand(resolved.command, cmd.output),
      });
      return;
    }
    const prompt = cmd.prompts[index]!;
    const advance = (value: string) =>
      runPromptChain(cmd, index + 1, { ...form, [prompt.key]: value });
    // Static and command-built menus open identically; the picked option's
    // VALUE (not its label) is what advances.
    const openOptionMenu = (options: readonly { value: string; label: string }[]) =>
      ctx.openModal({
        kind: "menu",
        title: prompt.title,
        selectedIndex: 0,
        items: options.map((opt) => ({ label: opt.label })),
        onPick: (i) => advance(options[i]!.value),
      });
    switch (prompt.type) {
      case "input":
        ctx.openModal({
          kind: "input",
          title: prompt.title,
          placeholder: "",
          initial: "",
          // A custom prompt's empty answer is the user's call (it interpolates
          // to nothing); don't block submit the way a branch-name prompt does.
          allowEmpty: true,
          onSubmit: (value) => advance(value),
        });
        return;
      case "menu":
        openOptionMenu(prompt.options);
        return;
      case "menuFromCommand": {
        // Resolve the option-producing command against the selection + answers
        // so far (compile guarantees it references only EARLIER prompts). A
        // selection gap here aborts before any modal opens — and closes a
        // predecessor prompt's modal (input/menu advance without closing) so
        // the notice isn't trapped behind it.
        const resolved = resolveCommandTemplate(
          prompt.command,
          buildCommandContext(cmd.context),
          form,
        );
        if ("error" in resolved) {
          ctx.closeModal();
          ctx.showNotice(resolved.error);
          return;
        }
        // Open the menu in a DISABLED "running…" state so the keyboard stays
        // captured (esc cancels the whole chain) while the command runs, but
        // nav can't re-spread the modal object — the swap-in below only fires
        // if this exact object is still up, so an esc-during-load can't pop a
        // menu back over whatever replaced it.
        const loadingMenu: ActiveModal = {
          kind: "menu",
          title: prompt.title,
          selectedIndex: 0,
          items: [{ label: "running…" }],
          onPick: () => {},
          disabled: true,
        };
        ctx.openModal(loadingMenu);
        void (async () => {
          // Drain in-flight internal writes first (same reason as the final
          // command) so a menu command that happens to touch the repo can't
          // race an enqueued write into an index.lock failure.
          await drainMutations();
          let res: Awaited<ReturnType<typeof runCustomShellCommand>>;
          try {
            res = await runCustomShellCommand(root, resolved.command);
          } catch (error) {
            if (deps.activeModal() === loadingMenu) {
              ctx.closeModal();
              ctx.reportError(error);
            }
            return;
          }
          if (deps.activeModal() !== loadingMenu) {
            return; // cancelled (or superseded) mid-load
          }
          if (res.exitCode !== 0) {
            ctx.closeModal();
            const firstLine = (res.stderr.trim() || res.stdout.trim()).split("\n")[0];
            ctx.showNotice(firstLine ? `✗ ${firstLine}` : `✗ command exited ${res.exitCode}`);
            return;
          }
          const options = parseMenuOptions(res.stdout, prompt.filter);
          if (options.length === 0) {
            ctx.closeModal();
            ctx.showNotice(`no options for "${prompt.title}"`);
            return;
          }
          openOptionMenu(options);
        })();
        return;
      }
      case "confirm":
        ctx.openModal({
          kind: "confirm",
          title: prompt.title,
          message: "",
          // A confirm is a gate: y advances with "true"; n/esc just closes the
          // modal, so the chain never reaches the next step (aborted).
          action: () => advance("true"),
        });
        return;
    }
  };

  const runCustomCommand = (cmd: CompiledCommand) => {
    // Fail fast on an unsatisfiable SELECTION placeholder before asking the
    // user to fill in a whole form: stub the form answers so only a missing
    // selection (nothing to cherry-pick, no stash, …) surfaces here. Form
    // placeholders can't error — compile guarantees each is declared, and the
    // chain always supplies a value.
    if (cmd.prompts.length > 0) {
      const stubForm = Object.fromEntries(cmd.prompts.map((prompt) => [prompt.key, ""]));
      const dry = resolveCommandTemplate(cmd.command, buildCommandContext(cmd.context), stubForm);
      if ("error" in dry) {
        ctx.showNotice(dry.error);
        return;
      }
    }
    runPromptChain(cmd, 0, {});
  };

  return { runCustomCommand, executeCustomCommand };
}
