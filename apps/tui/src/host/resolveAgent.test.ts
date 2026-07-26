import { describe, expect, test } from "bun:test";
import { resolveAgents, type AgentRow, type HostSelf } from "./resolveAgent";

const SELF: HostSelf = { paneId: "w7A:p1", tabId: "w7A:t1", workspaceId: "w7A" };

/** An agent.list row; the id encodes its pane so assertions can name it. */
function row(paneId: string, tabId: string, workspaceId: string, agent = "claude"): AgentRow {
  return { paneId, tabId, workspaceId, agent, status: "idle" };
}

describe("resolveAgents", () => {
  test("drops our own pane — stage inherits HERDR_PANE_ID from the agent it launched in", () => {
    const mine = row(SELF.paneId, SELF.tabId, SELF.workspaceId);
    const other = row("w7A:p2", "w7A:t1", "w7A");
    expect(resolveAgents([mine, other], SELF)).toEqual({ kind: "one", agent: other });
  });

  test("only-row-is-self resolves to none, never to ourselves", () => {
    expect(resolveAgents([row(SELF.paneId, SELF.tabId, SELF.workspaceId)], SELF)).toEqual({
      kind: "none",
    });
  });

  test("never offers an agent in another workspace", () => {
    const foreign = row("w7B:p1", "w7B:t1", "w7B", "grok");
    expect(resolveAgents([foreign], SELF)).toEqual({ kind: "none" });
    const mate = row("w7A:p2", "w7A:t9", "w7A");
    // Two candidates on paper, one after workspace scoping — so it is not
    // ambiguous and no picker appears.
    expect(resolveAgents([foreign, mate], SELF)).toEqual({ kind: "one", agent: mate });
  });

  test("the sole agent in our tab wins even when the workspace holds others", () => {
    const beside = row("w7A:p2", SELF.tabId, "w7A");
    const elsewhere = row("w7A:p9", "w7A:t2", "w7A", "grok");
    expect(resolveAgents([elsewhere, beside], SELF)).toEqual({ kind: "one", agent: beside });
  });

  test("the sole agent in the workspace wins when nothing is in our tab", () => {
    const elsewhere = row("w7A:p9", "w7A:t2", "w7A");
    expect(resolveAgents([elsewhere], SELF)).toEqual({ kind: "one", agent: elsewhere });
  });

  test("two in the workspace is ambiguous — several, in agent.list order", () => {
    const first = row("w7A:p8", "w7A:t2", "w7A");
    const second = row("w7A:p9", "w7A:t3", "w7A", "grok");
    expect(resolveAgents([first, second], SELF)).toEqual({
      kind: "several",
      agents: [first, second],
    });
  });

  test("tab narrowing only fires when it yields exactly ONE", () => {
    // Two agents beside us are as ambiguous as two anywhere: the picker gets
    // all three candidates, not just the tab's pair.
    const tabA = row("w7A:p2", SELF.tabId, "w7A");
    const tabB = row("w7A:p3", SELF.tabId, "w7A", "grok");
    const elsewhere = row("w7A:p9", "w7A:t2", "w7A", "codex");
    expect(resolveAgents([tabA, tabB, elsewhere], SELF)).toEqual({
      kind: "several",
      agents: [tabA, tabB, elsewhere],
    });
  });

  test("an empty list is none", () => {
    expect(resolveAgents([], SELF)).toEqual({ kind: "none" });
  });

  test("under cmux's mapping the TAB TIER is unreachable, so a sibling never auto-wins", () => {
    // src/host/cmux.ts sets tabId := the surface's own id, which makes rule 3
    // structurally dead — and that is the decision, not an oversight. cmux's
    // analogue of a herdr tab is the PANE, but surfaces inside a pane are
    // STACKED TABS: one visible, the rest hidden. Mapping the tier onto pane_id
    // would let a HIDDEN background agent in our own pane beat the visible one
    // next door, silently, because the rule short-circuits.
    //
    // This case pins the RESOLVER's half — id-agnostic rows, so it can only show
    // that self-id tabIds leave the tier dead. That cmux actually produces them
    // is cmux.test.ts's job ("a HIDDEN agent stacked in our own pane…"), whose
    // fixtures carry the pane ids the wrong mapping would reach for.
    const cmuxSelf: HostSelf = { paneId: "s-self", tabId: "s-self", workspaceId: "ws" };
    const sibling = row("s-hidden", "s-hidden", "ws");
    const elsewhere = row("s-visible", "s-visible", "ws", "codex");
    expect(resolveAgents([sibling, elsewhere], cmuxSelf)).toEqual({
      kind: "several",
      agents: [sibling, elsewhere],
    });
  });
});
