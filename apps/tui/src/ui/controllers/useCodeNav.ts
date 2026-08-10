import path from "node:path";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AppTheme, InlineNotesByFile } from "../../hunkdiff/opentui";
import {
  activeClientForFile,
  candidateCommands,
  diagnosticsFor,
  getLspClient,
  lspAvailability,
  onDiagnostics,
  resolveEffectiveServer,
  resolveWorkspaceRoot,
  type LspDiagnostic,
  type LspServerDef,
} from "../../lsp/lspClient";
import { grantTrust, isTrusted } from "../../lsp/trust";
import { readWorktreeFile } from "../../core/blob";
import { hoverLines } from "../lib/hoverText";
import {
  mainSelectContentWidth,
  navTargetOf,
  selectableRowForLine,
  selectGeometry,
} from "../lib/mainSelectView";
import {
  fileTokens,
  newSideLines,
  topVisibleNewLine,
  type CodeNavCursor,
  type NewSideLine,
} from "../lib/codeNavView";
import { rawOffsetToRendered, tokenizeIdentifiers } from "../lib/identifiers";
import { symbolKindLabel } from "../lib/symbolKind";
import type { MainContent, RefHit } from "./mainContent";
import type { BindingHandlers, ControllerContext } from "./context";

/** What the main pane's info strip shows: an explicit hover result, or the
 *  diagnostic sitting under the identifier cursor. */
export interface CodeNavInfo {
  lines: string[];
  tone: "hover" | "error" | "warning";
}

/** Severity 3 (information) and 4 (hint) are deliberately dropped: the probe
 *  showed "declared but never read" arriving as a hint, and underlining every
 *  unused variable is noise. A future config flag can open this. */
function paintableDiagnostics(list: readonly LspDiagnostic[]): LspDiagnostic[] {
  return list.filter((diagnostic) => diagnostic.severity === 1 || diagnostic.severity === 2);
}

/** One shared identity for "no diagnostics" so a file-switch that lands on an
 *  undiagnosed file (the common no-LSP case) keeps the same array reference and
 *  React's Object.is bail skips the extra render pass. */
const NO_DIAGNOSTICS: LspDiagnostic[] = [];

/**
 * The main pane's CODE NAVIGATION: an identifier cursor over a worktree file
 * view (w/W to hop, g to go to definition, s to jump to a symbol, K to hover),
 * no new mode — the file view IS the nav surface (Niko's constraint), so its
 * keys live in the `main` context. The
 * cursor is content-anchored (a new-side file line + RAW UTF-16 offsets), so it
 * survives offscreen scrolling and refreshes; it dismisses silently when its
 * line vanishes. The LSP boundary (src/lsp) resolves definitions, hovers, and
 * pushes diagnostics; the shell owns the jump stacks and the landing view
 * (onDefinition).
 */
export function useCodeNav(
  ctx: ControllerContext,
  deps: {
    content: MainContent;
    scrollTop: () => number;
    /** The main scrollbox's visible height in rows — used to tell whether the
     *  cursor has scrolled off-screen (w then re-anchors to the viewport rather
     *  than hopping an invisible cursor). */
    viewportHeight: () => number;
    paneWidth: () => number;
    wrap: () => boolean;
    diffTheme: () => AppTheme;
    /** The pane's RESOLVED layout ("auto" already decided). A compact diff
     *  honors it, so measuring stack under a split render would address rows
     *  the reader is not looking at (split pairs a deletion with an addition on
     *  one row; stack sequences them). File views are exempt — MainPane renders
     *  those stacked under any setting. */
    diffLayout: () => "split" | "stack";
    /** The inline review cards the pane is currently rendering — they are ROWS,
     *  so the measured geometry must include them or every lookup below a card
     *  lands one card-height off. */
    notes: () => InlineNotesByFile | undefined;
    /** False under a rev lens or on a conflicted file — the server analyzes
     *  disk, so a pinned rev / synthetic conflict content computes garbage. */
    eligible: () => boolean;
    /** Repo-relative path of the viewed file, or null when not a file view. */
    viewedPath: () => string | null;
    /** The options-tab "Code nav" toggle (session value): a false short-circuits
     *  g/s before any spawn with the "(settings)" notice. */
    codeNavEnabled: () => boolean;
    /** True when a modal owns the keyboard: an async symbol result arriving
     *  while a modal is open is dropped rather than clobbering it (A4). */
    modalOpen: () => boolean;
    /** The repo's debounced refresh counter. A watcher-driven refresh rebuilds
     *  the viewed file's content without changing its content key (the title is
     *  the same), so this is what re-triggers the didChange resync below —
     *  otherwise a file edited on disk keeps the server pinned to its
     *  didOpen-time text and the squiggles drift. */
    refreshSignal: () => number;
    /** A resolved definition (or same-file symbol jump): the shell manages the
     *  jump stack + landing. */
    onDefinition: (
      from: { path: string; line: number; character: number },
      to: { absPath: string; line: number; character: number },
    ) => void;
    /** Hand the grouped reference hits to the shell (it sets refsView + places
     *  the cursor on hit 0). `from` is the launch position captured while the
     *  identifier cursor is still LIVE (A1) — the cursor is dismissed the instant
     *  the references pane mounts, so it cannot be read at pick time. */
    onReferences: (
      symbol: string,
      hits: RefHit[],
      from: { path: string; line: number; character: number },
    ) => void;
  },
) {
  const [cursor, setCursor] = useState<CodeNavCursor | null>(null);
  // Ref-mirror (useMainSelect's rule): every transition reads the ref and
  // writes it back before setState, so keys coalescing into one tick each see
  // the previous key's result.
  const cursorRef = useRef<CodeNavCursor | null>(null);
  // The hover strip's lines. Ref-mirrored for the same reason (esc peels it
  // before the cursor, and both can be pressed within one tick).
  const [hover, setHover] = useState<string[] | null>(null);
  const hoverRef = useRef<string[] | null>(null);
  const applyHover = (next: string[] | null) => {
    hoverRef.current = next;
    setHover(next);
  };
  const apply = (next: CodeNavCursor | null) => {
    cursorRef.current = next;
    setCursor(next);
    // A signature under a MOVED cursor is a lie: any cursor transition (w/W, a
    // landing, a dismissal) drops the hover strip.
    applyHover(null);
  };
  // A pending landing: placeCursor is called the instant a jump is applied, but
  // a cross-file target's content arrives a render LATER — resolving against
  // the current content would consume the placement against the ORIGIN file
  // (its line numbers exist too) and the content-change dismissal would then
  // wipe it. So the pending placement carries its target path and is only
  // consumed once the mounted content is that file's view (title match — jump
  // views are always worktree "(file)" views).
  const pendingRef = useRef<{ path: string; line: number; character: number } | null>(null);
  // Session read-through cache over the persisted trust store (src/lsp/trust):
  // an executesCode server confirmed once is spawned freely the rest of the
  // session, and the grant is persisted so future sessions skip the prompt too.
  const trustedRef = useRef<Set<string>>(new Set());

  const { content } = deps;
  // navTargetOf (NOT the shared selectTargetOf): code-nav also operates on a
  // single-section, single-file COMPACT diff (fileView undefined). selectTargetOf
  // stays file-view-only so mouse-copy + select mode never reroute onto compact
  // diffs (A6). For file views the two resolvers return identical targets.
  const target = navTargetOf(content);

  const contentKey = `${content.kind}:${content.title}:${
    content.kind === "diff" ? (content.fileView ?? "") : ""
  }`;
  // Content-anchored: any content identity change dismisses the cursor.
  useEffect(() => {
    apply(null);
    // apply is render-stable (setState + ref write).
  }, [contentKey]);

  // ── diagnostics ─────────────────────────────────────────────────────────────
  //
  // Servers push publishDiagnostics UNSOLICITED, roughly half a second after a
  // didOpen, from a client that did not exist when this controller mounted. So
  // the subscription is to the module-level bus (which fans in from every
  // client and replays the stored last push on subscribe), and the handler
  // reads the viewed path through a REF — a long-lived subscription must never
  // close over a render value (the ignoredGateRef idiom).
  const relViewed = deps.viewedPath();
  const absViewed = relViewed === null ? null : path.resolve(ctx.repo.root, relViewed);
  const absViewedRef = useRef<string | null>(absViewed);
  absViewedRef.current = absViewed;
  const [diagnostics, setDiagnostics] = useState<LspDiagnostic[]>([]);
  useEffect(() => {
    let disposed = false;
    const unsubscribe = onDiagnostics((absPath, list) => {
      // Drop a push for any other file BEFORE touching state; the disposed
      // re-check covers a push landing between unsubscribe and teardown.
      if (disposed || absPath !== absViewedRef.current) {
        return;
      }
      setDiagnostics(paintableDiagnostics(list));
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
    // One subscription for the controller's life: the bus is client-agnostic.
  }, []);
  // Switching files reads what the bus already stored for the new one (the
  // subscription above only delivers FUTURE pushes). paintableDiagnostics and
  // diagnosticsFor both allocate a fresh array, so an empty→empty switch (the
  // no-LSP norm) would otherwise force a second render pass whose new array
  // identity defeats MainPane's memo; keep the reference stable in that case.
  useEffect(() => {
    const next = absViewed ? paintableDiagnostics(diagnosticsFor(absViewed)) : NO_DIAGNOSTICS;
    setDiagnostics((prev) => (prev.length === 0 && next.length === 0 ? prev : next));
  }, [absViewed, contentKey]);
  // The opt-in's middle path: opening (or, on a refresh, RE-syncing) an eligible
  // file view on an ALREADY RUNNING server starts its diagnostics for that file.
  // Never spawns and never reads config, so a cold repo stays silent until the
  // first g/s/K — merely viewing a file must not start a language server. Gated
  // on the code-nav toggle so a disabled session opens nothing (and a cold repo
  // pays no resolution walk — activeClientForFile short-circuits on zero
  // clients). refreshSignal re-runs it so a disk edit resyncs the open document.
  useEffect(() => {
    if (absViewed === null || !target || !deps.eligible() || !deps.codeNavEnabled()) {
      return;
    }
    void activeClientForFile(absViewed, ctx.repo.root)?.openIfActive(absViewed);
  }, [absViewed, contentKey, deps.refreshSignal()]);

  /** True when the mounted content is `path`'s nav surface — either its worktree
   *  file view (title `${path} (file)`) OR its single-file COMPACT diff (fileView
   *  undefined, titled the bare path). Both are the content a landing may resolve
   *  against; a same-file jump launched FROM a compact diff lands on the compact
   *  diff it started on, so restricting this to file views alone would silently
   *  drop the placement (the cursor never moves while the notice claims a jump). */
  const contentIsFileViewOf = (path: string): boolean => {
    if (content.kind !== "diff") {
      return false;
    }
    return content.fileView !== undefined
      ? content.title === `${path} (file)`
      : content.title === path;
  };

  const consumePending = () => {
    const pending = pendingRef.current;
    if (!pending || !target || !contentIsFileViewOf(pending.path)) {
      return;
    }
    // The target file's view is mounted: this is the pending's ONLY landing
    // opportunity. Consume it either way — place the cursor when a token is on
    // the line, else clear the pending and dismiss silently (A6b). A pending
    // must never outlive its landing and resurrect a cursor on a later remount.
    const placed = tokenAt(newSideLines(target.file), pending.line, pending.character);
    pendingRef.current = null;
    apply(placed);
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
          // Cards are rows: activate()'s top-visible-line and the scroll-follow
          // both address indexes that shift by every card above them.
          deps.notes(),
          // MainPane's own rule (effectiveLayout): a file view renders stacked
          // whatever the setting says, so only a compact diff follows it.
          target.fileViewStyle === undefined ? deps.diffLayout() : "stack",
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
    const tokens = fileTokens(target.file);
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

  /** Is `line` inside the visible viewport? Used so w re-anchors instead of
   *  stepping a cursor the user scrolled out of sight. A null geometry (not yet
   *  measured) counts as on-screen so movement falls back to a plain hop. */
  const cursorOnScreen = (line: number): boolean => {
    if (!target) {
      return true;
    }
    const measured = geometry();
    if (!measured) {
      return true;
    }
    const row = selectableRowForLine(measured, line);
    const bounds = row >= 0 ? measured.rowBounds[row] : undefined;
    if (!bounds) {
      return false;
    }
    const bodyTop = deps.scrollTop() - target.offsetRows;
    return bounds.top + bounds.height > bodyTop && bounds.top < bodyTop + deps.viewportHeight();
  };

  /** Hop to the next (or previous) identifier in reading order; activates when
   *  the cursor is inactive OR has been scrolled off-screen (re-anchoring to the
   *  top visible line rather than stepping a cursor the user can't see). */
  const hop = (direction: 1 | -1) => {
    if (!target || !deps.eligible()) {
      ctx.showNotice("code navigation needs a worktree file view (v)");
      return;
    }
    if (!cursorRef.current || !cursorOnScreen(cursorRef.current.line)) {
      activate();
      return;
    }
    const tokens = fileTokens(target.file);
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

  /**
   * Resolve the effective, available, trusted server for the viewed file, then
   * hand it to `onReady`. Shared by g and s: the session short-circuit, server
   * resolution and config (both via resolveEffectiveServer), the availability
   * notices, and the executesCode trust gate all live here once. The FROM path
   * (absPath computed BEFORE resolution — resolution needs it, A5) and
   * workspace root threading are the caller's job via onReady.
   */
  const withServer = (
    relPath: string,
    onReady: (effective: LspServerDef, root: string, absPath: string) => void,
  ) => {
    // Session-level short-circuit: the toggle is off, so notice immediately —
    // even before any spawn — while the lazy config read stays the spawn
    // layer's source of truth (headless/test paths).
    if (!deps.codeNavEnabled()) {
      ctx.showNotice("code navigation disabled (settings)");
      return;
    }
    const root = ctx.repo.root;
    const absPath = path.resolve(root, relPath);
    void (async () => {
      const resolved = await resolveEffectiveServer(absPath, root);
      if (resolved === "no-server") {
        ctx.showNotice("no language server for this file type");
        return;
      }
      if (resolved === "feature-off") {
        ctx.showNotice("code navigation disabled (lsp: false)");
        return;
      }
      if (resolved === "feature-off-settings") {
        ctx.showNotice("code navigation disabled (settings)");
        return;
      }
      if (resolved.kind === "disabled") {
        ctx.showNotice(`code navigation disabled for ${resolved.def.id}`);
        return;
      }
      const effective = resolved.def;
      // Scoped to THIS file's workspace: in a monorepo one package's crash must
      // not notice out navigation in its siblings, which each run their own
      // client. The same root is recomputed downstream for the spawn.
      const availability = lspAvailability(
        effective,
        resolveWorkspaceRoot(effective, absPath, root),
      );
      if (availability === "disabled (STAGE_NO_LSP)") {
        ctx.showNotice("code navigation disabled (STAGE_NO_LSP)");
        return;
      }
      if (typeof availability === "object") {
        // Every candidate, not just the one resolution settled on: with two
        // servers per language, naming one is arbitrary advice.
        const wanted = candidateCommands(effective).join(", ");
        ctx.showNotice(`✗ ${wanted} not found (needed for code navigation)`);
        return;
      }
      if (availability === "broken") {
        ctx.showNotice(`✗ ${effective.command[0]} unavailable`);
        return;
      }
      const proceed = () => {
        // The session Set is a read-through cache over the persisted store;
        // grantTrust is best-effort (session-only on a write failure).
        trustedRef.current.add(effective.id);
        grantTrust(root, effective.id);
        onReady(effective, root, absPath);
      };
      // Session Set FIRST so a granted server skips the sync fs read for the
      // rest of the session (A11); the persisted grant makes trust sticky across
      // sessions (editor workspace-trust).
      if (
        effective.executesCode &&
        !trustedRef.current.has(effective.id) &&
        !isTrusted(root, effective.id)
      ) {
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
    withServer(relPath, (effective, root, absPath) => {
      void resolveDefinition(effective, root, absPath, relPath, current);
    });
  };

  /** Jump to a document symbol via the typeahead picker. No active cursor
   *  required (unlike g) — symbols are file-wide. The landing is always
   *  same-file, so it routes through onDefinition (to.absPath = the viewed
   *  file) to reuse the stack-push + placeCursor + notice path. */
  const symbols = () => {
    if (!target || !deps.eligible()) {
      ctx.showNotice("code navigation needs a worktree file view (v)");
      return;
    }
    const relPath = deps.viewedPath();
    if (relPath === null) {
      ctx.showNotice("code navigation needs a worktree file view (v)");
      return;
    }
    withServer(relPath, (effective, root, absPath) => {
      void resolveSymbols(effective, root, absPath, relPath);
    });
  };

  /** Hover the identifier under the cursor. Like g it needs an active cursor
   *  (the position IS the question); the answer lands in the info strip. */
  const hoverAt = () => {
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
    withServer(relPath, (effective, root, absPath) => {
      void resolveHover(effective, root, absPath, relPath, current);
    });
  };

  /** Find references to the identifier under the cursor and open the results
   *  pane. Needs an active cursor (the position IS the query). The launch FROM
   *  (viewed path + LIVE cursor) is captured HERE, while the cursor is still
   *  live — the pane mounts as content kind "references", whose content-key
   *  change dismisses the cursor before pick time (A1). */
  const references = () => {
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
    const from = { path: relPath, line: current.line, character: current.start };
    const entry = newSideLines(target.file).find((line) => line.line === current.line);
    const symbol = entry ? entry.text.slice(current.start, current.end) : "";
    withServer(relPath, (effective, root, absPath) => {
      void resolveReferences(effective, root, absPath, relPath, current, from, symbol);
    });
  };

  const resolveReferences = async (
    effective: LspServerDef,
    root: string,
    absPath: string,
    relPath: string,
    fromCursor: CodeNavCursor,
    from: { path: string; line: number; character: number },
    symbol: string,
  ) => {
    // A read, not a mutation: a plain notice, never runAction.
    ctx.showNotice("finding references…");
    const workspaceRoot = resolveWorkspaceRoot(effective, absPath, root);
    const client = await getLspClient(root, effective, workspaceRoot);
    if (!client) {
      ctx.showNotice(`✗ ${effective.command[0]} unavailable`);
      return;
    }
    const result = await client.references(absPath, fromCursor.line - 1, fromCursor.start);
    // Stale-guard: the viewed file changed, the cursor moved, or a modal opened
    // while the request was in flight — drop a result that no longer matches.
    if (
      deps.viewedPath() !== relPath ||
      deps.modalOpen() ||
      cursorRef.current?.line !== fromCursor.line ||
      cursorRef.current?.start !== fromCursor.start
    ) {
      return;
    }
    if (!result.ok) {
      ctx.showNotice(result.error === "timed out" ? "references timed out" : "no references");
      return;
    }
    // Read each distinct file's lines once (batched), cap at 500 hits, skip
    // files outside the repo root (readWorktreeFile is root-relative).
    const linesByPath = new Map<string, string[]>();
    const hits: RefHit[] = [];
    for (const location of result.locations.slice(0, 500)) {
      const rel = path.relative(root, location.path);
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
        continue;
      }
      const relNorm = rel.split(path.sep).join("/");
      let lines = linesByPath.get(relNorm);
      if (!lines) {
        const read = await readWorktreeFile(root, relNorm);
        lines = read.kind === "text" ? read.text.split("\n") : [];
        linesByPath.set(relNorm, lines);
      }
      hits.push({
        path: relNorm,
        line: location.line + 1,
        character: location.character,
        text: lines[location.line] ?? "",
      });
    }
    if (hits.length === 0) {
      ctx.showNotice("no references");
      return;
    }
    // Group by file, in path then line order: ReferencesPane builds file-header
    // groups by comparing each hit to the PREVIOUS one, so an unsorted result
    // (the LSP spec does not promise a per-file order) would fragment a file
    // into repeated headers. Sorting here keeps the pane's sequential grouping
    // correct and the list readable.
    hits.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));
    deps.onReferences(symbol, hits, from);
  };

  const resolveHover = async (
    effective: LspServerDef,
    root: string,
    absPath: string,
    relPath: string,
    fromCursor: CodeNavCursor,
  ) => {
    // A read, not a mutation: a plain notice, never runAction.
    ctx.showNotice("resolving hover…");
    const workspaceRoot = resolveWorkspaceRoot(effective, absPath, root);
    const client = await getLspClient(root, effective, workspaceRoot);
    if (!client) {
      ctx.showNotice(`✗ ${effective.command[0]} unavailable`);
      return;
    }
    const result = await client.hover(absPath, fromCursor.line - 1, fromCursor.start);
    // Stale-guard (the resolveDefinition precedent): the viewed file or the
    // cursor moved while the request was in flight — a signature under a
    // different token is worse than none.
    if (
      deps.viewedPath() !== relPath ||
      cursorRef.current?.line !== fromCursor.line ||
      cursorRef.current?.start !== fromCursor.start
    ) {
      return;
    }
    if (!result.ok) {
      ctx.showNotice(result.error === "timed out" ? "hover timed out" : "no hover info");
      return;
    }
    const lines = hoverLines(result.contents);
    if (lines.length === 0) {
      ctx.showNotice("no hover info");
      return;
    }
    // The signature is the answer, and it lands in the info strip. Leaving
    // "resolving hover…" under it claims the work is still running for the rest
    // of the notice timeout — measured at 3s with the answer already on screen.
    ctx.clearNotice();
    applyHover(lines);
  };

  /** The jump FROM for a symbol landing: the active cursor, else the first
   *  TOKEN-BEARING new-side line at/after the top visible line (A6a — a bare
   *  top line may have no identifier to restore onto), else the first line. */
  const symbolFrom = (relPath: string): { path: string; line: number; character: number } => {
    const current = cursorRef.current;
    if (current) {
      return { path: relPath, line: current.line, character: current.start };
    }
    if (!target) {
      return { path: relPath, line: 1, character: 0 };
    }
    const tokens = fileTokens(target.file);
    const measured = geometry();
    const bodyRow = Math.max(0, deps.scrollTop() - target.offsetRows);
    const topLine = measured ? topVisibleNewLine(measured, bodyRow) : null;
    const first =
      (topLine !== null ? tokens.find((token) => token.line >= topLine) : undefined) ?? tokens[0];
    if (first) {
      return { path: relPath, line: first.line, character: first.start };
    }
    return { path: relPath, line: newSideLines(target.file)[0]?.line ?? 1, character: 0 };
  };

  const resolveSymbols = async (
    effective: LspServerDef,
    root: string,
    absPath: string,
    relPath: string,
  ) => {
    // A read, not a mutation (the definition precedent): a plain notice, never
    // runAction.
    ctx.showNotice("resolving symbols…");
    const workspaceRoot = resolveWorkspaceRoot(effective, absPath, root);
    const client = await getLspClient(root, effective, workspaceRoot);
    if (!client) {
      ctx.showNotice(`✗ ${effective.command[0]} unavailable`);
      return;
    }
    const result = await client.documentSymbol(absPath);
    // Stale-guard: the viewed file changed, OR a modal opened while the request
    // was in flight (A4) — dropping the result rather than clobbering the modal.
    if (deps.viewedPath() !== relPath || deps.modalOpen()) {
      return;
    }
    if (!result.ok) {
      ctx.showNotice(result.error === "timed out" ? "symbols timed out" : "no symbols in view");
      return;
    }
    if (result.symbols.length === 0) {
      ctx.showNotice("no symbols in view");
      return;
    }
    // Cap the corpus (usePathFilter's SUGGESTION_CAP precedent; the typeahead
    // windows to 8 visible rows regardless).
    const positions = new Map<string, { line: number; character: number }>();
    const suggestions: string[] = [];
    for (const symbol of result.symbols.slice(0, 500)) {
      // 0-based from the server → 1-based line for display and the placeCursor
      // layer; depth renders as two leading spaces per level (a hierarchy cue
      // the string-only modal survives); the line disambiguates duplicate names.
      const line = symbol.line + 1;
      const label = `${"  ".repeat(symbol.depth)}${symbol.name} · ${symbolKindLabel(symbol.kind)} · ${line}`;
      // First writer wins on a collision so the map key matches the FIRST
      // suggestion the filter would surface.
      if (!positions.has(label)) {
        suggestions.push(label);
        positions.set(label, { line, character: symbol.character });
      }
    }
    ctx.openModal({
      kind: "typeahead",
      title: `Symbols in ${relPath}`,
      placeholder: "symbol name or kind",
      suggestions,
      // A picker, not a prompt: the symbol list IS the choice, so ↑↓ + Enter
      // jumps without typing anything (a jump is cheap and ctrl+o undoes it —
      // unlike checkout-by-name, where a bare Enter must stay inert).
      picker: true,
      onSubmit: (value) => {
        ctx.closeModal();
        const pos = positions.get(value);
        if (!pos) {
          ctx.showNotice("no matching symbol");
          return;
        }
        deps.onDefinition(symbolFrom(relPath), {
          absPath,
          line: pos.line,
          character: pos.character,
        });
      },
    });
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
    "main.symbols": () => symbols(),
    "main.hover": () => hoverAt(),
    "main.references": () => references(),
  };

  // The info strip's content: an explicit hover WINS while it is showing (the
  // user asked for it), else the worst diagnostic on the cursor's own line —
  // the squiggle marks it, the strip reads it, and no key is needed. Memoized
  // so its object identity is stable while the content is unchanged: MainPane
  // is memo'd, and a fresh literal every render would re-render the pane (the
  // app's most expensive subtree) on every keystroke while the strip shows.
  const info: CodeNavInfo | null = useMemo(() => {
    if (hover) {
      return { lines: hover, tone: "hover" };
    }
    const cursorDiagnostic = cursor
      ? diagnostics
          .filter((entry) => entry.line + 1 === cursor.line)
          .sort((a, b) => a.severity - b.severity)[0]
      : undefined;
    if (!cursorDiagnostic) {
      return null;
    }
    return {
      lines: [`${cursorDiagnostic.severity === 1 ? "✗ " : "! "}${cursorDiagnostic.message}`],
      tone: cursorDiagnostic.severity === 1 ? "error" : "warning",
    };
  }, [hover, cursor, diagnostics]);

  return {
    cursor,
    handlers,
    /** The info strip's content (hover result or cursor-line diagnostic). */
    info,
    /** The viewed file's paintable diagnostics (severity 1–2), for MainPane's
     *  underline marks. */
    diagnostics,
    /** True while the cursor is active (MainPane gates its highlight on this). */
    isActive: () => cursor !== null,
    /** The LIVE cursor (never the render value): keys batch into one tick, so
     *  the shell's jump-stack entries must read the ref (A7). */
    currentCursor: () => cursorRef.current,
    /** Where a jump stack should record "here": the live cursor, else the
     *  first token-bearing visible line — never null, so tab/ctrl+o always
     *  have somewhere to come back to. */
    currentPosition: (relPath: string) => symbolFrom(relPath),
    /** esc peel step (main.back): the hover strip first, then an active cursor.
     *  A diagnostic-derived strip is NOT peeled — it belongs to the cursor. */
    peel: (): boolean => {
      if (hoverRef.current) {
        applyHover(null);
        return true;
      }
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
    /** Place the cursor from a CLICK: MainPane resolves the click to a new-side
     *  file `line` and a RENDERED-text column; this maps that column back to a
     *  raw identifier by tokenizing the raw line and testing each identifier's
     *  rendered span for containment (there is no inverse offset fn, and the
     *  forward map is exact through tab expansion). A click off any identifier
     *  is a silent no-op — a stray click must not move the cursor. Ineligible
     *  views and open modals are refused (a click must not act where w can't). */
    placeCursorAtRendered: (line: number, renderedColumn: number) => {
      if (!target || !deps.eligible() || deps.modalOpen()) {
        return;
      }
      const entry = newSideLines(target.file).find((candidate) => candidate.line === line);
      if (!entry) {
        return;
      }
      const idents = tokenizeIdentifiers(entry.text);
      const containing = idents.find(
        (ident) =>
          renderedColumn >= rawOffsetToRendered(entry.text, ident.start) &&
          renderedColumn < rawOffsetToRendered(entry.text, ident.end),
      );
      const hit =
        containing ??
        idents.find((ident) => rawOffsetToRendered(entry.text, ident.start) >= renderedColumn);
      if (!hit) {
        return;
      }
      apply({ line, start: hit.start, end: hit.end });
    },
  };
}
