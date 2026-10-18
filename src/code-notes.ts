/**
 * Code notes: the names RetroAchievements *does* publish for RAM addresses.
 *
 * This module exists because an earlier version of this project asserted, in the
 * docs and in three source headers, that "RA publishes no naming for RAM
 * addresses" and that a trigger condition could therefore only ever be rendered
 * as `0xH00f343>d0xH00f343`. That was wrong. Set developers annotate addresses
 * in RA's Memory Inspector, and `dorequest.php?r=codenotes2` returns those
 * annotations -- 736 of them for A Link to the Past, covering 86 % of the
 * addresses the proximity radar reads.
 *
 * With them, the same condition reads `Bombs possessed ↑`.
 *
 * ## The same three caveats as the patch endpoint
 *
 * This is the Connect API (`src/ra-connect.ts` has the full argument): not a
 * public contract, authenticated with the token RetroArch already stores, and
 * fetched once per game then cached. A failure costs the radar its labels and
 * nothing else -- every renderer here falls back to the raw expression, which is
 * exactly what was shown before this existed.
 *
 * ## What a note is, and is not
 *
 * A note is free text written by whoever mapped the game, in whatever style they
 * chose. The first line is the label; the rest is usually an enumeration of
 * values (`0x01=Player select`, ...) which is far too long for a 291 px bar.
 * Many carry a redundant size marker -- `[8-bit] Bombs possessed`,
 * `Link's Y-coordinates [16-Bit]`, `(32) Map ID` -- which is stripped, because
 * the condition already knows its own width.
 *
 * Coverage is a property of how carefully a set was mapped, not of this code.
 * An address with no note keeps its raw expression.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Condition, MemSize, Operand } from "./rcheevos.ts";
import { ConnectError, type ConnectCredentials } from "./ra-connect.ts";
import { RA_SERVER } from "./ra-server.ts";
import { requestBudget } from "./request-budget.ts";

const ENDPOINT = `${RA_SERVER}/dorequest.php`;
const USER_AGENT = "ra-hud/0.1.0";

/**
 * Loose, like every other RA boundary here: fields RA adds must not break us.
 * `Address` arrives as a hex string (`"0x000010"`), not a number.
 */
const codeNotesSchema = z
  .object({
    Success: z.boolean().optional(),
    CodeNotes: z
      .array(
        z
          .object({
            Address: z.string(),
            Note: z.string().default(""),
            User: z.string().nullish(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

export type CodeNote = { address: number; note: string };

/** Fetch every code note for one game. Never logs the token. */
export async function fetchCodeNotes(
  gameId: number,
  credentials: ConnectCredentials,
  signal?: AbortSignal,
): Promise<CodeNote[]> {
  const body = new URLSearchParams({
    u: credentials.username,
    t: credentials.token,
    r: "codenotes2",
    g: String(gameId),
  });

  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
      },
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    requestBudget.note("connect:codenotes2", 0);
    throw new ConnectError(
      `code notes request for game ${gameId} failed: ${(error as Error).message}`,
    );
  }

  requestBudget.note("connect:codenotes2", response.status);
  if (!response.ok) {
    throw new ConnectError(`code notes request for game ${gameId}: HTTP ${response.status}`);
  }

  const parsed = codeNotesSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new ConnectError(
      `code notes response for game ${gameId} did not match the expected shape`,
    );
  }
  if (parsed.data.Success === false) {
    throw new ConnectError(`code notes request for game ${gameId} was refused`);
  }

  return parsed.data.CodeNotes.map((entry) => ({
    address: Number(entry.Address),
    note: entry.Note,
  })).filter((entry) => Number.isFinite(entry.address) && entry.note.trim() !== "");
}

/**
 * Size markers RA authors put in a note, which the condition already knows.
 *
 * Written every which way across a single set -- `[8-bit]`, `[16-Bit]`, `(32)`,
 * leading or trailing -- so both ends are stripped rather than one canonical
 * form matched.
 */
const SIZE_MARKER = /[[(]\s*\d+\s*(?:-\s*)?(?:bit|bits)?\s*[\])]/gi;

/** The label of a note: its first meaningful line, without the size marker. */
export function noteLabel(note: string): string {
  for (const line of note.split(/\r?\n/)) {
    const cleaned = line.replace(SIZE_MARKER, "").replace(/\s+/g, " ").trim();
    // Some notes open with a bare marker on its own line; keep looking.
    if (cleaned !== "") return cleaned;
  }
  return "";
}

/** Address -> label, ready for `describeCondition`. */
export function indexCodeNotes(notes: CodeNote[]): Map<number, string> {
  const index = new Map<number, string>();
  for (const entry of notes) {
    const label = noteLabel(entry.note);
    if (label !== "") index.set(entry.address, label);
  }
  return index;
}

/**
 * How a sub-byte operand narrows its address.
 *
 * A note describes the whole byte, so a condition reading one bit of it needs to
 * say which -- "Pendants obtained" and "Pendants obtained bit 2" are different
 * claims, and the second is the one the trigger is making.
 */
function sizeSuffix(size: MemSize): string {
  switch (size.kind) {
    case "bit":
      return ` bit ${size.bit}`;
    case "nibble":
      return size.half === "low" ? " (quartet bas)" : " (quartet haut)";
    case "bitcount":
      return " (bits à 1)";
    default:
      return "";
  }
}

function describeOperand(operand: Operand, notes: Map<number, string>): string | null {
  if (operand.kind === "constant") return String(operand.value);
  const label = notes.get(operand.address);
  if (!label) return null;
  const named = label + sizeSuffix(operand.size);
  // "avant" rather than rcheevos' `d`: the panel is read at a glance, and the
  // rest of it is French. The set author's own words stay untranslated -- they
  // are data, not UI.
  return operand.timing === "current" ? named : `${named} (avant)`;
}

/** True when both sides read the same address, i.e. this is an edge test. */
function sameAddress(left: Operand, right: Operand): boolean {
  return (
    left.kind === "memory" &&
    right.kind === "memory" &&
    left.address === right.address &&
    left.timing !== right.timing
  );
}

const OPERATOR: Record<string, string> = {
  "=": "=",
  "!=": "≠",
  "<": "<",
  "<=": "≤",
  ">": ">",
  ">=": "≥",
};

/**
 * Render one condition for the panel, or **null when it cannot be explained**.
 *
 * Null is not an error: it is the honest answer for the shapes below, and the
 * caller drops the whole row rather than putting something meaningless on
 * screen. Two rounds of this feature were rejected on exactly that -- first
 * `0xH00f343>d0xH00f343`, then `total = 56` and `Event flags bit 4 = 35`, both
 * of which read as bugs in the panel. A radar that only shows what it can
 * explain is smaller and worth reading; one that shows everything is neither.
 *
 * Refused, deliberately:
 *
 * - **A `Measured` condition.** Its left-hand side is an accumulator over a
 *   preceding `A:` chain, so judged alone it produces nonsense: `M:0xQ00f248=35`
 *   is thirty-four chest bits summed, not "bit 4 equals 35". Progress belongs in
 *   the tracker block, which renders it correctly as `24/35`.
 * - **An accumulator tail** (`0>51`), for the same reason.
 * - **Any operand with no code note**, because half a name is not a name.
 * - **A scaled term** (`0xH0204*0.125`), which has no short honest rendering.
 */
export function describeCondition(
  condition: Condition,
  notes: Map<number, string>,
): string | null {
  const left = condition.left;
  if (left.scale) return null;
  // Progress, not a condition a player can act on. See above.
  if (condition.flag === "Measured") return null;

  const compare = condition.compare;
  if (!compare) return describeOperand(left.operand, notes);
  if (compare.right.scale) return null;

  // A bare `0` on the left is how RA terminates an AddSource accumulator, so the
  // real left-hand side is the sum of everything above it -- which this function
  // cannot see and could not fit on one line if it could.
  if (left.operand.kind === "constant" && left.operand.value === 0) return null;

  // The shape that made the radar unreadable: `X > d(X)` is not a comparison a
  // player can act on, it is "this value just went up".
  if (sameAddress(left.operand, compare.right.operand)) {
    const base =
      left.operand.kind === "memory" ? describeOperand(
        { ...left.operand, timing: "current" },
        notes,
      ) : null;
    if (base) {
      const rising = compare.op === ">" || compare.op === ">=";
      const falling = compare.op === "<" || compare.op === "<=";
      if (rising) return `${base} ↑`;
      if (falling) return `${base} ↓`;
      if (compare.op === "!=") return `${base} change`;
    }
  }

  const leftText = describeOperand(left.operand, notes);
  const rightText = describeOperand(compare.right.operand, notes);
  if (leftText === null || rightText === null) return null;

  const hits = condition.hitTarget > 1 ? ` ×${condition.hitTarget}` : "";
  return `${leftText} ${OPERATOR[compare.op] ?? compare.op} ${rightText}${hits}`;
}

/**
 * Disk cache, one file per game, beside the patch cache.
 *
 * Notes move as a set is mapped -- over weeks, not sessions -- so a week's TTL
 * keeps this to one request per game while still picking up new annotations.
 * Holds no credential: public annotations and nothing else.
 */
const CACHE_TTL_MS = 7 * 24 * 60 * 60_000;

function cacheFile(directory: string, gameId: number): string {
  return join(directory, "notes", `${gameId}.json`);
}

export async function readCachedCodeNotes(
  directory: string,
  gameId: number,
  now = Date.now(),
): Promise<CodeNote[] | null> {
  try {
    const raw = JSON.parse(await readFile(cacheFile(directory, gameId), "utf8"));
    if (typeof raw?.fetchedAt !== "number" || now - raw.fetchedAt > CACHE_TTL_MS) return null;
    return Array.isArray(raw.notes) ? (raw.notes as CodeNote[]) : null;
  } catch {
    return null;
  }
}

/** Throws and lets the caller log, like `writeCachedProgression`. */
export async function writeCachedCodeNotes(
  directory: string,
  gameId: number,
  notes: CodeNote[],
  now = Date.now(),
): Promise<void> {
  await mkdir(join(directory, "notes"), { recursive: true });
  await writeFile(
    cacheFile(directory, gameId),
    JSON.stringify({ fetchedAt: now, notes }),
    "utf8",
  );
}
