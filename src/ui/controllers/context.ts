import type { MenuItem } from "../components/Modals";
import type { RepoInfo } from "../../core/types";
import type { SettingsTab } from "./useSettings";

/**
 * The single modal slot. A discriminated union (rather than one state atom
 * per modal kind) makes "two modals open at once" unrepresentable and gives
 * the keyboard dispatcher exactly one gate.
 */
export type ActiveModal =
  | { kind: "help" }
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
      /** Require the literal `y` to accept; Enter does NOT confirm. Set for the
       *  custom-command run preview, whose modal can open immediately after an
       *  Enter-driven prompt step — a repeat/double Enter must not carry that
       *  keystroke into "run" and skip the deliberate approval. */
      requireYes?: boolean;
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
  | {
      kind: "input";
      title: string;
      placeholder: string;
      initial: string;
      allowEmpty?: boolean;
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
      kind: "palette";
      /** Live query; printable keys land in the modal's focused input. */
      query: string;
      /** Cursor within the CURRENT hit list (App derives hits from query). */
      selectedIndex: number;
    }
  | {
      kind: "grep";
      /** Same input/cursor contract as the palette. */
      query: string;
      selectedIndex: number;
    }
  | {
      kind: "menu";
      title: string;
      items: MenuItem[];
      selectedIndex: number;
      onPick: (index: number) => void;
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
