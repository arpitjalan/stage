import type { RefObject } from "react";
import type { ScrollBoxRenderable } from "@opentui/core";
import { COMMIT_KIND_META } from "../controllers/useCommitController";
import type { ActiveModal } from "../controllers/context";
import type { AboutRow, useSettings, SettingsTab } from "../controllers/useSettings";
import type { CompiledCommand } from "../customCommands";
import type { ReviewComment } from "../lib/reviewText";
import type { StageTheme } from "../theme";
import { ReviewModal } from "./ReviewModal";
import { PaneErrorBoundary } from "./ErrorBoundary";
import { HelpModal } from "./HelpModal";
import {
  CommentModal,
  CommitModal,
  ConfirmModal,
  IdentityModal,
  InputModal,
  MenuModal,
  StalledModal,
  TagModal,
  TypeaheadModal,
  WelcomeModal,
} from "./Modals";
import { ChangelogModal } from "./ChangelogModal";
import { welcomeRows } from "../lib/welcomeRows";
import { SettingsModal } from "./SettingsModal";

/**
 * The single modal slot's renderer. Modals share one boundary: a crashed
 * modal falls back to a plain box (ModalFrame's overlay positioning is
 * inside the crashed subtree), and the keyboard gate still closes it —
 * closing clears resetKey. Presentation-only: the gate and all behavior
 * stay in the shell/controllers.
 */
export function ModalHost({
  modal,
  reviewComments,
  reviewCursor,
  modalSeq,
  terminalWidth,
  terminalHeight,
  theme,
  stagedCount,
  signingConfigured,
  customCommands,
  settings,
  aboutRows,
  changelogScrollRef,
  helpScrollRef,
  onClose,
  onSettingsSelectTab,
  onSettingsRowClick,
  onSettingsScroll,
  onEditConfig,
  onCommitSubmit,
}: {
  modal: ActiveModal | null;
  /** The review list is LIVE controller state, not a modal payload: snapshotting
   *  it into the modal object would go stale on every edit or delete. */
  reviewComments: readonly ReviewComment[];
  reviewCursor: number;
  /** Bumped per OPEN — chained same-kind modals must remount (the stateful
   *  modals key on it), or the second modal opens holding the first's text. */
  modalSeq: number;
  terminalWidth: number;
  terminalHeight: number;
  theme: StageTheme;
  stagedCount: number;
  /** Whether git is set up to sign here — the commit editor's unlock hint. */
  signingConfigured: boolean;
  customCommands: CompiledCommand[];
  settings: ReturnType<typeof useSettings>;
  /** The about tab's derived diagnostics (owned by the shell's useAbout). */
  aboutRows: AboutRow[];
  changelogScrollRef: RefObject<ScrollBoxRenderable | null>;
  helpScrollRef: RefObject<ScrollBoxRenderable | null>;
  onClose: () => void;
  onSettingsSelectTab: (tab: SettingsTab) => void;
  onSettingsRowClick: (index: number) => void;
  onSettingsScroll: (delta: 1 | -1) => void;
  onEditConfig: () => void;
  onCommitSubmit: (
    mode: "commit" | "amend" | "reword",
    sha: string | undefined,
    message: string,
    skipHooks: true | undefined,
  ) => void;
}) {
  return (
    <PaneErrorBoundary
      label="Modal"
      theme={theme}
      width={terminalWidth}
      resetKey={modal}
      compact={true}
    >
      {modal?.kind === "settings" ? (
        <SettingsModal
          tab={modal.tab}
          selectedIndex={modal.selectedIndex}
          filter={modal.filter}
          filterEditing={modal.filterEditing}
          recording={modal.recording}
          optionsRows={settings.optionsRows}
          keysRows={settings.keysRows}
          aboutRows={aboutRows}
          activeThemeId={settings.themeSelection.value}
          autoLight={settings.themeAuto.value.light}
          autoDark={settings.themeAuto.value.dark}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onClose={onClose}
          onSelectTab={onSettingsSelectTab}
          onRowClick={onSettingsRowClick}
          onScroll={onSettingsScroll}
          onEditConfig={onEditConfig}
        />
      ) : null}

      {modal?.kind === "help" ? (
        <HelpModal
          scrollRef={helpScrollRef}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          customCommands={customCommands}
          filter={modal.filter}
          filterEditing={modal.filterEditing}
          onClose={onClose}
        />
      ) : null}

      {modal?.kind === "changelog" ? (
        <ChangelogModal
          notes={modal.notes}
          scrollRef={changelogScrollRef}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          // As the welcome does: a backdrop click records exactly as a key does.
          onCancel={modal.onDismiss}
        />
      ) : null}

      {modal?.kind === "welcome" ? (
        <WelcomeModal
          rows={welcomeRows()}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          // The modal's own dismissal, NOT onClose: a backdrop click must
          // record and hand over exactly as a keypress does.
          onCancel={modal.onDismiss}
        />
      ) : null}

      {modal?.kind === "confirm" ? (
        <ConfirmModal
          title={modal.title}
          message={modal.message}
          detail={modal.detail}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={onClose}
        />
      ) : null}

      {modal?.kind === "stalled" ? (
        <StalledModal
          label={modal.label}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          // NOT the bare close: dismissing a stall is an answer ("keep
          // waiting"), and the shell has to record it — a backdrop click that
          // silently dropped the fact would lose the only route to the abort.
          onCancel={modal.onKeepWaiting}
        />
      ) : null}

      {modal?.kind === "input" ? (
        <InputModal
          // Remount per OPEN (see modalSeq): chained inputs must not
          // inherit the previous modal's text.
          key={modalSeq}
          title={modal.title}
          placeholder={modal.placeholder}
          initialValue={modal.initial}
          allowEmpty={modal.allowEmpty}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={onClose}
          onSubmit={(value) => void modal.onSubmit(value)}
        />
      ) : null}

      {modal?.kind === "comment" ? (
        <CommentModal
          key={modalSeq} // same remount rule as InputModal (stateful textarea)
          title={modal.title}
          initialBody={modal.initial}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={onClose}
          onSubmit={modal.onSubmit}
        />
      ) : null}

      {modal?.kind === "typeahead" ? (
        <TypeaheadModal
          // Remount per OPEN (see modalSeq): chained typeaheads must not
          // inherit the previous modal's text/highlight.
          key={modalSeq}
          title={modal.title}
          placeholder={modal.placeholder}
          suggestions={modal.suggestions}
          literalSubmit={modal.literalSubmit === true}
          picker={modal.picker === true}
          preserveWhitespace={modal.preserveWhitespace === true}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={onClose}
          onDelete={modal.onDelete}
          onSubmit={(value) => void modal.onSubmit(value)}
        />
      ) : null}

      {modal?.kind === "review" ? (
        <ReviewModal
          comments={reviewComments}
          cursor={reviewCursor}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={onClose}
        />
      ) : null}
      {modal?.kind === "menu" ? (
        <MenuModal
          title={modal.title}
          items={modal.items}
          selectedIndex={modal.selectedIndex}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={() => {
            // Same order as the keyboard's dismissMenu: clear the slot, then
            // let the opener restore what the picker evicted.
            onClose();
            modal.onCancel?.();
          }}
          onPick={modal.onPick}
        />
      ) : null}

      {modal?.kind === "tag" ? (
        <TagModal
          key={modalSeq} // same remount rule as InputModal
          title={modal.title}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={onClose}
          onSubmit={(name, message) => void modal.onSubmit(name, message)}
        />
      ) : null}

      {modal?.kind === "identity" ? (
        <IdentityModal
          key={modalSeq} // same remount rule as InputModal (chained same-kind)
          title={`Edit git identity (${modal.scope})`}
          scope={modal.scope}
          initialName={modal.initialName}
          initialEmail={modal.initialEmail}
          placeholderName={modal.placeholderName}
          placeholderEmail={modal.placeholderEmail}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={modal.onCancel}
          onSubmit={(name, email) => void modal.onSubmit(name, email)}
        />
      ) : null}

      {modal?.kind === "commit" ? (
        <CommitModal
          key={modalSeq} // same remount rule as InputModal
          title={
            modal.mode === "amend"
              ? "Amend last commit"
              : modal.mode === "reword"
                ? `Reword ${modal.sha?.slice(0, 7) ?? ""}`
                : `Commit ${stagedCount} staged file${stagedCount === 1 ? "" : "s"}${
                    modal.skipHooks ? " — hooks skipped" : ""
                  }`
          }
          ctaLabel={COMMIT_KIND_META[modal.mode].cta}
          initialMessage={modal.initial}
          signingConfigured={signingConfigured}
          terminalHeight={terminalHeight}
          terminalWidth={terminalWidth}
          theme={theme}
          onCancel={onClose}
          onSubmit={(message) =>
            modal.onCapture
              ? modal.onCapture(message)
              : onCommitSubmit(modal.mode, modal.sha, message, modal.skipHooks)
          }
        />
      ) : null}
    </PaneErrorBoundary>
  );
}
