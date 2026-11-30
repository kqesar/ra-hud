/**
 * Reading emulated RAM through RetroArch's UDP command interface.
 *
 * An earlier revision of the docs stated this was impossible. It is not, but the
 * detail matters: RetroArch offers two commands and they are not interchangeable.
 *
 *   READ_CORE_MEMORY <hexaddr> <n>   the modern one, needs the core to publish a
 *                                    retro_memory_map. snes9x does not, and
 *                                    answers "no memory map defined".
 *   READ_CORE_RAM <hexaddr> <n>      the legacy one, which routes through
 *                                    rcheevos' own address translation -- so its
 *                                    addresses are *RA addresses*, exactly the
 *                                    ones achievement logic is written against.
 *
 * We try the modern command once per session and fall back. Measured on a live
 * snes9x session, `READ_CORE_RAM` covers `0x00000-0x1FFFF` (WRAM) and `0x20000+`
 * (SRAM) -- precisely the regions rcheevos logs at game load -- and answers a
 * 4096-byte request in a single datagram.
 *
 * Addresses are planned, not guessed: the caller hands over every address the
 * compiled expressions touch, and this module coalesces them into a handful of
 * contiguous spans. An address that was not fetched makes `peek` throw, which
 * drops one tracker rather than silently reading a zero.
 */

import { createSocket, type Socket } from "node:dgram";
import { indirectAddresses, type Condition, type MemTiming, type Peek } from "./rcheevos.ts";

/** One contiguous region to fetch each poll. */
export type Span = { base: number; length: number };

/**
 * Spans separated by less than this are merged.
 *
 * The expensive part of a read is the round trip, not the bytes: every request
 * is serviced on RetroArch's main loop, so it is the *count* that competes with
 * the emulator's frame time. Reading a few hundred wasted bytes to avoid a
 * second request is a good trade, and RA sets cluster their addresses tightly.
 *
 * Measured on a real set with rich presence, trackers and challenges compiled --
 * 227 distinct addresses:
 *
 *   gap   64  ->  17 requests,  1188 bytes/poll
 *   gap  256  ->   6 requests,  2627 bytes/poll
 *   gap  512  ->   4 requests,  3394 bytes/poll   <- chosen
 *   gap 2048  ->   3 requests,  4972 bytes/poll
 *
 * Past 512 the request count stops falling and only the byte count grows.
 */
const MERGE_GAP = 512;
/** RetroArch answers this much in one datagram; beyond it the reply is dropped. */
const MAX_SPAN = 4096;
/**
 * Default total budget per poll. At 4 Hz this bounds the load on RetroArch's
 * main loop.
 *
 * It is a safety valve, not a target: the proximity radar compiles every trigger
 * in a set rather than the handful that carry a `Trigger` condition, which raises
 * the address count well past what the figures above were measured on. Coalescing
 * absorbs most of that, but a pathological set should degrade by losing spans
 * rather than by drowning the emulator, so the ceiling stays -- and
 * `RA_MEMORY_BUDGET_BYTES` moves it for anyone who has measured their own set.
 */
export const DEFAULT_MAX_TOTAL = 16 * 1024;

/** Bytes fetched per poll by a plan, for the load figures the daemon logs. */
export function spanBytes(spans: Span[]): number {
  return spans.reduce((sum, span) => sum + span.length, 0);
}

/**
 * Turn a map of address -> width into the fewest spans that cover all of it.
 *
 * Addresses beyond the budget are dropped rather than truncating a span, so a
 * pathological set degrades by losing whole trackers instead of by returning
 * plausible-looking wrong bytes for the ones it keeps.
 */
export function planSpans(
  addresses: Map<number, number>,
  maxTotal: number = DEFAULT_MAX_TOTAL,
): Span[] {
  const sorted = [...addresses.entries()].sort((a, b) => a[0] - b[0]);
  const spans: Span[] = [];

  for (const [address, width] of sorted) {
    const end = address + width;
    const last = spans[spans.length - 1];

    if (last && address <= last.base + last.length + MERGE_GAP) {
      const grown = Math.max(last.base + last.length, end) - last.base;
      if (grown <= MAX_SPAN) {
        last.length = grown;
        continue;
      }
    }
    spans.push({ base: address, length: width });
  }

  let total = 0;
  const budgeted: Span[] = [];
  for (const span of spans) {
    if (total + span.length > maxTotal) break;
    total += span.length;
    budgeted.push(span);
  }
  return budgeted;
}

/**
 * A pair of snapshots: the current poll and the one before it.
 *
 * rcheevos' `delta` means "the value one *frame* ago"; ours means "one poll
 * ago", 250 ms. Edge-detecting conditions therefore rarely fire, which makes a
 * rich-presence line fail to match and fall through to a more general one --
 * the safe direction. It is never used to invent a value.
 */
/**
 * How many extra rounds a pointer chain may cost.
 *
 * One round resolves a single level of indirection, so this is the deepest chain
 * that can be followed. Three covers every set measured so far and bounds the
 * worst case at four round trips per poll -- ~20 ms against a 250 ms cadence --
 * for the sets that use pointers at all. A set needing more simply loses the
 * conditions past that depth, the same way an unmapped address is lost.
 */
export const MAX_INDIRECT_ROUNDS = 3;

export type Snapshot = {
  spans: Span[];
  current: Map<number, Buffer>;
  previous: Map<number, Buffer>;
};

export function emptySnapshot(): Snapshot {
  return { spans: [], current: new Map(), previous: new Map() };
}

/** Build a `peek` over a snapshot. Throws for any address that was not fetched. */
export function peekFrom(snapshot: Snapshot): Peek {
  return (address: number, bytes: number, timing: MemTiming): number => {
    const source = timing === "current" ? snapshot.current : snapshot.previous;
    for (const span of snapshot.spans) {
      if (address < span.base || address + bytes > span.base + span.length) continue;
      const buffer = source.get(span.base);
      if (!buffer) break;
      let value = 0;
      for (let i = 0; i < bytes; i += 1) {
        value |= buffer[address - span.base + i]! << (8 * i);
      }
      return value >>> 0;
    }
    throw new Error(`address 0x${address.toString(16)} not in snapshot`);
  };
}

export type MemoryReader = {
  /** Fetch every span; returns false when RetroArch did not answer. */
  read(spans: Span[]): Promise<boolean>;
  /**
   * Fetch more spans and fold them into the snapshot `read` just built.
   *
   * The span planner works from an address list fixed once per game, which a
   * pointer target is not: an `AddAddress` chain only says where to look once
   * the pointer itself has been read. So a set that uses one is read in rounds --
   * see `readIndirect`.
   *
   * `previous` is deliberately left alone. If the pointer did not move, the
   * previous poll's snapshot already holds the same absolute span and `delta`
   * behind a pointer is exactly right; if it did move, `peek` throws and the
   * item drops for that poll. Which is the honest answer, since a delta across
   * two different addresses compares two different things.
   */
  readMore(spans: Span[]): Promise<boolean>;
  snapshot(): Snapshot;
  /** Null until the first successful read; a human-readable reason otherwise. */
  unavailableReason(): string | null;
  close(): void;
};

const REPLY_TIMEOUT_MS = 400;

/**
 * How many memory requests may be in flight at once.
 *
 * Reads used to be strictly sequential -- `await request(...)` in a `for` loop --
 * so a plan of four spans cost four round trips end to end, and the whole poll
 * was bounded by the slowest of them plus the sum of the rest. Nothing required
 * that: the reply matcher already discriminates on the echoed address, so
 * several answers arriving interleaved were never ambiguous.
 *
 * It is *bounded* rather than unbounded because the transport is UDP with no
 * flow control. Firing thirty datagrams at once risks overrunning the receive
 * buffer on either side, and RetroArch services every request on its main loop:
 * a burst that large competes with the frame the player is watching. Eight keeps
 * the round trips overlapped without turning a HUD refresh into a stutter.
 */
export const DEFAULT_CONCURRENCY = 8;

/**
 * One long-lived socket for the whole session.
 *
 * Creating a socket per read is what the presence probe deliberately avoids, and
 * this path runs four times a second rather than every two seconds -- the cost
 * would be far more visible here.
 */
export function createMemoryReader(
  port: number,
  concurrency: number = DEFAULT_CONCURRENCY,
): MemoryReader {
  let socket: Socket | null = null;
  let bound: Promise<void> | null = null;
  let command: "READ_CORE_MEMORY" | "READ_CORE_RAM" | null = null;
  let reason: string | null = "not read yet";
  let snapshot: Snapshot = emptySnapshot();

  function ensureSocket(): Promise<void> {
    if (bound) return bound;
    socket = createSocket("udp4");
    socket.on("error", () => {});
    // One `message` listener per in-flight request. Node warns past ten, and the
    // warning would be noise rather than a leak: they are removed on settle.
    socket.setMaxListeners(concurrency * 2 + 8);
    // Loopback only: replies come from RetroArch on 127.0.0.1, and a socket bound
    // to every interface would take forged "replies" from the network as well.
    bound = new Promise<void>((resolve) => socket!.bind(0, "127.0.0.1", resolve));
    return bound;
  }

  /**
   * Send one request and wait for its reply.
   *
   * Replies are matched on the echoed address, because a late answer to the
   * previous span would otherwise be read as the answer to this one -- and the
   * two carry different bytes for different addresses.
   */
  function request(verb: string, base: number, length: number): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const expected = base.toString(16);
      let settled = false;

      const finish = (value: Buffer | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket?.off("message", onMessage);
        resolve(value);
      };

      const onMessage = (message: Buffer) => {
        const parts = message.toString("utf8").trim().split(" ");
        if (parts[0] !== verb || parts[1] !== expected) return;
        // RetroArch answers an unmapped address with a single "-1".
        if (parts[2] === "-1" || parts.length < 3) return finish(null);
        finish(Buffer.from(parts.slice(2).join(""), "hex"));
      };

      const timer = setTimeout(() => finish(null), REPLY_TIMEOUT_MS);
      socket!.on("message", onMessage);
      socket!.send(`${verb} ${expected} ${length}`, port, "127.0.0.1", (error) => {
        if (error) finish(null);
      });
    });
  }

  /**
   * Pick the command this core actually answers, once per session.
   *
   * READ_CORE_MEMORY is preferred where it works: it is the supported one, and
   * the legacy command may eventually be removed.
   */
  async function chooseCommand(probe: Span): Promise<boolean> {
    for (const verb of ["READ_CORE_MEMORY", "READ_CORE_RAM"] as const) {
      const answer = await request(verb, probe.base, Math.min(probe.length, 16));
      if (answer && answer.length > 0) {
        command = verb;
        return true;
      }
    }
    reason = "RetroArch answered neither READ_CORE_MEMORY nor READ_CORE_RAM";
    return false;
  }

  /**
   * Fetch a batch of spans with at most `inFlight` requests outstanding.
   *
   * A short answer is treated as no answer: `peek` bounds-checks against the
   * span it was promised, so a truncated buffer would read garbage past its end
   * rather than throw.
   */
  async function fetchSpans(
    spans: Span[],
    verb: string,
    inFlight: number,
  ): Promise<Map<number, Buffer>> {
    const answers = new Map<number, Buffer>();
    let next = 0;

    const worker = async (): Promise<void> => {
      for (let index = next++; index < spans.length; index = next++) {
        const span = spans[index]!;
        const buffer = await request(verb, span.base, span.length);
        if (buffer && buffer.length >= span.length) answers.set(span.base, buffer);
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(Math.max(1, inFlight), spans.length) }, worker),
    );
    return answers;
  }

  return {
    async read(spans: Span[]): Promise<boolean> {
      if (spans.length === 0) {
        snapshot = { spans: [], current: new Map(), previous: new Map() };
        reason = "nothing to read";
        return false;
      }

      await ensureSocket();
      if (!command && !(await chooseCommand(spans[0]!))) return false;

      const current = await fetchSpans(spans, command!, concurrency);

      // A datagram dropped under load is not the same as an unmapped address.
      // Retrying the stragglers one at a time distinguishes the two: a span that
      // stays silent with the channel to itself really is unreadable, whereas one
      // that answers on the second try was simply lost in the burst.
      const stragglers = spans.filter((span) => !current.has(span.base));
      if (stragglers.length > 0) {
        const retried = await fetchSpans(stragglers, command!, 1);
        for (const [base, buffer] of retried) current.set(base, buffer);
      }

      const answered = spans.filter((span) => current.has(span.base));
      const missing = spans
        .filter((span) => !current.has(span.base))
        .map((span) => `0x${span.base.toString(16)}`);

      // A span that did not answer is left out of the snapshot rather than
      // filled with stale bytes, so `peek` throws for it and the one tracker
      // that needed it drops out. One unmapped address must not blank the
      // whole panel -- an achievement reading SRAM the core does not expose is
      // an ordinary occurrence, not a failure of the session.
      if (answered.length === 0) {
        reason = `no reply for ${missing.join(", ")}`;
        command = null;
        return false;
      }

      snapshot = { spans: answered, current, previous: snapshot.current };
      reason = missing.length > 0 ? `unreadable: ${missing.join(", ")}` : null;
      return true;
    },

    async readMore(spans: Span[]): Promise<boolean> {
      if (spans.length === 0) return true;
      // Nothing to extend: `read` never succeeded, so there is no pointer to
      // have followed in the first place.
      if (snapshot.spans.length === 0) return false;

      await ensureSocket();
      if (!command) return false;

      const extra = await fetchSpans(spans, command, concurrency);
      const stragglers = spans.filter((span) => !extra.has(span.base));
      if (stragglers.length > 0) {
        const retried = await fetchSpans(stragglers, command, 1);
        for (const [base, buffer] of retried) extra.set(base, buffer);
      }

      const answered = spans.filter((span) => extra.has(span.base));
      if (answered.length === 0) return false;

      const current = new Map(snapshot.current);
      for (const [base, buffer] of extra) current.set(base, buffer);
      snapshot = {
        spans: [...snapshot.spans, ...answered],
        current,
        previous: snapshot.previous,
      };
      return true;
    },

    snapshot: () => snapshot,
    unavailableReason: () => reason,

    close(): void {
      try {
        socket?.close();
      } catch {
        // already closed
      }
      socket = null;
      bound = null;
    },
  };
}

/**
 * Read a set whose addresses are not all known in advance.
 *
 * A direct set is one round: plan the fixed addresses, fetch, done — and this
 * function costs it nothing, because `groups` is empty and it returns after the
 * first read.
 *
 * A set using `AddAddress` cannot be planned that way. Its conditions read at
 * pointer + offset, and the pointer is itself in RAM, so the address list is
 * only knowable one level at a time. Each round resolves what the current
 * snapshot makes resolvable, asks for exactly those addresses, and repeats until
 * nothing new appears.
 *
 * Rounds stop early — almost always after one — because a pointer that has not
 * moved resolves to spans the snapshot already holds.
 */
export async function readIndirect(
  reader: MemoryReader,
  spans: Span[],
  groups: Condition[][],
  budgetBytes = DEFAULT_MAX_TOTAL,
): Promise<boolean> {
  const ok = await reader.read(spans);
  if (!ok || groups.length === 0) return ok;

  for (let round = 0; round < MAX_INDIRECT_ROUNDS; round += 1) {
    const peek = peekFrom(reader.snapshot());
    const wanted = new Map<number, number>();
    for (const group of groups) indirectAddresses(group, peek, wanted);
    if (wanted.size === 0) return true;

    // Anything the snapshot already covers is not worth a datagram.
    const missing = new Map<number, number>();
    for (const [address, bytes] of wanted) {
      try {
        peek(address, bytes, "current");
      } catch {
        missing.set(address, bytes);
      }
    }
    if (missing.size === 0) return true;

    if (!(await reader.readMore(planSpans(missing, budgetBytes)))) return true;
  }

  return true;
}
