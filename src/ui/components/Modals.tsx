import type { TextareaRenderable } from "@opentui/core";
import { useRef, useState, type ReactNode } from "react";
import { fitText, padText } from "../../lib/text";
import { isEscapeKey } from "../keys";
import type { StageTheme } from "../theme";

function modalGeometry(
  terminalWidth: number,
  terminalHeight: number,
  width: number,
  height: number,
) {
  const clampedWidth = Math.min(width, Math.max(24, terminalWidth - 2));
  const clampedHeight = Math.min(height, Math.max(5, terminalHeight - 2));
  return {
    width: clampedWidth,
    height: clampedHeight,
    left: Math.max(1, Math.floor((terminalWidth - clampedWidth) / 2)),
    top: Math.max(1, Math.floor((terminalHeight - clampedHeight) / 2)),
  };
}

/**
 * Inner text width for a modal of the given design width: ModalFrame spends 2
 * cells on border and 2 on padding, and clamps to terminalWidth - 2 on narrow
 * terminals (mirroring modalGeometry).
 */
export function modalTextWidth(designWidth: number, terminalWidth: number) {
  return Math.max(1, Math.min(designWidth, terminalWidth - 2) - 4);
}

/**
 * Shared modal chrome: the full-screen click-to-dismiss backdrop plus the
 * centered bordered frame. Every modal renders inside this — the chrome
 * (z-order, dismissal, clamping) lives in exactly one place.
 */
export function ModalFrame({
  borderColor,
  children,
  height,
  terminalHeight,
  terminalWidth,
  theme,
  width,
  onDismiss,
}: {
  borderColor: string;
  children: ReactNode;
  height: number;
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  width: number;
  onDismiss: () => void;
}) {
  const geometry = modalGeometry(terminalWidth, terminalHeight, width, height);

  return (
    <>
      <box
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: terminalWidth,
          height: terminalHeight,
          zIndex: 55,
        }}
        onMouseUp={onDismiss}
      />
      <box
        style={{
          position: "absolute",
          ...geometry,
          zIndex: 60,
          border: true,
          borderColor,
          backgroundColor: theme.surface,
          flexDirection: "column",
          paddingLeft: 1,
          paddingRight: 1,
        }}
        onMouseUp={(event) => event.stopPropagation()}
      >
        {children}
      </box>
    </>
  );
}

interface ModalProps {
  terminalHeight: number;
  terminalWidth: number;
  theme: StageTheme;
  onCancel: () => void;
}

/** Destructive-action confirmation, answered with y / n / esc (App owns the keys). */
export function ConfirmModal({
  message,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
}: ModalProps & { message: string; title: string }) {
  const textWidth = modalTextWidth(56, terminalWidth);

  return (
    <ModalFrame
      borderColor={theme.removed}
      width={56}
      height={7}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.removed}>{padText(title, textWidth)}</text>
      <text> </text>
      <text fg={theme.text}>{fitText(message, textWidth)}</text>
      <text> </text>
      <text>
        <span fg={theme.accent}>y</span>
        <span fg={theme.muted}> confirm </span>
        <span fg={theme.accent}>n/esc</span>
        <span fg={theme.muted}> cancel</span>
      </text>
    </ModalFrame>
  );
}

export interface MenuItem {
  label: string;
  description?: string;
  /** Rendered in the removed color (destructive choices like hard reset). */
  danger?: boolean;
}

/** Small option picker (reset modes, future action menus): j/k + enter, esc cancels. */
export function MenuModal({
  items,
  selectedIndex,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onPick,
}: ModalProps & {
  items: MenuItem[];
  selectedIndex: number;
  title: string;
  onPick: (index: number) => void;
}) {
  const textWidth = modalTextWidth(56, terminalWidth);

  return (
    <ModalFrame
      borderColor={theme.accent}
      width={56}
      height={items.length + 4}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <text> </text>
      {items.map((item, index) => {
        const selected = index === selectedIndex;
        const labelColor = item.danger ? theme.removed : theme.text;
        const descriptionWidth = Math.max(1, textWidth - item.label.length - 3);
        return (
          <box
            // Index, not label: a custom menu may have two options that share
            // a label (only their values differ), which would collide as keys.
            key={index}
            style={{
              width: "100%",
              height: 1,
              flexDirection: "row",
              backgroundColor: selected ? theme.panelAlt : theme.panel,
            }}
            onMouseUp={(event) => {
              event.stopPropagation();
              onPick(index);
            }}
          >
            <text>
              <span fg={selected ? theme.accent : theme.muted}>{selected ? "▌ " : "  "}</span>
              <span fg={labelColor}>{item.label}</span>
              {item.description ? (
                <span fg={theme.muted}>{`  ${fitText(item.description, descriptionWidth)}`}</span>
              ) : null}
            </text>
          </box>
        );
      })}
    </ModalFrame>
  );
}

/** One-line text prompt (branch names, stash messages): enter submits, esc cancels. */
export function InputModal({
  allowEmpty = false,
  initialValue,
  placeholder,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onSubmit,
}: ModalProps & {
  allowEmpty?: boolean;
  initialValue: string;
  placeholder: string;
  title: string;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  const textWidth = modalTextWidth(60, terminalWidth);

  return (
    <ModalFrame
      borderColor={theme.accent}
      width={60}
      height={6}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <box style={{ width: "100%", height: 1, marginTop: 1 }}>
        <input
          width={textWidth}
          value={value}
          placeholder={placeholder}
          focused={true}
          backgroundColor={theme.panelAlt}
          textColor={theme.text}
          onInput={setValue}
          onSubmit={() => {
            const trimmed = value.trim();
            if (trimmed.length > 0 || allowEmpty) {
              onSubmit(trimmed);
            }
          }}
          onKeyDown={(key) => {
            if (isEscapeKey(key)) {
              key.preventDefault();
              key.stopPropagation();
              onCancel();
            }
          }}
        />
      </box>
      <text>
        <span fg={theme.accent}>enter</span>
        <span fg={theme.muted}> confirm </span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> cancel</span>
      </text>
    </ModalFrame>
  );
}

/** Commit-message editor (commit, amend, reword): multi-line textarea, Ctrl+S submits. */
export function CommitModal({
  ctaLabel,
  initialMessage,
  terminalHeight,
  terminalWidth,
  theme,
  title,
  onCancel,
  onSubmit,
}: ModalProps & {
  ctaLabel: string;
  initialMessage: string;
  title: string;
  onSubmit: (message: string) => void;
}) {
  const textareaRef = useRef<TextareaRenderable | null>(null);
  const textWidth = modalTextWidth(72, terminalWidth);

  const submit = () => {
    const message = (textareaRef.current?.plainText ?? "").trim();
    if (message.length > 0) {
      onSubmit(message);
    }
  };

  return (
    <ModalFrame
      borderColor={theme.accent}
      width={72}
      height={14}
      terminalHeight={terminalHeight}
      terminalWidth={terminalWidth}
      theme={theme}
      onDismiss={onCancel}
    >
      <text fg={theme.accent}>{padText(title, textWidth)}</text>
      <box
        style={{
          width: "100%",
          flexGrow: 1,
          flexBasis: 0,
          marginTop: 1,
          marginBottom: 1,
        }}
      >
        <textarea
          ref={textareaRef}
          style={{ width: "100%", height: "100%" }}
          initialValue={initialMessage}
          placeholder="Commit message (first line becomes the subject)"
          focused={true}
          backgroundColor={theme.panelAlt}
          textColor={theme.text}
          focusedBackgroundColor={theme.panelAlt}
          focusedTextColor={theme.text}
          onKeyDown={(key) => {
            if (isEscapeKey(key)) {
              key.preventDefault();
              key.stopPropagation();
              onCancel();
              return;
            }
            if (key.ctrl && (key.name === "s" || key.sequence === "\u0013")) {
              key.preventDefault();
              key.stopPropagation();
              submit();
            }
          }}
        />
      </box>
      <text>
        <span fg={theme.accent}>ctrl+s</span>
        <span fg={theme.muted}>{` ${ctaLabel}   `}</span>
        <span fg={theme.accent}>esc</span>
        <span fg={theme.muted}> cancel</span>
      </text>
    </ModalFrame>
  );
}
