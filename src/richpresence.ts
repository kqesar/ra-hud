/**
 * The rich-presence script: RA's little templating language over emulated RAM.
 *
 * RetroArch computes this string continuously and uploads it every ~2 minutes,
 * but never shows it locally -- which is why `ra-hud` used to read it back from
 * `API_GetUserSummary` with up to three minutes of lag. Evaluating the script
 * ourselves against a fresh RAM snapshot removes the round trip entirely.
 *
 * A script is three kinds of block:
 *
 *   Format:Points          a value formatter, referenced as @Points(...)
 *   FormatType=VALUE
 *
 *   Lookup:Location        a value -> string table, referenced as @Location(...)
 *   0x02=In Hyrule Castle
 *   *=Exploring Hyrule     (the `*` row is the fallback)
 *
 *   Display:
 *   ?0xH0010=18?Died while questing      conditional line, first match wins
 *   @Location(0xH0101) with @Points(0xH1234)     the unconditional last line
 *
 * A conditional line whose expression we cannot parse is skipped rather than
 * guessed at, so evaluation falls through to the next candidate and ultimately
 * to the unconditional line. That biases the output towards the generic string,
 * which is the safe direction to be wrong in.
 */

import {
  type Condition,
  type Peek,
  UnsupportedExpression,
  collectAddresses,
  evaluateConditions,
  evaluateValue,
  isStateless,
  parseConditionGroup,
} from "./rcheevos.ts";

/**
 * Parse a group and insist it can be judged from a single snapshot.
 *
 * A rich-presence line is chosen and rendered from RAM as it is right now, so a
 * hit target or a ResetIf in it cannot be honoured -- the line is dropped and
 * evaluation falls through to a more general one.
 */
function parseStatelessGroup(raw: string): Condition[] {
  const conditions = parseConditionGroup(raw);
  if (!isStateless(conditions)) {
    throw new UnsupportedExpression("stateful condition in a rich presence line");
  }
  return conditions;
}

/** RA's `FormatType`s. Anything else makes the macro unsupported. */
export type FormatType = "VALUE" | "SECS" | "FRAMES" | "MILLISECS" | "POINTS" | "OTHER";

export type DisplayLine = {
  /** null on the final, unconditional line. */
  condition: Condition[] | null;
  parts: DisplayPart[];
};

export type DisplayPart =
  | { kind: "text"; text: string }
  | { kind: "macro"; macro: string; value: Condition[] };

export type RichPresenceScript = {
  lookups: Map<string, { entries: Map<number, string>; fallback: string | null }>;
  formats: Map<string, FormatType>;
  display: DisplayLine[];
};

function parseFormatType(raw: string): FormatType {
  const value = raw.trim().toUpperCase();
  if (
    value === "VALUE" || value === "SECS" || value === "FRAMES" ||
    value === "MILLISECS" || value === "POINTS" || value === "OTHER"
  ) {
    return value;
  }
  // TIME/TIMESECS aliases exist in older scripts.
  if (value === "TIME" || value === "TIMESECS") return "SECS";
  throw new UnsupportedExpression(`rich presence FormatType "${raw}"`);
}

/**
 * Split a display line into literal text and `@Macro(expr)` calls.
 *
 * The argument is scanned with a depth counter rather than a regex because RA
 * value expressions contain parentheses of their own in some sets.
 */
function parseDisplayParts(line: string): DisplayPart[] {
  const parts: DisplayPart[] = [];
  let text = "";
  let index = 0;

  while (index < line.length) {
    if (line[index] !== "@") {
      text += line[index];
      index += 1;
      continue;
    }

    const open = line.indexOf("(", index);
    if (open === -1) {
      text += line[index];
      index += 1;
      continue;
    }

    let depth = 0;
    let close = open;
    for (; close < line.length; close += 1) {
      if (line[close] === "(") depth += 1;
      else if (line[close] === ")" && (depth -= 1) === 0) break;
    }
    if (close >= line.length) {
      text += line[index];
      index += 1;
      continue;
    }

    if (text !== "") {
      parts.push({ kind: "text", text });
      text = "";
    }
    parts.push({
      kind: "macro",
      macro: line.slice(index + 1, open),
      value: parseStatelessGroup(line.slice(open + 1, close)),
    });
    index = close + 1;
  }

  if (text !== "") parts.push({ kind: "text", text });
  return parts;
}

/**
 * Parse a whole script.
 *
 * Individual display lines that reference unsupported constructs are dropped
 * here, at parse time, so evaluation never has to deal with a half-usable line.
 * A script whose *unconditional* line is unusable yields no rich presence at all
 * -- correct, because that line is the one that has to work everywhere.
 */
export function parseRichPresence(script: string): RichPresenceScript {
  const lookups: RichPresenceScript["lookups"] = new Map();
  const formats: RichPresenceScript["formats"] = new Map();
  const display: DisplayLine[] = [];

  let block: "lookup" | "format" | "display" | null = null;
  let name = "";

  for (const rawLine of script.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.startsWith("//")) continue;

    const lookup = /^Lookup:(.+)$/.exec(line);
    if (lookup) {
      block = "lookup";
      name = lookup[1]!.trim();
      lookups.set(name, { entries: new Map(), fallback: null });
      continue;
    }

    const format = /^Format:(.+)$/.exec(line);
    if (format) {
      block = "format";
      name = format[1]!.trim();
      continue;
    }

    if (/^Display:\s*$/.test(line)) {
      block = "display";
      continue;
    }

    if (line.trim() === "") {
      // A blank line closes a lookup or format block, but the display block runs
      // to the end of the file.
      if (block !== "display") block = null;
      continue;
    }

    if (block === "lookup") {
      const split = line.indexOf("=");
      if (split === -1) continue;
      const key = line.slice(0, split).trim();
      const value = line.slice(split + 1);
      const table = lookups.get(name)!;
      if (key === "*") {
        table.fallback = value;
      } else {
        const parsed = key.startsWith("0x") ? parseInt(key, 16) : Number(key);
        if (Number.isFinite(parsed)) table.entries.set(parsed, value);
      }
      continue;
    }

    if (block === "format") {
      const split = line.indexOf("=");
      if (split === -1) continue;
      if (line.slice(0, split).trim() !== "FormatType") continue;
      try {
        formats.set(name, parseFormatType(line.slice(split + 1)));
      } catch {
        // An unknown format makes every macro using it unusable; leaving it out
        // of the map is exactly what makes those lines drop below.
      }
      continue;
    }

    if (block === "display") {
      try {
        if (line.startsWith("?")) {
          const end = line.indexOf("?", 1);
          if (end === -1) continue;
          display.push({
            condition: parseStatelessGroup(line.slice(1, end)),
            parts: parseDisplayParts(line.slice(end + 1)),
          });
        } else {
          display.push({ condition: null, parts: parseDisplayParts(line) });
        }
      } catch (error) {
        if (!(error instanceof UnsupportedExpression)) throw error;
        // Drop just this line; the rest of the script stays usable.
      }
    }
  }

  return { lookups, formats, display };
}

function formatValue(type: FormatType, value: number): string {
  switch (type) {
    case "SECS":
      return formatClock(value);
    case "FRAMES":
      return formatClock(value / 60);
    case "MILLISECS":
      return formatClock(value / 1000);
    case "POINTS":
      return value.toLocaleString("en-US");
    default:
      return String(value);
  }
}

function formatClock(totalSeconds: number): string {
  const seconds = Math.max(0, totalSeconds);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  const hours = Math.floor(minutes / 60);
  const body = `${String(minutes % 60).padStart(hours > 0 ? 2 : 1, "0")}:${rest.toFixed(2).padStart(5, "0")}`;
  return hours > 0 ? `${hours}:${body}` : body;
}

/**
 * Render the first display line whose condition holds.
 *
 * Returns null when no line could be evaluated -- a missing address, an
 * unsupported macro, or a script with no unconditional line. The caller then
 * keeps the server's value instead.
 */
export function evaluateRichPresence(
  script: RichPresenceScript,
  peek: Peek,
): string | null {
  for (const line of script.display) {
    try {
      if (line.condition && !evaluateConditions(line.condition, peek)) continue;

      let out = "";
      for (const part of line.parts) {
        if (part.kind === "text") {
          out += part.text;
          continue;
        }
        const value = evaluateValue(part.value, peek);
        const lookup = script.lookups.get(part.macro);
        if (lookup) {
          out += lookup.entries.get(value) ?? lookup.fallback ?? "";
          continue;
        }
        const format = script.formats.get(part.macro);
        if (!format) throw new UnsupportedExpression(`macro @${part.macro}`);
        out += formatValue(format, value);
      }
      return out;
    } catch {
      // This line is not usable against the current snapshot; try the next one.
      continue;
    }
  }
  return null;
}

/** Every address the script can read, so the memory planner can fetch them. */
export function richPresenceAddresses(script: RichPresenceScript): Map<number, number> {
  const addresses = new Map<number, number>();
  for (const line of script.display) {
    if (line.condition) collectAddresses(line.condition, addresses);
    for (const part of line.parts) {
      if (part.kind === "macro") collectAddresses(part.value, addresses);
    }
  }
  return addresses;
}
