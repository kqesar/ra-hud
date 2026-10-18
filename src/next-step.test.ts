import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { nextStep, STEP_SETTLE_MS, StepGate, type NextStepInput } from "./next-step.ts";
import type { HudGameAchievement, HudHereAchievement, HudNextStep } from "./state.ts";

/** A minimal achievement: only what the step reads. */
function ach(id: number, displayOrder: number, extra: Partial<HudGameAchievement> = {}): HudGameAchievement {
  return {
    id, displayOrder, title: `#${id}`, description: "", points: 5, trueRatio: 5, type: "", badgeUrl: null, url: "",
    unlocked: false, unlockedAt: null, hardcore: false, rarityPct: null, rarityHardcorePct: null, places: [], set: null,
    ...extra,
  };
}

/** A radar row: what `here.achievements` carries. */
function hereRow(id: number, extra: Partial<HudHereAchievement> = {}): HudHereAchievement {
  return { id, title: `#${id}`, description: "", badgeUrl: null, url: "", type: "", points: 5, rarityPct: 10, local: false, imminent: [], ...extra };
}

function stepInput(rows: HudHereAchievement[], extra: Partial<NextStepInput> = {}): NextStepInput {
  return {
    here: { place: "In the Cellar", remaining: rows.length, achievements: rows },
    achievements: rows.map((r, i) => ach(r.id, i + 1)),
    pinnedIds: [], weeklyId: null, hardcore: true,
    memoryAvailable: true, distrusted: false, syncing: false, ended: false,
    ...extra,
  };
}

test("the step is only ever a radar row one named condition away", () => {
  const rows = [hereRow(1, { local: true }), hereRow(2, { imminent: ["Bombes ↑"] })];
  const step = nextStep(stepInput(rows));
  strictEqual(step?.id, 2, "the local row is not within reach; the imminent one is");
  deepStrictEqual(step?.missing, ["Bombes ↑"]);
});

test("urgency decides: pinned, then missable, then the week's, then here, then the set's order", () => {
  const imminent = ["X ↑"];
  const rows = [
    hereRow(1, { imminent }),
    hereRow(2, { imminent, local: true }),
    hereRow(3, { imminent }),
    hereRow(4, { imminent, type: "missable" }),
    hereRow(5, { imminent }),
  ];
  const pinned = nextStep(stepInput(rows, { pinnedIds: [5] }));
  deepStrictEqual([pinned?.id, pinned?.reason], [5, "pinned"]);
  deepStrictEqual([nextStep(stepInput(rows))?.id, nextStep(stepInput(rows))?.reason], [4, "missable"]);
  strictEqual(nextStep(stepInput(rows.filter((r) => r.id !== 4), { weeklyId: 3 }))?.reason, "weekly");
  strictEqual(nextStep(stepInput(rows.filter((r) => r.id !== 4)))?.id, 2, "here");
  const byOrder = nextStep(stepInput([hereRow(9, { imminent }), hereRow(7, { imminent })]));
  deepStrictEqual([byOrder?.id, byOrder?.reason], [9, "order"], "the set's order, not the id");
});

test("never an achievement already earned in the mode played", () => {
  const input = stepInput([hereRow(1, { imminent: ["X ↑"] })]);
  input.achievements = [ach(1, 1, { unlocked: true, hardcore: true })];
  strictEqual(nextStep(input), null);
  input.achievements = [ach(1, 1, { unlocked: true, hardcore: false })];
  strictEqual(nextStep(input)?.id, 1, "a softcore unlock does not count in a hardcore session");
});

test("silent whenever the radar's word is in doubt", () => {
  const rows = [hereRow(1, { imminent: ["X ↑"] })];
  for (const [what, extra] of [
    ["memory unreadable", { memoryAvailable: false }],
    ["local evaluator distrusted", { distrusted: true }],
    ["RA still on another game", { syncing: true }],
    ["no game being played", { ended: true }],
    ["no radar", { here: null }],
  ] as const) {
    strictEqual(nextStep(stepInput(rows, extra)), null, what);
  }
  strictEqual(nextStep(stepInput([hereRow(1, { local: true })])), null, "nothing within reach");
});

const step = (id: number, missing = ["X ↑"]): HudNextStep => ({
  id, title: `#${id}`, description: "", badgeUrl: null, url: "", type: "", points: 5, reason: "order", missing,
});

test("a candidate shows after holding three seconds, and goes at once", () => {
  const gate = new StepGate();
  deepStrictEqual(gate.update(step(1), 0), { shown: null, appeared: null, disappeared: null });
  strictEqual(gate.update(step(1), STEP_SETTLE_MS - 1).shown, null);
  const shown = gate.update(step(1), STEP_SETTLE_MS);
  deepStrictEqual([shown.shown?.id, shown.appeared?.id, shown.disappeared], [1, 1, null]);
  deepStrictEqual(gate.update(step(1), STEP_SETTLE_MS + 250), { shown: step(1), appeared: null, disappeared: null }, "recorded once");
  const gone = gate.update(null, STEP_SETTLE_MS + 500);
  deepStrictEqual([gone.shown, gone.appeared, gone.disappeared?.id], [null, null, 1]);
});

test("a flicker resets the window: a room transition does not flash a suggestion", () => {
  const gate = new StepGate();
  gate.update(step(1), 0);
  gate.update(null, 2_000);
  gate.update(step(1), 2_250);
  strictEqual(gate.update(step(1), 4_000).shown, null, "three seconds from the return, not from the first sight");
  strictEqual(gate.update(step(1), 5_250).shown?.id, 1);
});

test("another candidate, or the same one missing something else, starts over", () => {
  const gate = new StepGate();
  gate.update(step(1), 0);
  gate.update(step(1), STEP_SETTLE_MS);
  const switched = gate.update(step(2), STEP_SETTLE_MS + 250);
  deepStrictEqual([switched.shown, switched.disappeared?.id], [null, 1]);
  gate.update(step(2, ["Y ↑"]), STEP_SETTLE_MS + 500);
  strictEqual(gate.update(step(2, ["Y ↑"]), 2 * STEP_SETTLE_MS + 500).appeared?.id, 2);
});
