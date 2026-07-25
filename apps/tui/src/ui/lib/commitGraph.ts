import type { Commit } from "../../core/types";

/**
 * Commit-graph geometry, ported from lazygit's graph renderer
 * (pkg/gui/presentation/graph/{graph,cell}.go @080da5c, MIT). The algorithm
 * walks commits top-down carrying a set of "pipes" (edges between a commit and
 * a parent), assigning each a lane; every row then renders as box-drawing
 * cells. This module is pure geometry — cells carry the author name that
 * STARTED the pipe as an abstract color key, and theme.ts turns that into a
 * hex (single source of color truth).
 *
 * Ports must stay regex-for-regex faithful: the lane-packing rules
 * (taken/traversed spots, left-slide of right-hand pipes, merge forks) all
 * interact, and lazygit's graph_test.go cases run against this port verbatim.
 */

// Kind order is load-bearing: pipe sets sort by (toPos, kind) and TERMINATES
// must sort before STARTS/CONTINUES on the same lane (lazygit's enum order).
export const TERMINATES = 0;
export const STARTS = 1;
export const CONTINUES = 2;
export type PipeKind = typeof TERMINATES | typeof STARTS | typeof CONTINUES;

export interface Pipe {
  /** Hash of the commit this pipe leaves (a real commit, or START_HASH). */
  fromHash: string;
  /** Parent hash this pipe heads toward (EMPTY_TREE_HASH for a root commit). */
  toHash: string;
  fromPos: number;
  toPos: number;
  kind: PipeKind;
  /** Author of the commit that started the pipe — the lane color key. */
  author: string;
}

// lazygit's sentinels: START seeds the pipe above the first row; a root
// commit's first-parent pipe points at git's well-known empty tree, which can
// never equal a commit hash.
const START_HASH = "START";
const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** One rendered half-cell (each lane is two cells: glyph + connector). */
export interface GraphCell {
  char: string;
  /** Color key ("" = the seed pipe's default color); spaces ignore it. */
  author: string;
  /** Pipe is sourced from the selected commit — render emphasized. */
  highlight: boolean;
}

/** Per-row pipe sets for a topo-ordered commit list (row i = commits[i]). */
export function getPipeSets(commits: readonly Commit[]): Pipe[][] {
  if (commits.length === 0) {
    return [];
  }
  let pipes: Pipe[] = [
    {
      fromPos: 0,
      toPos: 0,
      fromHash: START_HASH,
      toHash: commits[0]!.hash,
      kind: STARTS,
      author: "",
    },
  ];
  return commits.map((commit) => {
    pipes = getNextPipes(pipes, commit);
    return pipes;
  });
}

function getNextPipes(prevPipes: Pipe[], commit: Commit): Pipe[] {
  let maxPos = 0;
  for (const pipe of prevPipes) {
    if (pipe.toPos > maxPos) {
      maxPos = pipe.toPos;
    }
  }

  // A pipe that terminated in the previous row has no bearing on this one.
  const currentPipes = prevPipes.filter((pipe) => pipe.kind !== TERMINATES);

  const newPipes: Pipe[] = [];
  // Start by assuming a brand-new commit unrelated to anything above (happens
  // under `log --all`); those get tacked onto the far end.
  let pos = maxPos + 1;
  for (const pipe of currentPipes) {
    if (pipe.toHash === commit.hash) {
      // This commit has a descendant: place it under the first pipe aimed at it.
      pos = pipe.toPos;
      break;
    }
  }

  // A taken spot is one where a current pipe is ending; a traversed spot is
  // one a current pipe starts on, ends on, or passes through.
  const takenSpots = new Set<number>();
  const traversedSpots = new Set<number>();

  const toHash = commit.parents.length === 0 ? EMPTY_TREE_HASH : commit.parents[0]!;
  newPipes.push({
    fromPos: pos,
    toPos: pos,
    fromHash: commit.hash,
    toHash,
    kind: STARTS,
    author: commit.author,
  });

  const traversedSpotsForContinuingPipes = new Set<number>();
  for (const pipe of currentPipes) {
    if (pipe.toHash !== commit.hash) {
      traversedSpotsForContinuingPipes.add(pipe.toPos);
    }
  }

  const nextAvailablePosForContinuingPipe = () => {
    let i = 0;
    while (traversedSpots.has(i)) {
      i++;
    }
    return i;
  };

  const nextAvailablePosForNewPipe = () => {
    let i = 0;
    // A newly created pipe may not end on a spot that's already taken, nor on
    // a spot traversed by a continuing pipe.
    while (takenSpots.has(i) || traversedSpotsForContinuingPipes.has(i)) {
      i++;
    }
    return i;
  };

  const traverse = (from: number, to: number) => {
    const left = Math.min(from, to);
    const right = Math.max(from, to);
    for (let i = left; i <= right; i++) {
      traversedSpots.add(i);
    }
    takenSpots.add(to);
  };

  for (const pipe of currentPipes) {
    if (pipe.toHash === commit.hash) {
      // Terminating here.
      newPipes.push({
        fromPos: pipe.toPos,
        toPos: pos,
        fromHash: pipe.fromHash,
        toHash: pipe.toHash,
        kind: TERMINATES,
        author: pipe.author,
      });
      traverse(pipe.toPos, pos);
    } else if (pipe.toPos < pos) {
      // Continuing here (left of the commit).
      const availablePos = nextAvailablePosForContinuingPipe();
      newPipes.push({
        fromPos: pipe.toPos,
        toPos: availablePos,
        fromHash: pipe.fromHash,
        toHash: pipe.toHash,
        kind: CONTINUES,
        author: pipe.author,
      });
      traverse(pipe.toPos, availablePos);
    }
  }

  if (commit.parents.length > 1) {
    for (const parent of commit.parents.slice(1)) {
      const availablePos = nextAvailablePosForNewPipe();
      newPipes.push({
        fromPos: pos,
        toPos: availablePos,
        fromHash: commit.hash,
        toHash: parent,
        kind: STARTS,
        author: commit.author,
      });
      takenSpots.add(availablePos);
    }
  }

  for (const pipe of currentPipes) {
    if (pipe.toHash !== commit.hash && pipe.toPos > pos) {
      // Continuing on, potentially moving left to fill a blank spot.
      let last = pipe.toPos;
      for (let i = pipe.toPos; i > pos; i--) {
        if (takenSpots.has(i) || traversedSpots.has(i)) {
          break;
        }
        last = i;
      }
      newPipes.push({
        fromPos: pipe.toPos,
        toPos: last,
        fromHash: pipe.fromHash,
        toHash: pipe.toHash,
        kind: CONTINUES,
        author: pipe.author,
      });
      traverse(pipe.toPos, last);
    }
  }

  newPipes.sort((a, b) => a.toPos - b.toPos || a.kind - b.kind);
  return newPipes;
}

const COMMIT_SYMBOL = "○";
const MERGE_SYMBOL = "◎";

// Mutable render cell, lazygit's cell.go. `color` styles the first char,
// `rightColor` the connector char; vertical pipes trump horizontal for the
// first char's color (setLeft only recolors a purely horizontal cell).
interface RenderCell {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  isCommit: boolean;
  isMerge: boolean;
  color: CellColor;
  rightColor: CellColor | null;
}

interface CellColor {
  author: string;
  highlight: boolean;
}

const DEFAULT_COLOR: CellColor = { author: "", highlight: false };
const HIGHLIGHT_COLOR: CellColor = { author: "", highlight: true };

/**
 * Render every row of the graph. `selectedHash` emphasizes the pipes sourced
 * from that commit (lazygit's selection trace); pass null for no highlight.
 */
export function renderGraphRows(
  pipeSets: readonly Pipe[][],
  commits: readonly Commit[],
  selectedHash: string | null,
): GraphCell[][] {
  return pipeSets.map((pipeSet, i) =>
    renderPipeSet(pipeSet, selectedHash, i > 0 ? commits[i - 1]! : null),
  );
}

function renderPipeSet(
  pipes: readonly Pipe[],
  selectedHash: string | null,
  prevCommit: Commit | null,
): GraphCell[] {
  let maxPos = 0;
  let commitPos = 0;
  let startCount = 0;
  for (const pipe of pipes) {
    if (pipe.kind === STARTS) {
      startCount++;
      commitPos = pipe.fromPos;
    } else if (pipe.kind === TERMINATES) {
      commitPos = pipe.toPos;
    }
    maxPos = Math.max(maxPos, Math.max(pipe.fromPos, pipe.toPos));
  }
  const isMerge = startCount > 1;

  const cells: RenderCell[] = Array.from({ length: maxPos + 1 }, () => ({
    up: false,
    down: false,
    left: false,
    right: false,
    isCommit: false,
    isMerge: false,
    color: DEFAULT_COLOR,
    rightColor: null,
  }));

  const setLeft = (cell: RenderCell, color: CellColor) => {
    cell.left = true;
    if (!cell.up && !cell.down) {
      cell.color = color; // vertical trumps left
    }
  };
  const setRight = (cell: RenderCell, color: CellColor, override: boolean) => {
    cell.right = true;
    if (cell.rightColor === null || override) {
      cell.rightColor = color;
    }
  };

  const renderPipe = (pipe: Pipe, color: CellColor, overrideRightStyle: boolean) => {
    const left = Math.min(pipe.fromPos, pipe.toPos);
    const right = Math.max(pipe.fromPos, pipe.toPos);
    if (left !== right) {
      for (let i = left + 1; i < right; i++) {
        setLeft(cells[i]!, color);
        setRight(cells[i]!, color, overrideRightStyle);
      }
      setRight(cells[left]!, color, overrideRightStyle);
      setLeft(cells[right]!, color);
    }
    if (pipe.kind === STARTS || pipe.kind === CONTINUES) {
      cells[pipe.toPos]!.down = true;
      cells[pipe.toPos]!.color = color;
    }
    if (pipe.kind === TERMINATES || pipe.kind === CONTINUES) {
      cells[pipe.fromPos]!.up = true;
      cells[pipe.fromPos]!.color = color;
    }
  };

  // Don't highlight two contiguous rows: only keep the highlight when an
  // actual visible pipe from the selected commit is involved (lazygit's rule).
  let highlight = true;
  if (prevCommit !== null && selectedHash !== null && prevCommit.hash === selectedHash) {
    highlight = false;
    for (const pipe of pipes) {
      if (
        pipe.fromHash === selectedHash &&
        (pipe.kind !== TERMINATES || pipe.fromPos !== pipe.toPos)
      ) {
        highlight = true;
      }
    }
  }

  const selectedPipes: Pipe[] = [];
  const nonSelectedPipes: Pipe[] = [];
  for (const pipe of pipes) {
    if (highlight && selectedHash !== null && pipe.fromHash === selectedHash) {
      selectedPipes.push(pipe);
    } else {
      nonSelectedPipes.push(pipe);
    }
  }

  for (const pipe of nonSelectedPipes) {
    if (pipe.kind === STARTS) {
      renderPipe(pipe, { author: pipe.author, highlight: false }, true);
    }
  }
  for (const pipe of nonSelectedPipes) {
    if (
      pipe.kind !== STARTS &&
      !(pipe.kind === TERMINATES && pipe.fromPos === commitPos && pipe.toPos === commitPos)
    ) {
      renderPipe(pipe, { author: pipe.author, highlight: false }, false);
    }
  }

  for (const pipe of selectedPipes) {
    const left = Math.min(pipe.fromPos, pipe.toPos);
    const right = Math.max(pipe.fromPos, pipe.toPos);
    for (let i = left; i <= right; i++) {
      const cell = cells[i]!;
      cell.up = false;
      cell.down = false;
      cell.left = false;
      cell.right = false;
    }
  }
  for (const pipe of selectedPipes) {
    renderPipe(pipe, HIGHLIGHT_COLOR, true);
    if (pipe.toPos === commitPos) {
      cells[pipe.toPos]!.color = HIGHLIGHT_COLOR;
    }
  }

  const commitCell = cells[commitPos]!;
  commitCell.isCommit = true;
  commitCell.isMerge = isMerge;

  const out: GraphCell[] = [];
  for (const cell of cells) {
    const [first, second] = boxDrawingChars(cell.up, cell.down, cell.left, cell.right);
    const firstChar = cell.isCommit ? (cell.isMerge ? MERGE_SYMBOL : COMMIT_SYMBOL) : first;
    const rightColor = cell.rightColor ?? cell.color;
    out.push({ char: firstChar, author: cell.color.author, highlight: cell.color.highlight });
    out.push({ char: second, author: rightColor.author, highlight: rightColor.highlight });
  }
  return out;
}

/** lazygit's 16-case box-drawing table: (up, down, left, right) → two chars. */
function boxDrawingChars(
  up: boolean,
  down: boolean,
  left: boolean,
  right: boolean,
): [string, string] {
  if (up && down) {
    return ["│", right ? "─" : " "];
  }
  if (up && !down) {
    if (left && right) {
      return ["┴", "─"];
    }
    if (left) {
      return ["╯", " "];
    }
    if (right) {
      return ["╰", "─"];
    }
    return ["╵", " "];
  }
  if (!up && down) {
    if (left && right) {
      return ["┬", "─"];
    }
    if (left) {
      return ["╮", " "];
    }
    if (right) {
      return ["╭", "─"];
    }
    return ["╷", " "];
  }
  if (left && right) {
    return ["─", "─"];
  }
  if (left) {
    return ["─", " "];
  }
  if (right) {
    return ["╶", "─"];
  }
  return [" ", " "];
}

/** Adjacent same-colored cells merged into one span (fewer render nodes). */
export interface GraphSpan {
  text: string;
  author: string;
  highlight: boolean;
}

export function mergeGraphRow(row: readonly GraphCell[], maxCells: number): GraphSpan[] {
  const spans: GraphSpan[] = [];
  for (const cell of row.slice(0, Math.max(0, maxCells))) {
    const last = spans[spans.length - 1];
    // Spaces carry no ink — fold them into whatever span is open.
    if (
      last &&
      (cell.char === " " || (last.author === cell.author && last.highlight === cell.highlight))
    ) {
      last.text += cell.char;
    } else {
      spans.push({ text: cell.char, author: cell.author, highlight: cell.highlight });
    }
  }
  return spans;
}

/** Plain-text row (tests and debugging), right-trimmed like lazygit's tests. */
export function graphRowText(row: readonly GraphCell[]): string {
  return row
    .map((cell) => cell.char)
    .join("")
    .replace(/\s+$/, "");
}
