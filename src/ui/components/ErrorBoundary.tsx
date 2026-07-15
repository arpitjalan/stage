import { Component, type ReactNode } from "react";
import { fitText } from "../../lib/text";
import { bindingDisplayById } from "../keys";
import type { StageTheme } from "../theme";

/**
 * Contains one pane's render/effect errors so a buggy subtree degrades to an
 * inline fallback instead of reaching the process-level crash handler. The
 * keyboard keeps working through a crash — dispatch lives in the App shell,
 * outside every boundary — so refresh naturally retries: new data changes
 * `resetKey`, which clears the error and re-renders the children.
 *
 * `resetKey` deliberately does NOT drive a React `key` remount: keying the
 * boundary would remount the healthy subtree on every data refresh (resetKey
 * values are fresh arrays per load), destroying scroll positions and memos.
 * componentDidUpdate only acts while an error is held, so the healthy path
 * pays nothing.
 *
 * The one class component in the codebase: React error boundaries have no
 * hook equivalent. Errors thrown in event handlers are NOT caught here by
 * design (React semantics); the keyboard dispatch already wraps handlers in
 * its own try/catch → notice path.
 */
export class PaneErrorBoundary extends Component<
  {
    /** Names the crashed pane in the fallback ("Sidebar crashed"). */
    label: string;
    theme: StageTheme;
    width: number;
    /** Any change (Object.is) clears the error and retries the children. */
    resetKey: unknown;
    /**
     * One-line fallback for panes that do not own a flex-grow slot (the modal
     * overlay); the default bordered fallback grows into the crashed pane's
     * flex slot and would balloon a fixed-height region instead.
     */
    compact?: boolean;
    /** Leading [keys, verb] hint for contexts where the default hints are
     *  inert (a mode's isolated key chain blocks global.refresh). */
    extraHint?: [string, string];
    children: ReactNode;
  },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidUpdate(previous: { resetKey: unknown }) {
    if (this.state.error && !Object.is(previous.resetKey, this.props.resetKey)) {
      this.setState({ error: null });
    }
  }

  override render() {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }
    const { label, theme, width, compact, extraHint } = this.props;
    const textWidth = Math.max(1, width - 2);
    const message = error.message.split("\n")[0] || "render error";
    // From the LIVE bindings, like every other hint (a hardcoded "r" would lie
    // under config key overrides); a disabled binding drops its segment.
    const hint = [
      // A mode (staging/resolve) isolates the key chain: global.refresh is
      // inert there, so the mode's own escape hatch must lead the hints.
      ...(extraHint ? [extraHint] : []),
      [bindingDisplayById("global.refresh"), "retries"],
      [bindingDisplayById("global.quit"), "quits"],
    ]
      .filter(([keys]) => keys)
      .map(([keys, verb]) => `${keys} ${verb}`)
      .join(" · ");

    if (compact) {
      return (
        <box style={{ width: "100%", height: 1, backgroundColor: theme.panel, paddingLeft: 1 }}>
          <text fg={theme.removed}>
            {fitText(`${label} crashed — ${message}${hint ? ` · ${hint}` : ""}`, textWidth)}
          </text>
        </box>
      );
    }
    return (
      <box
        style={{
          flexGrow: 1,
          flexBasis: 0,
          width: "100%",
          flexDirection: "column",
          backgroundColor: theme.panel,
          border: ["top"],
          borderColor: theme.removed,
          paddingLeft: 1,
        }}
      >
        <text fg={theme.removed}>{fitText(`${label} crashed`, textWidth)}</text>
        <text fg={theme.muted}>{fitText(message, textWidth)}</text>
        {hint ? <text fg={theme.muted}>{fitText(hint, textWidth)}</text> : null}
      </box>
    );
  }
}
