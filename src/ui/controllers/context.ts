import type { MenuItem } from "../components/Modals";
import type { RepoInfo } from "../../core/types";

/**
 * The single modal slot. A discriminated union (rather than five independent
 * state atoms) makes "two modals open at once" unrepresentable and gives the
 * keyboard dispatcher one gate instead of five.
 */
export type ActiveModal =
  | { kind: "help" }
  | { kind: "settings"; selectedIndex: number }
  | { kind: "confirm"; title: string; message: string; action: () => void | Promise<void> }
  | { kind: "commit"; mode: "commit" | "amend" | "reword"; sha?: string; initial: string }
  | {
      kind: "input";
      title: string;
      placeholder: string;
      initial: string;
      allowEmpty?: boolean;
      onSubmit: (value: string) => void | Promise<void>;
    }
  | {
      kind: "menu";
      title: string;
      items: MenuItem[];
      selectedIndex: number;
      onPick: (index: number) => void;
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
  ) => Promise<void>;
  /** True (and notifies) when an error left the repo in a paused conflict state. */
  conflictInterceptor: (error: unknown) => boolean;
  /** Shorthand for the confirm modal around a destructive action. */
  confirm: (title: string, message: string, action: () => void | Promise<void>) => void;
  openModal: (modal: ActiveModal) => void;
  closeModal: () => void;
}

/** Handler subset a controller contributes to the app's binding-id dispatch map. */
export type BindingHandlers = Record<string, () => void>;
