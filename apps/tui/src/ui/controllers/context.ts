import type { ReleaseNote } from "../../changelog";
import type { MenuItem, TypeaheadRow } from "../components/Modals";
import type { RepoInfo } from "../../core/types";
import type { SettingsTab } from "./useSettings";

/**
 * The single modal slot. A discriminated union (rather than one state atom
 * per modal kind) makes "two modals open at once" unrepresentable and gives
 * the keyboard dispatcher exactly one gate.
 */
export type ActiveModal =
  | {
      kind: "help";
      /** `/` narrowing over key, label and binding id; survives enter (kept)
       *  until esc clears it. */
      filter: string;
      /** True while `/` routes printable keys into the query. */
      filterEditing: boolean;
    }
  | {
      kind: "changelog";
      /** Newest first, already narrowed to the range this launch crossed. */
      notes: readonly ReleaseNote[];
      /** Dismissal stamps the anchor, so these notes are shown once. Carried
       *  on the modal for the same reason the welcome's is: a backdrop click
       *  must record exactly as a keypress does. */
      onDismiss: () => void;
    }
  | {
      kind: "welcome";
      /** First-run orientation, dismissed by ANY key or a backdrop click.
       *  Carried on the modal rather than left to the shell's closeModal so
       *  both paths run the same thing — recording that it was seen, and
       *  handing over to the lazygit offer behind it. A bare closeModal on the
       *  backdrop would silently skip both. */
      onDismiss: () => void;
    }
  | {
      kind: "settings";
      tab: SettingsTab;
      /** Cursor within the ACTIVE tab's rows (theme tab: the filtered list). */
      selectedIndex: number;
      /** Theme/keys-tab narrowing filter; survives enter (kept) until esc clears it. */
      filter: string;
      /** True while `/` routes printable keys into the filter query. */
      filterEditing: boolean;
      /** Keys tab: the NEXT keypress is captured as the selected binding's key. */
      recording: boolean;
    }
  | {
      kind: "confirm";
      title: string;
      message: string;
      action: () => void | Promise<void>;
      /** Run when the confirm is DISMISSED (n / esc / backdrop). Lets a caller
       *  that was itself a modal put itself back — the slot holds one at a time,
       *  so opening a confirm evicts whatever asked for it. */
      onCancel?: () => void;
      /** Require the literal `y` to accept; Enter does NOT confirm. Set for the
       *  custom-command run preview, whose modal can open immediately after an
       *  Enter-driven prompt step — a repeat/double Enter must not carry that
       *  keystroke into "run" and skip the deliberate approval. */
      requireYes?: boolean;
      /** Dim preview lines shown between the message and the y/n row (the `D`
       *  discard menu's dry-run file list). The modal shows ~8 and appends
       *  "… and N more"; height grows with the list. */
      detail?: string[];
    }
  // A write the queue has been waiting on past the stall budget. Deliberately
  // NOT a confirm: this one AUTO-DISMISSES when the write settles on its own
  // (the agent gets unlocked elsewhere and the commit lands), and stranding the
  // user on a stale prompt would be worse than the stall.
  | {
      kind: "stalled";
      /** The blocked operation ("committing"). */
      label: string;
      /** Kill it. Loses the work in progress, so the modal takes a deliberate
       *  key — never Enter. */
      onAbort: () => void;
      /** Hand the terminal to the signing agent's own passphrase prompt. Ends
       *  the stalled write first (the modal says so): a second gpg cannot ask
       *  the agent while this one still holds its pinentry. */
      onUnlock: () => void;
      /** Dismiss WITHOUT touching the write (esc/q/backdrop). The stall itself
       *  outlives the modal — App re-offers the abort on the next action, since
       *  the watchdog fires only once per write. */
      onKeepWaiting: () => void;
    }
  | {
      kind: "commit";
      mode: "commit" | "amend" | "reword";
      sha?: string;
      initial: string;
      /** The `w` WIP commit: --no-verify, and the title says so. Explicit-only —
       *  a message prefix never routes a plain commit around its hooks. */
      skipHooks?: true;
      /** When set, submit returns the message here instead of committing —
       *  the rebase-plan editor captures a reword message without writing. */
      onCapture?: (message: string) => void;
    }
  // The review list. No payload: the comments and the cursor are live
  // controller state, so ModalHost reads them as props rather than snapshotting
  // them into the modal object (which would go stale on every edit).
  | { kind: "review" }
  | {
      kind: "comment";
      /** "comment on src/core/patch.ts:42-44" — honest about what it attaches
       *  to, since the anchor is captured before the body is typed. */
      title: string;
      /** "" when creating, the existing body when editing. */
      initial: string;
      /** An empty body cancels (the modal component's onEmpty), so this only
       *  ever receives real text. */
      onSubmit: (body: string) => void;
    }
  | {
      kind: "input";
      title: string;
      placeholder: string;
      initial: string;
      allowEmpty?: boolean;
      onSubmit: (value: string) => void | Promise<void>;
    }
  | {
      kind: "typeahead";
      title: string;
      placeholder: string;
      /** The full corpus; the component filters/ranks it as the user types.
       *  Strings render as one cell and filter on themselves; TypeaheadRows
       *  carry their own columns, filter text and submitted value. */
      suggestions: string[] | TypeaheadRow[];
      /**
       * PICKER semantics: the corpus is the point (a symbol list), so a bare
       * Enter takes the highlighted row — arrow down, Enter, done, no typing.
       * PROMPTS (checkout-by-name) leave this off: there the corpus is a
       * convenience over free text, and an empty Enter must stay inert so it
       * can't fire the top row as an action (see the branch-checkout test).
       */
      picker?: boolean;
      /**
       * Enter runs the TYPED text even when the corpus matched it; a stored
       * row is taken only after ↑↓ picks one (tab completes it into the input
       * first). Only the `:` prompt sets it, because only there is the corpus
       * HISTORY rather than the set of valid answers: matching an old command
       * must never silently run it in place of the new one.
       */
      literalSubmit?: boolean;
      /** Hand onSubmit the RAW typed text instead of a trimmed copy. Only the
       *  `:` prompt sets it: its leading-space rule (core/state.ts's
       *  ignorespace) would be decorative if the space never arrived. */
      preserveWhitespace?: boolean;
      /** When present, ctrl+d forgets the highlighted suggestion — and the
       *  modal advertises the key. Absent means the corpus is not editable. */
      onDelete?: (value: string) => void;
      onSubmit: (value: string) => void | Promise<void>;
    }
  | {
      kind: "tag";
      title: string;
      /** A message makes the tag annotated; empty leaves it lightweight. The
       *  caller closes over the rev being tagged. */
      onSubmit: (name: string, message: string) => void | Promise<void>;
    }
  | {
      kind: "identity";
      /** Which config scope this form edits (drives the write and the title). */
      scope: "repo" | "global";
      /** Prefilled with the scope-specific value ("" when unset at this scope). */
      initialName: string;
      initialEmail: string;
      /** The effective (inherited) value shown when the field is empty — honest
       *  "inheriting X" rather than minting a redundant override. */
      placeholderName: string;
      placeholderEmail: string;
      /** Both esc and submit RETURN to the settings about tab (the caller
       *  reopens); an empty field leaves that key untouched. */
      onSubmit: (name: string, email: string) => void | Promise<void>;
      onCancel: () => void;
    }
  | {
      kind: "menu";
      title: string;
      items: MenuItem[];
      selectedIndex: number;
      onPick: (index: number) => void;
      /** Run AFTER the slot is cleared when the menu is dismissed (esc, quit,
       *  backdrop click) — so a caller whose own modal this picker evicted can
       *  put it back rather than dumping the user out of it. */
      onCancel?: () => void;
      /** A menuFromCommand loading its options: the modal is up (keyboard gated,
       *  esc cancels) but nav/pick are inert. Nav must stay inert here — moving
       *  the cursor would re-spread the modal object and defeat the load's
       *  identity guard, stranding it on "running…". */
      disabled?: boolean;
    };

/**
 * Everything a domain controller may do to the app shell. Controllers own their
 * domain's git actions and handlers; the shell owns state, focus, and rendering.
 */
export interface ControllerContext {
  repo: RepoInfo;
  showNotice: (text: string) => void;
  /**
   * Take a notice down before its timer would.
   *
   * For a progress notice whose ANSWER lands somewhere else on screen: a hover
   * prints its signature in the info strip, so "resolving hover…" below it goes
   * on claiming the work is unfinished for the rest of the timeout. Every
   * failure path already replaces the notice with what went wrong; this is what
   * the success path needs.
   */
  clearNotice: () => void;
  reportError: (error: unknown) => void;
  bumpRefresh: () => void;
  /**
   * Progress + done notices around one mutation, autostash-conflict aware,
   * with an optional expected-failure interceptor. Always refreshes.
   */
  runAction: (
    progress: string,
    done: string,
    action: () => Promise<unknown>,
    onError?: (error: unknown) => boolean,
    /** Called only on success to override the done message from post-action
     *  state (e.g. an `edit`-stopped rebase names the amend stop). */
    resolveDone?: () => string | null,
  ) => Promise<void>;
  /** True (and notifies) when an error left the repo in a paused conflict state. */
  conflictInterceptor: (error: unknown) => boolean;
  /** After a rebase action, the "stopped to edit <sha>" message when the rebase
   *  parked at an `edit` step (which exits 0, so it isn't an error), else null. */
  rebaseStopNotice: () => string | null;
  /** Shorthand for the confirm modal around a destructive action. */
  confirm: (title: string, message: string, action: () => void | Promise<void>) => void;
  openModal: (modal: ActiveModal) => void;
  closeModal: () => void;
}

/** Handler subset a controller contributes to the app's binding-id dispatch map. */
export type BindingHandlers = Record<string, () => void>;
