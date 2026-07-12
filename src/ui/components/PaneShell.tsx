import type { ScrollBoxRenderable } from "@opentui/core";
import type { ReactNode, RefObject } from "react";
import { scrollboxChrome } from "../lib/scroll";
import type { ChunkTheme } from "../theme";

/**
 * The chrome every main-slot pane shares (MainPane, LogPane, StagingPane):
 * top border, one header row, and a themed scrollbox filling the rest. Only
 * the header content and border color differ per pane.
 */
export function PaneShell({
  borderColor,
  header,
  scrollRef,
  theme,
  children,
  onMouseDown,
}: {
  borderColor: string;
  header: ReactNode;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  theme: ChunkTheme;
  children: ReactNode;
  onMouseDown?: () => void;
}) {
  return (
    <box
      style={{
        flexGrow: 1,
        flexBasis: 0,
        height: "100%",
        flexDirection: "column",
        backgroundColor: theme.panel,
        border: ["top"],
        borderColor,
      }}
      onMouseDown={onMouseDown}
    >
      <box style={{ width: "100%", height: 1, paddingLeft: 1, flexDirection: "row" }}>{header}</box>
      <scrollbox
        ref={scrollRef}
        width="100%"
        style={{ flexGrow: 1, flexBasis: 0 }}
        viewportCulling={true}
        {...scrollboxChrome(theme)}
      >
        {children}
      </scrollbox>
    </box>
  );
}
