import path from "node:path";
import { useEffect, useRef, useState } from "react";
import type { AppTheme } from "../../hunkdiff/opentui";
import {
  effectiveServerDef,
  getLspClient,
  lspAvailability,
  resolveWorkspaceRoot,
  serverForFile,
  type LspServerDef,
} from "../../lsp/lspClient";
import { mainSelectContentWidth, selectGeometry, selectTargetOf } from "../lib/mainSelectView";
import {
  newSideLines,
  topVisibleNewLine,
  type CodeNavCursor,
  type NewSideLine,
} from "../lib/codeNavView";
import { tokenizeIdentifiers } from "../lib/identifiers";
import type { MainContent } from "./mainContent";
import type { BindingHandlers, ControllerContext } from "./context";

/** One identifier occurrence flattened across the file's new-side lines. */
interface FlatToken {
  line: number;
  start: number;
  end: number;
  text: string;
}

/** Every identifier of a file view in reading order (line, then column). */
function flatTokens(lines: NewSideLine[]): FlatToken[] {
  const tokens: FlatToken[] = [];
  for (const entry of lines) {
    for (const ident of tokenizeIdentifiers(entry.text)) {
      tokens.push({ line: entry.line, start: ident.start, end: ident.end, text: ident.text });
    }
  }
  return tokens;
}

/**
 * The main pane's CODE NAVIGATION: an identifier cursor over a worktree file
 * view (w/W to hop, g to go to definition), no new mode — the file view IS the
 * nav surface (Niko's constraint), so its keys live in the `main` context. The
 * cursor is content-anchored (a new-side file line + RAW UTF-16 offsets), so it
 * survives offscreen scrolling and refreshes; it dismisses silently when its
 * line vanishes. The LSP boundary (src/lsp) resolves definitions; the shell
 * owns the jump stack and the landing view (onDefinition).
 */
export function useCodeNav(
  ctx: ControllerContext,
  deps: {
    content: MainContent;
    scrollTop: () => number;
    paneWidth: () => number;
    wrap: () => boolean;
    diffTheme: () => AppTheme;
    /** False under a rev lens or on a conflicted file — the server analyzes
     *  disk, so a pinned rev / synthetic conflict content computes garbage. */
    eligible: () => boolean;
    /** Repo-relative path of the viewed file, or null when not a file view. */
    viewedPath: () => string | null;
    /** A resolved definition: the shell manages the jump stack + landing. */
    onDefinition: (
      from: { path: string; line: number; character: number },
      to: { absPath: string; line: number; character: number },
    ) => void;
  },
) {
  const [cursor, setCursor] = useState<CodeNavCursor | null>(null);
  // Ref-mirror (useMainSelect's rule): every transition reads the ref and
  // writes it back before setState, so keys coalescing into one tick each see
  // the previous key's result.
  const cursorRef = useRef<CodeNavCursor | null>(null);
  const apply = (next: CodeNavCursor | null) => {
    cursorRef.current = next;
    setCursor(next);
  };
  // A pending landing: placeCursor is called the instant a jump is applied, but
  // a cross-file target's content arrives a render LATER — resolving against
  // the current content would consume the placement against the ORIGIN file
  // (its line numbers exist too) and the content-change dismissal would then
  // wipe it. So the pending placement carries its target path and is only
  // consumed once the mounted content is that file's view (title match — jump
  // views are always worktree "(file)" views).
  const pendingRef = useRef<{ path: string; line: number; character: number } | null>(null);
  // Session-scoped trust for executesCode servers (rust-analyzer): confirmed
  // once, then spawned freely for the rest of the session.
  const trustedRef = useRef<Set<string>>(new Set());

  const { content } = deps;
  const target = selectTargetOf(content);

  const contentKey = `${content.kind}:${content.title}:${
    content.kind === "diff" ? (content.fileView ?? "") : ""
  }`;
  // Content-anchored: any content identity change dismisses the cursor.
  useEffect(() => {
    apply(null);
    // apply is render-stable (setState + ref write).
  }, [contentKey]);

  /** True when the mounted content is `path`'s worktree file view — the only
   *  content a landing may resolve against. */
  const contentIsFileViewOf = (path: string): boolean =>
    content.kind === "diff" && content.fileView !== undefined && content.title === `${path} (file)`;

  const consumePending = () => {
    const pending = pendingRef.current;
    if (!pending || !target || !contentIsFileViewOf(pending.path)) {
      return;
    }
    const placed = tokenAt(newSideLines(target.file), pending.line, pending.character);
    if (placed) {
      pendingRef.current = null;
      apply(placed);
    }
  };

  // Consume a pending landing once its file's content is mounted (same-file
  // placements resolve immediately inside placeCursor; cross-file ones wait
  // here for the rebuild).
  useEffect(() => {
    consumePending();
    // Per content object: a rebuild is the only thing that changes availability.
  }, [content]);

  const geometry = () =>
    target
      ? selectGeometry(
          target.file,
          deps.diffTheme(),
          mainSelectContentWidth(deps.paneWidth()),
          deps.wrap(),
          target.fileViewStyle,
        )
      : null;

  /** The token containing `character` on `line` (or the first at/after it, or
   *  the first on the line); null when the line has no identifiers. */
  function tokenAt(lines: NewSideLine[], line: number, character: number): CodeNavCursor | null {
    const entry = lines.find((candidate) => candidate.line === line);
    if (!entry) {
      return null;
    }
    const idents = tokenizeIdentifiers(entry.text);
    if (idents.length === 0) {
      return null;
    }
    const hit =
      idents.find((ident) => character >= ident.start && character < ident.end) ??
      idents.find((ident) => ident.start >= character) ??
      idents[0]!;
    return { line, start: hit.start, end: hit.end };
  }

  /** Activate on the first identifier of the top visible line (fallback: the
   *  first in the file). Returns false when the view holds no identifiers. */
  const activate = (): boolean => {
    if (!target) {
      return false;
    }
    const lines = newSideLines(target.file);
    const tokens = flatTokens(lines);
    if (tokens.length === 0) {
      ctx.showNotice("no identifiers in view");
      return false;
    }
    const measured = geometry();
    const bodyRow = Math.max(0, deps.scrollTop() - target.offsetRows);
    // The top visible new-side line drives which token the cursor lands on
    // (never token 0 when scrolled mid-file); fallback is the first in the file.
    const topLine = measured ? topVisibleNewLine(measured, bodyRow) : null;
    const first =
      (topLine !== null ? tokens.find((token) => token.line >= topLine) : undefined) ?? tokens[0]!;
    apply({ line: first.line, start: first.start, end: first.end });
    return true;
  };

  /** Hop to the next (or previous) identifier in reading order; activates when
   *  the cursor is inactive. */
  const hop = (direction: 1 | -1) => {
    if (!target || !deps.eligible()) {
      ctx.showNotice("code navigation needs a worktree file view (v)");
      return;
    }
    if (!cursorRef.current) {
      activate();
      return;
    }
    const tokens = flatTokens(newSideLines(target.file));
    if (tokens.length === 0) {
      apply(null);
      return;
    }
    const current = cursorRef.current;
    const index = tokens.findIndex(
      (token) => token.line === current.line && token.start === current.start,
    );
    // A cursor whose token vanished under a refresh: snap to the nearest by
    // position rather than jumping to the ends.
    const from =
      index >= 0
        ? index
        : Math.max(
            0,
            tokens.findIndex(
              (token) =>
                token.line > current.line ||
                (token.line === current.line && token.start >= current.start),
            ),
          );
    const next = Math.max(0, Math.min(tokens.length - 1, from + (index >= 0 ? direction : 0)));
    const token = tokens[next]!;
    apply({ line: token.line, start: token.start, end: token.end });
  };

  const gotoDef = () => {
    if (!target || !deps.eligible()) {
      ctx.showNotice("code navigation needs a worktree file view (v)");
      return;
    }
    const current = cursorRef.current;
    if (!current) {
      ctx.showNotice("press w to pick an identifier first");
      return;
    }
    const relPath = deps.viewedPath();
    if (relPath === null) {
      ctx.showNotice("code navigation needs a worktree file view (v)");
      return;
    }
    const server = serverForFile(relPath);
    if (!server) {
      ctx.showNotice("no language server for this file type");
      return;
    }
    const root = ctx.repo.root;
    const absPath = path.resolve(root, relPath);
    void (async () => {
      const effective = await effectiveServerDef(server);
      if (effective === "feature-off") {
        ctx.showNotice("code navigation disabled (lsp: false)");
        return;
      }
      if (effective === "disabled") {
        ctx.showNotice(`code navigation disabled for ${server.id}`);
        return;
      }
      const availability = lspAvailability(effective);
      if (availability === "disabled (STAGE_NO_LSP)") {
        ctx.showNotice("code navigation disabled (STAGE_NO_LSP)");
        return;
      }
      if (typeof availability === "object") {
        ctx.showNotice(`✗ ${availability.argv0} not found (needed for code navigation)`);
        return;
      }
      if (availability === "broken") {
        ctx.showNotice(`✗ ${effective.command[0]} unavailable`);
        return;
      }
      const proceed = () => {
        trustedRef.current.add(effective.id);
        void resolveDefinition(effective, root, absPath, relPath, current);
      };
      if (effective.executesCode && !trustedRef.current.has(effective.id)) {
        ctx.confirm(
          `Run ${effective.command[0]}?`,
          `${effective.command[0]} executes repository code (build scripts, proc macros) to analyze it.`,
          proceed,
        );
        return;
      }
      proceed();
    })();
  };

  const resolveDefinition = async (
    effective: LspServerDef,
    root: string,
    absPath: string,
    relPath: string,
    fromCursor: CodeNavCursor,
  ) => {
    // A read, not a mutation: a plain notice, NEVER runAction (the mutation
    // queue must not serialize a definition lookup behind a stage/commit).
    ctx.showNotice("resolving definition…");
    const workspaceRoot = resolveWorkspaceRoot(effective, absPath, root);
    const client = await getLspClient(root, effective, workspaceRoot);
    if (!client) {
      ctx.showNotice(`✗ ${effective.command[0]} unavailable`);
      return;
    }
    const result = await client.definition(absPath, fromCursor.line - 1, fromCursor.start);
    // Stale-guard: the user may have moved on (esc, another view, another
    // token) while the request was in flight — drop a result that no longer
    // matches what is on screen.
    if (
      deps.viewedPath() !== relPath ||
      cursorRef.current?.line !== fromCursor.line ||
      cursorRef.current?.start !== fromCursor.start
    ) {
      return;
    }
    if (!result.ok) {
      ctx.showNotice(result.error === "timed out" ? "definition timed out" : "no definition found");
      return;
    }
    const location = result.locations[0];
    if (!location) {
      ctx.showNotice("no definition found");
      return;
    }
    deps.onDefinition(
      { path: relPath, line: fromCursor.line, character: fromCursor.start },
      { absPath: location.path, line: location.line + 1, character: location.character },
    );
  };

  const handlers: BindingHandlers = {
    "main.identNext": () => hop(1),
    "main.identPrev": () => hop(-1),
    "main.gotoDef": () => gotoDef(),
  };

  return {
    cursor,
    handlers,
    /** True while the cursor is active (MainPane gates its highlight on this). */
    isActive: () => cursor !== null,
    /** esc peel step (main.back): dismiss an active cursor, swallowing the key. */
    peel: (): boolean => {
      if (cursorRef.current) {
        apply(null);
        return true;
      }
      return false;
    },
    /** Place the cursor on the token at (line, character) of `path`'s file
     *  view once that content is mounted — the shell calls this after applying
     *  a jump. Same-file placements (content already mounted) resolve
     *  immediately; cross-file ones wait for the rebuild. */
    placeCursor: (path: string, line: number, character: number) => {
      pendingRef.current = { path, line, character };
      consumePending();
    },
    /** Drop the cursor (the shell's invalidation on navigating away). */
    dismiss: () => apply(null),
  };
}
