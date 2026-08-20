import assert from "node:assert/strict";
import { test } from "node:test";
import { peekFrom, planSpans, type Snapshot } from "./core-memory.ts";

test("merges nearby addresses into one request", () => {
  // Real sets read their addresses in a few tight clusters; the planner has to
  // turn that into a couple of round trips, not one per address. A request is
  // serviced on RetroArch's main loop, so the count is what costs.
  const spans = planSpans(new Map([
    [0x0010, 1],
    [0x0020, 2],
    [0xf350, 1],
    [0xf37a, 1],
  ]));

  assert.equal(spans.length, 2);
  assert.deepEqual(spans[0], { base: 0x0010, length: 0x12 });
  assert.deepEqual(spans[1], { base: 0xf350, length: 0x2b });
});

test("a gap wider than the merge tolerance starts a new span", () => {
  const spans = planSpans(new Map([[0x0000, 1], [0x1000, 1]]));
  assert.deepEqual(spans, [
    { base: 0x0000, length: 1 },
    { base: 0x1000, length: 1 },
  ]);
});

test("the last byte of a multi-byte read is included in the span", () => {
  // Off by one here and every 16-bit read at the end of a span fails silently.
  const spans = planSpans(new Map([[0x0100, 4]]));
  assert.deepEqual(spans, [{ base: 0x0100, length: 4 }]);
});

test("a span never grows past what RetroArch answers in one datagram", () => {
  const addresses = new Map<number, number>();
  for (let address = 0; address < 0x2000; address += 32) addresses.set(address, 1);
  for (const span of planSpans(addresses)) assert.ok(span.length <= 4096);
});

test("the total budget is enforced by dropping spans, never by truncating one", () => {
  const addresses = new Map<number, number>();
  // Far-apart addresses cannot merge, so this asks for far more than the budget.
  for (let i = 0; i < 40; i += 1) addresses.set(i * 0x10_000, 4096);
  const spans = planSpans(addresses);

  const total = spans.reduce((sum, span) => sum + span.length, 0);
  assert.ok(total <= 16 * 1024);
  for (const span of spans) assert.equal(span.length, 4096, "spans are kept whole");
});

test("the budget is a knob, not a constant", () => {
  // RA_MEMORY_BUDGET_BYTES exists so a set the proximity radar makes expensive
  // can be given room, or reined in, without editing the planner.
  const addresses = new Map<number, number>();
  for (let i = 0; i < 8; i += 1) addresses.set(i * 0x10_000, 4096);

  assert.equal(planSpans(addresses).length, 4, "the default budget fits four");
  assert.equal(planSpans(addresses, 32 * 1024).length, 8);
  assert.equal(planSpans(addresses, 4096).length, 1);
});

test("no addresses means no requests", () => {
  assert.deepEqual(planSpans(new Map()), []);
});

function snapshotOf(base: number, current: number[], previous: number[]): Snapshot {
  return {
    spans: [{ base, length: current.length }],
    current: new Map([[base, Buffer.from(current)]]),
    previous: new Map([[base, Buffer.from(previous)]]),
  };
}

test("peek reads little-endian across the requested width", () => {
  const peek = peekFrom(snapshotOf(0x100, [0xcd, 0xab], [0x01, 0x00]));
  assert.equal(peek(0x100, 1, "current"), 0xcd);
  assert.equal(peek(0x100, 2, "current"), 0xabcd);
  assert.equal(peek(0x100, 2, "delta"), 0x0001);
});

test("peek throws for an address that was never fetched", () => {
  const peek = peekFrom(snapshotOf(0x100, [0, 0], [0, 0]));
  assert.throws(() => peek(0x200, 1, "current"), /not in snapshot/);
  // Straddling the end of a span is just as unfetched as being outside it.
  assert.throws(() => peek(0x101, 2, "current"), /not in snapshot/);
});
