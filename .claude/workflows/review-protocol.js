// Review protocol: four Opus lenses over the working diff, each verified by
// its own agent, survivors fixed. Assumes the work is already built and
// green — a separate build workflow owns that.
//
// EVERY survivor is fixed, LOWs included — severity orders the queue, it does
// not gate it. The filter that used to park LOWs was dropped: it made the
// verifier's severity call a scheduling decision, so a defect scored LOW but
// genuinely user-visible got recorded and shipped. Declining a fix is still
// possible, but as the fix agent's own per-finding judgment (gate.skipped).
//
//   Workflow({ name: 'review-protocol',
//              args: { designDoc: 'path/to/design.md', feature: 'reflog-tab',
//                      worktree: '/abs/path', openConcerns: '...',
//                      skip: ['perf'] } })
//
// worktree defaults to the session cwd. openConcerns is whatever the
// builder was unsure about; reviewers get it as leads.

export const meta = {
  name: "review-protocol",
  description: "Four-lens Opus review of the working diff → per-lens verification → fix",
  whenToUse: "After a feature is built, tested and green. Pass { designDoc, feature }.",
  phases: [
    { title: "Review", detail: "correctness, tests, regression, performance", model: "opus" },
    { title: "Verify", detail: "one verifier per reviewer", model: "sonnet" },
    { title: "Fix", detail: "apply every verified finding, re-run the suite", model: "opus" },
  ],
};

// skip: lens keys the orchestrator judged inapplicable at design time.
// Only non-`always` lenses can actually be skipped.
// args arrives as a STRING when the workflow is driven through the
// /review-protocol skill path (skill args are always text) — parse it
// rather than destructuring undefined out of a string.
const input = typeof args === "string" ? JSON.parse(args) : (args ?? {});
const { designDoc, feature, worktree, openConcerns = "", skip = [] } = input;
// Fail loud before spawning reviewers: interpolating undefined into four
// Opus prompts ("the design at undefined") wastes the whole Review phase.
if (!designDoc) throw new Error("review-protocol: args.designDoc is required");

// ---------------------------------------------------------------- schemas

const FINDINGS = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { enum: ["HIGH", "MED", "LOW"] },
          file: { type: "string" },
          line: { type: "number" },
          claim: { type: "string" },
          failureScenario: { type: "string" },
        },
        required: ["severity", "file", "claim", "failureScenario"],
      },
    },
  },
  required: ["findings"],
};

const VERDICTS = {
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          refuted: { type: "boolean" },
          why: { type: "string" },
          severity: {
            enum: ["HIGH", "MED", "LOW"],
            description: "corrected severity — omit to keep the reviewer's",
          },
          duplicateOf: {
            type: "string",
            description: "id of another finding in this batch that is the same defect, if any",
          },
        },
        required: ["id", "refuted", "why"],
      },
    },
  },
  required: ["verdicts"],
};

const FIX = {
  type: "object",
  properties: {
    green: { type: "boolean" },
    output: { type: "string", description: "final lines of `bun run test`, verbatim" },
    applied: { type: "array", items: { type: "string" } },
    skipped: {
      type: "array",
      items: { type: "string" },
      description: "findings judged wrong, with reasons",
    },
  },
  required: ["green", "output", "applied", "skipped"],
};

const at = worktree ? `Work in ${worktree} (cd there first). ` : "";
const leads = openConcerns
  ? `\n     The builder flagged these open concerns — treat them as leads, not
     as absolution: ${openConcerns}`
  : "";

// ----------------------------------------------------------------- review

// Fixed dimensions rather than an agent picking them: scoping this diff is
// a judgment the reviewer is better placed to make than anything upstream
// of it, and a named suspicion narrows a reviewer to confirming or denying
// it. `always` lenses apply to every change and cannot be skipped — only a
// lens whose relevance is knowable at design time is optional.
const ALL_LENSES = [
  {
    key: "correctness",
    always: true,
    prompt:
      'CORRECTNESS. Read CLAUDE.md first — "Invariants that span files" is binding and you are responsible for every invariant that applies to this diff, so work out which do. Then read the design at ' +
      designDoc +
      " and check the code against what it promised, including anything the design left open that the diff silently resolved.",
  },
  {
    key: "tests",
    always: true,
    prompt:
      "TEST ADEQUACY. The build agent wrote its own tests AND self-reported the gate, so verify both. Re-run `bun run lint` and `bun run test` yourself and say whether they are actually green. Then: does each new test fail without the change? Which behavior the design specifies has NO test? Read test/harness.tsx and an existing flows file first — a test that passes for the wrong reason is worse than a missing one.",
  },
  {
    key: "regress",
    always: true,
    prompt:
      "REGRESSION. What EXISTING behavior could this have broken? Read the diff for collateral damage, especially in code paths it did not touch but shares state, keybindings, or panel registry entries with. Ignore whether the new feature works — that is another reviewer's job.",
  },
  {
    key: "perf",
    prompt:
      "PERFORMANCE. Render and compute cost: re-render churn, memo invalidation on refresh, list windowing, per-row work that scales with repo size, subprocess calls on a navigation path. This repo has been through three perf arcs (explorer scale, row windowing, highlight caps) — check the change does not reintroduce what they fixed. If the change genuinely has no perf surface, say so and stop rather than inventing findings.",
  },
];

const LENSES = ALL_LENSES.filter((l) => {
  if (!skip.includes(l.key)) return true;
  if (l.always) {
    log(`⚠ ${l.key} is not skippable — running anyway`);
    return true;
  }
  return false;
});
const skipped = ALL_LENSES.filter((l) => !LENSES.includes(l)).map((l) => l.key);
log(
  `reviewers: ${LENSES.map((l) => l.key).join(", ")}${skipped.length ? ` (skipped ${skipped.join(", ")})` : ""}`,
);

phase("Review");
// Barrier: findings are counted and routed as a set once every lens is in.
const all = (
  await parallel(
    LENSES.map(
      (l) => () =>
        agent(
          `${at}Review \`git diff HEAD\` for: ${l.prompt}
     Design intent is in ${designDoc}.${leads}
     Report only defects you can name a concrete failure scenario for.
     No style opinions.`,
          {
            label: `review:${l.key}`,
            phase: "Review",
            schema: FINDINGS,
            model: "opus",
            effort: "high",
          },
        ).then((r) => (r?.findings ?? []).map((f) => ({ ...f, lens: l.key }))),
    ),
  )
)
  .filter(Boolean)
  .flat();

const seen = new Set();
const distinct = all
  .filter((f) => {
    const k = `${f.file}:${f.line ?? "?"}:${f.severity}`;
    return seen.has(k) ? false : (seen.add(k), true);
  })
  .map((f, i) => ({ ...f, id: `F${i + 1}` }));

// One verifier per reviewer, every severity. A lens's findings are already
// a coherent set — same dimension, usually same area — so routing by origin
// needs no agent to decide it. Cost: two lenses describing one defect land
// in different shards and both reach the fix agent, which is told to
// consolidate.
const buckets = LENSES.map((l) => distinct.filter((f) => f.lens === l.key)).filter((b) => b.length);

log(`${all.length} raw → ${distinct.length} distinct across ${buckets.length} verifiers`);
if (distinct.length > 15)
  log(`⚠ ${distinct.length} findings on one feature — the design may not have been settled enough`);

// ----------------------------------------------------------------- verify

phase("Verify");

const shardResults = await parallel(
  buckets.map(
    (items) => () =>
      agent(
        `${at}These findings all came from the ${items[0].lens} reviewer.
     Try to REFUTE each. Judge each ONE INDEPENDENTLY — refuting one says
     nothing about the next. Read the actual code for each.
     Default to refuted=true for any finding whose failure you cannot
     construct yourself from the code.
     If two describe the same underlying defect, set duplicateOf.

     Severity no longer decides WHETHER a finding is fixed — everything that
     survives here gets fixed. It orders the queue and tells the human how
     much to care, so still correct a mis-scaled one: a LOW a user actually
     hits is not LOW, and a HIGH that needs a contrived setup is not HIGH.
     Scoring something LOW does not park it, so score it honestly rather
     than defensively.

     ${JSON.stringify(items, null, 2)}

     Return one verdict per finding id — all ${items.length} of them.`,
        { label: `verify:${items[0].lens}`, schema: VERDICTS, model: "sonnet", effort: "medium" },
      ).then((r) => r?.verdicts ?? []),
  ),
);

// A dead shard returns nothing; its findings stay unrefuted at their
// original severity rather than silently dropping.
const verdict = new Map(
  (shardResults ?? [])
    .filter(Boolean)
    .flat()
    .map((v) => [v.id, v]),
);
const judged = distinct.map((f) => ({
  ...f,
  severity: verdict.get(f.id)?.severity ?? f.severity,
  refuted: verdict.get(f.id)?.refuted === true,
  refutedWhy: verdict.get(f.id)?.why,
  duplicateOf: verdict.get(f.id)?.duplicateOf,
}));

const survived = judged.filter((f) => !f.refuted && !f.duplicateOf);
// Severity ORDERS the work, it does not gate it. Everything that survived an
// adversarial refutation is a real defect, and the cheapest moment to fix one is
// while the context is already loaded — deferring a LOW means re-deriving it
// later, or shipping it. The fix agent still declines individually (`skipped`),
// which is the judgment that belongs at the fix, not in a severity filter.
const RANK = { HIGH: 0, MED: 1, LOW: 2 };
const confirmed = [...survived].sort((a, b) => RANK[a.severity] - RANK[b.severity]);
const refuted = judged.filter((f) => f.refuted);
const lows = confirmed.filter((f) => f.severity === "LOW").length;

log(`${confirmed.length} confirmed → fix (${lows} LOW); ${refuted.length} refuted`);

// -------------------------------------------------------------------- fix

let final = null;
if (confirmed.length) {
  phase("Fix");
  final = await agent(
    `${at}Apply fixes for these verified findings:

     ${JSON.stringify(confirmed, null, 2)}

     Each survived an adversarial refutation attempt, but that is not proof.
     Each reviewer worked independently and each was verified separately, so
     findings from DIFFERENT lenses may describe one defect — consolidate
     those into a single fix rather than patching the same thing twice.
     If you believe any finding is wrong, skip it and say why. Do not fix
     blindly.

     The list is ordered HIGH → MED → LOW and INCLUDES the LOWs; they are
     real defects that survived refutation, not a wishlist. Keep each fix
     PROPORTIONATE to its severity: the smallest change that removes the
     defect, with no refactor riding along. A LOW that cannot be fixed
     without a disproportionate change is a skip with that reason, not a
     sprawling diff.
     When done, re-run \`bun run lint\` and \`bun run test\` and report the
     verbatim tail.`,
    { label: "fix", schema: FIX, model: "opus", effort: "high" },
  );
}

// Subagent prose is discarded — anything wanted for the summary must be a
// field. gate is null when no fix ran, meaning nothing was re-run here.
return {
  feature,
  worktree: worktree ?? null,
  gate: final,
  lensesRun: LENSES.map((l) => l.key),
  lensesSkipped: skipped,
  findings: confirmed,
  // Nothing is parked by severity any more, so the only findings NOT fixed are
  // the ones the fix agent declined — they are in gate.skipped, with reasons.
  refuted,
  trace: {
    reviewers: LENSES.map((l) => ({ key: l.key, prompt: l.prompt })),
    counts: {
      raw: all.length,
      distinct: distinct.length,
      shards: buckets.length,
      confirmed: confirmed.length,
      low: lows,
      refuted: refuted.length,
    },
  },
};
