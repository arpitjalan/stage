import { memo, useCallback, useMemo } from "react";
import { fitText, measureTextWidth, padText } from "../../lib/text";
import { statusCounts } from "../../core/status";
import type {
  Branch,
  Commit,
  RepoActivity,
  StashEntry,
  StatusEntry,
  StatusModel,
} from "../../core/types";
import type { StageTheme } from "../theme";
import { Panel, PanelMessage, SelectableList } from "./Panel";

interface ListPanelProps<T> {
  focused: boolean;
  items: T[];
  selectedIndex: number;
  theme: StageTheme;
  width: number;
  onFocus: () => void;
  onSelect: (index: number) => void;
}

/** Render upstream divergence as the compact "↑1 ↓2" lazygit-style marker. */
function trackGlyphs(track: Branch["track"]) {
  if (!track) {
    return "";
  }
  if (track.gone) {
    return "✗";
  }
  return [track.ahead ? `↑${track.ahead}` : "", track.behind ? `↓${track.behind}` : ""]
    .filter(Boolean)
    .join(" ");
}

/** Status color for one porcelain letter code, mirroring hunk's file badges. */
function statusCharColor(char: string, theme: StageTheme) {
  switch (char) {
    case "A":
    case "?":
      return theme.added;
    case "D":
      return theme.removed;
    case "U":
      return theme.removed;
    case ".":
      return theme.muted;
    default:
      return theme.modified;
  }
}

/** [1] Status — branch, upstream, and repo activity summary. */
function StatusPanelComponent({
  activity,
  focused,
  status,
  theme,
  width,
  onFocus,
}: {
  activity: RepoActivity;
  focused: boolean;
  status: StatusModel | null;
  theme: StageTheme;
  width: number;
  onFocus: () => void;
}) {
  const textWidth = Math.max(1, width - 3);
  const branch = status?.branch;
  const ahead = branch?.ahead ?? 0;
  const behind = branch?.behind ?? 0;

  const { staged, unstaged, untracked } = statusCounts(status?.entries ?? []);

  return (
    <Panel
      focused={focused}
      hotkey="1"
      theme={theme}
      title="Status"
      width={width}
      height={4}
      onFocus={onFocus}
    >
      <box style={{ width: "100%", height: 1, paddingLeft: 2, flexDirection: "row" }}>
        {branch ? (
          <text>
            <span fg={theme.accent}>{fitText(branch.head, Math.max(4, textWidth - 12))}</span>
            {ahead > 0 ? <span fg={theme.added}>{` ↑${ahead}`}</span> : null}
            {behind > 0 ? <span fg={theme.removed}>{` ↓${behind}`}</span> : null}
            {!branch.upstream && !branch.detached ? <span fg={theme.muted}> (no upstream)</span> : null}
          </text>
        ) : (
          <text fg={theme.muted}>loading…</text>
        )}
      </box>
      <box style={{ width: "100%", height: 1, paddingLeft: 2, flexDirection: "row" }}>
        {activity !== "normal" ? (
          <text fg={theme.removed}>
            {fitText(`${activity.toUpperCase()} — C continue · x abort`, textWidth)}
          </text>
        ) : (
          <text>
            <span fg={theme.added}>{`${staged} staged`}</span>
            <span fg={theme.modified}>{`  ${unstaged} changed`}</span>
            <span fg={theme.muted}>{`  ${untracked} new`}</span>
          </text>
        )}
      </box>
    </Panel>
  );
}

/** [2] Files — the working-tree entries with hunk-style +/- stats. */
function FilesPanelComponent({
  focused,
  items,
  selectedIndex,
  status,
  theme,
  width,
  onFocus,
  onSelect,
}: ListPanelProps<StatusEntry> & { status: StatusModel | null }) {
  const textWidth = Math.max(1, width - 2);
  const { statsTexts, statsWidth } = useMemo(() => {
    const texts = items.map((entry) => {
      const stats = status?.statsByPath.get(entry.path);
      if (!stats || (stats.additions === 0 && stats.deletions === 0)) {
        return { plus: "", minus: "" };
      }
      return {
        plus: stats.additions > 0 ? `+${stats.additions}` : "",
        minus: stats.deletions > 0 ? `-${stats.deletions}` : "",
      };
    });
    const width = Math.max(
      0,
      ...texts.map(({ plus, minus }) =>
        plus || minus ? plus.length + (plus && minus ? 1 : 0) + minus.length : 0,
      ),
    );
    return { statsTexts: texts, statsWidth: width };
  }, [items, status]);

  const renderFileRow = useCallback(
    (entry: StatusEntry, selected: boolean, index: number) => {
      const stats = statsTexts[index] ?? { plus: "", minus: "" };
      const statsSection = statsWidth > 0 ? statsWidth + 1 : 0;
      const nameWidth = Math.max(1, textWidth - 1 - 3 - statsSection);
      const statusText = `${entry.index}${entry.worktree}`;
      return (
        <box
          style={{
            flexGrow: 1,
            height: 1,
            paddingLeft: 1,
            flexDirection: "row",
            backgroundColor: selected ? theme.panelAlt : theme.panel,
          }}
        >
          <text>
            <span fg={statusCharColor(entry.index, theme)}>{statusText[0]}</span>
            <span fg={statusCharColor(entry.worktree, theme)}>{statusText[1]}</span>
            <span> </span>
            <span fg={theme.text}>{padText(fitText(entry.path, nameWidth), nameWidth)}</span>
          </text>
          {statsSection > 0 ? (
            <box
              style={{
                width: statsSection,
                height: 1,
                flexDirection: "row",
                justifyContent: "flex-end",
                backgroundColor: selected ? theme.panelAlt : theme.panel,
              }}
            >
              <text>
                {stats.plus ? <span fg={theme.added}>{stats.plus}</span> : null}
                {stats.plus && stats.minus ? <span> </span> : null}
                {stats.minus ? <span fg={theme.removed}>{stats.minus}</span> : null}
              </text>
            </box>
          ) : null}
        </box>
      );
    },
    [statsTexts, statsWidth, textWidth, theme],
  );

  return (
    <Panel
      focused={focused}
      hotkey="2"
      position={items.length > 0 ? `${Math.min(selectedIndex + 1, items.length)}/${items.length}` : undefined}
      theme={theme}
      title="Files"
      width={width}
      flexGrow={4}
      onFocus={onFocus}
    >
      {items.length === 0 ? (
        <PanelMessage text={status ? "working tree clean" : "loading…"} theme={theme} width={width} />
      ) : (
        <SelectableList
          items={items}
          selectedIndex={selectedIndex}
          focused={focused}
          theme={theme}
          itemKey={(entry) => entry.path}
          onSelect={onSelect}
          renderItem={renderFileRow}
        />
      )}
    </Panel>
  );
}

/** [3] Branches — local branches, current first-class like lazygit. */
function BranchesPanelComponent({
  focused,
  items,
  selectedIndex,
  theme,
  width,
  onFocus,
  onSelect,
}: ListPanelProps<Branch>) {
  const textWidth = Math.max(1, width - 2);

  const renderBranchRow = useCallback(
    (branch: Branch, selected: boolean) => {
            const track = trackGlyphs(branch.track);
            const trackSection = track ? measureTextWidth(track) + 1 : 0;
            // The branch name always wins space; the relative date only renders in the
            // leftover columns so short names keep their dates and long names stay legible.
            const available = Math.max(1, textWidth - 1 - 2 - trackSection);
            const nameWidth = Math.min(measureTextWidth(branch.name), Math.max(8, available - 8));
            const dateWidth = Math.min(
              measureTextWidth(branch.date),
              Math.max(0, available - nameWidth - 1),
            );
            return (
              <box
                style={{
                  flexGrow: 1,
                  height: 1,
                  paddingLeft: 1,
                  flexDirection: "row",
                  backgroundColor: selected ? theme.panelAlt : theme.panel,
                }}
              >
                <text>
                  <span fg={theme.accent}>{branch.isHead ? "* " : "  "}</span>
                  <span fg={branch.isHead ? theme.accent : theme.text}>
                    {padText(fitText(branch.name, nameWidth), nameWidth)}
                  </span>
                  {track ? <span fg={theme.modified}>{` ${track}`}</span> : null}
                  {dateWidth > 3 ? (
                    <span fg={theme.muted}>{` ${fitText(branch.date, dateWidth)}`}</span>
                  ) : null}
                </text>
              </box>
            );
          },
    [textWidth, theme],
  );

  return (
    <Panel
      focused={focused}
      hotkey="3"
      position={items.length > 0 ? `${Math.min(selectedIndex + 1, items.length)}/${items.length}` : undefined}
      theme={theme}
      title="Branches"
      width={width}
      flexGrow={3}
      onFocus={onFocus}
    >
      {items.length === 0 ? (
        <PanelMessage text="no branches" theme={theme} width={width} />
      ) : (
        <SelectableList
          items={items}
          selectedIndex={selectedIndex}
          focused={focused}
          theme={theme}
          itemKey={(branch) => branch.name}
          onSelect={onSelect}
          renderItem={renderBranchRow}
        />
      )}
    </Panel>
  );
}

/** [4] Commits — recent history for the checked-out branch. */
function CommitsPanelComponent({
  focused,
  items,
  selectedIndex,
  theme,
  width,
  onFocus,
  onSelect,
}: ListPanelProps<Commit>) {
  const textWidth = Math.max(1, width - 2);

  const renderCommitRow = useCallback(
    (commit: Commit, selected: boolean) => {
            const hashWidth = commit.shortHash.length;
            const subjectWidth = Math.max(1, textWidth - 1 - hashWidth - 1);
            return (
              <box
                style={{
                  flexGrow: 1,
                  height: 1,
                  paddingLeft: 1,
                  flexDirection: "row",
                  backgroundColor: selected ? theme.panelAlt : theme.panel,
                }}
              >
                <text>
                  <span fg={theme.modified}>{commit.shortHash}</span>
                  <span fg={theme.text}>{` ${padText(fitText(commit.subject, subjectWidth), subjectWidth)}`}</span>
                </text>
              </box>
            );
          },
    [textWidth, theme],
  );

  return (
    <Panel
      focused={focused}
      hotkey="4"
      position={items.length > 0 ? `${Math.min(selectedIndex + 1, items.length)}/${items.length}` : undefined}
      theme={theme}
      title="Commits"
      width={width}
      flexGrow={4}
      onFocus={onFocus}
    >
      {items.length === 0 ? (
        <PanelMessage text="no commits yet" theme={theme} width={width} />
      ) : (
        <SelectableList
          items={items}
          selectedIndex={selectedIndex}
          focused={focused}
          theme={theme}
          itemKey={(commit) => commit.hash}
          onSelect={onSelect}
          renderItem={renderCommitRow}
        />
      )}
    </Panel>
  );
}

/** [5] Stash — stashed changesets. */
function StashPanelComponent({
  focused,
  items,
  selectedIndex,
  theme,
  width,
  onFocus,
  onSelect,
}: ListPanelProps<StashEntry>) {
  const textWidth = Math.max(1, width - 2);

  const renderStashRow = useCallback(
    (stash: StashEntry, selected: boolean) => {
            const summaryWidth = Math.max(1, textWidth - 1);
            return (
              <box
                style={{
                  flexGrow: 1,
                  height: 1,
                  paddingLeft: 1,
                  flexDirection: "row",
                  backgroundColor: selected ? theme.panelAlt : theme.panel,
                }}
              >
                <text fg={theme.text}>{padText(fitText(stash.summary, summaryWidth), summaryWidth)}</text>
              </box>
            );
          },
    [textWidth, theme],
  );

  return (
    <Panel
      focused={focused}
      hotkey="5"
      position={items.length > 0 ? `${Math.min(selectedIndex + 1, items.length)}/${items.length}` : undefined}
      theme={theme}
      title="Stash"
      width={width}
      flexGrow={2}
      onFocus={onFocus}
    >
      {items.length === 0 ? (
        <PanelMessage text="no stashes" theme={theme} width={width} />
      ) : (
        <SelectableList
          items={items}
          selectedIndex={selectedIndex}
          focused={focused}
          theme={theme}
          itemKey={(stash) => stash.ref}
          onSelect={onSelect}
          renderItem={renderStashRow}
        />
      )}
    </Panel>
  );
}

export const StatusPanel = memo(StatusPanelComponent);

export const FilesPanel = memo(FilesPanelComponent);

export const BranchesPanel = memo(BranchesPanelComponent);

export const CommitsPanel = memo(CommitsPanelComponent);

export const StashPanel = memo(StashPanelComponent);
