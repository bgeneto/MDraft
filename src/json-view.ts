//! The JSON preview: what the file means, as a tree (the YAML view's twin).
//!
//! JSON gets its own parser instead of the `yaml` package. JSON is YAML 1.2, but
//! the JSON files readers open are often JSONC (`tsconfig.json`, editor
//! settings), and the YAML parser reads `{"a": 1 // note}` as the *string*
//! `"1 // note"` — a wrong tree with no error. This one accepts what JSONC
//! accepts (comments, trailing commas), reports each as information because
//! `JSON.parse` would reject it, and keeps every value's source range for the
//! `data-line` anchors.
//!
//! What it reports, beside syntax errors with line and column:
//!
//! - duplicate keys (JSON.parse silently keeps the last one);
//! - integers beyond 2^53 − 1, which JavaScript rounds;
//! - numbers that overflow to Infinity or underflow to 0.
//!
//! No dependency, no DOM until `renderJsonInto`; loaded on first use.

import {
  DATA_DEPTH_CAP,
  DATA_ROW_CAP,
  lineIndex,
  renderDataViewInto,
  type DataProblem,
  type DataRender,
  type DataRow,
  type DataView,
} from "./data-tree.ts";

/** Deeper nesting than this stops the parse: the recursion has to end somewhere. */
const PARSE_DEPTH_LIMIT = 1_000;
/** Individual JSONC notes past this are summarised, not listed. */
const NOTE_LIMIT = 200;

class JsonSyntaxError extends Error {
  readonly offset: number;
  readonly end: number;
  constructor(offset: number, message: string, end = offset + 1) {
    super(message);
    this.offset = offset;
    this.end = end;
  }
}

interface Parsed {
  root: DataRow | null;
  problems: DataProblem[];
  truncated: boolean;
  /** JSONC tolerance, counted for the preview's one-line summary. */
  comments: number;
  trailingCommas: number;
}

function describe(character: string | undefined): string {
  if (character === undefined) return "the end of the file";
  if (character === "\n" || character === "\r") return "a line break";
  if (character === '"') return "a quote";
  return `"${character}"`;
}

/** Parse `source` as JSON with JSONC's tolerance. Pure, so Node can test it. */
export function parseJson(source: string): Parsed {
  const { line, position } = lineIndex(source);
  const problems: DataProblem[] = [];
  let comments = 0;
  let trailingCommas = 0;
  let rows = 0;
  let truncated = false;
  let at = 0;

  const report = (
    severity: DataProblem["severity"],
    message: string,
    from: number,
    to = from + 1,
  ) => {
    if (severity === "info" && problems.filter((p) => p.severity === "info").length >= NOTE_LIMIT) {
      return;
    }
    const start = Math.min(from, source.length);
    problems.push({
      severity,
      message,
      ...position(start),
      from: start,
      to: Math.max(start, Math.min(to, source.length)),
    });
  };

  const skip = (): void => {
    for (;;) {
      const code = source.charCodeAt(at);
      if (code === 32 || code === 9 || code === 10 || code === 13 || code === 0xfeff) {
        at++;
        continue;
      }
      if (source.startsWith("//", at)) {
        const end = source.indexOf("\n", at);
        const stop = end === -1 ? source.length : end;
        comments++;
        report("info", "Comments are JSONC, not JSON: JSON.parse rejects them", at, stop);
        at = stop;
        continue;
      }
      if (source.startsWith("/*", at)) {
        const end = source.indexOf("*/", at + 2);
        if (end === -1) throw new JsonSyntaxError(at, "Unclosed block comment", source.length);
        comments++;
        report("info", "Comments are JSONC, not JSON: JSON.parse rejects them", at, end + 2);
        at = end + 2;
        continue;
      }
      return;
    }
  };

  const expect = (character: string, context: string): void => {
    skip();
    if (source[at] !== character) {
      throw new JsonSyntaxError(
        at,
        `Expected "${character}" ${context}, found ${describe(source[at])}`,
      );
    }
    at++;
  };

  const parseString = (): string => {
    const start = at;
    at++; // opening quote
    let value = "";
    for (;;) {
      if (at >= source.length) throw new JsonSyntaxError(start, "Unclosed string", source.length);
      const character = source[at];
      if (character === '"') {
        at++;
        return value;
      }
      if (character === "\n" || character === "\r") {
        throw new JsonSyntaxError(start, "Unclosed string: a line break ends it", at);
      }
      if (source.charCodeAt(at) < 0x20) {
        throw new JsonSyntaxError(at, "A control character must be escaped inside a string");
      }
      if (character === "\\") {
        const escape = source[at + 1];
        const simple: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        };
        if (escape !== undefined && escape in simple) {
          value += simple[escape];
          at += 2;
          continue;
        }
        if (escape === "u" && /^[0-9a-fA-F]{4}$/.test(source.slice(at + 2, at + 6))) {
          value += String.fromCharCode(Number.parseInt(source.slice(at + 2, at + 6), 16));
          at += 6;
          continue;
        }
        throw new JsonSyntaxError(at, `Invalid escape "\\${escape ?? ""}" in a string`, at + 2);
      }
      value += character;
      at++;
    }
  };

  const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/y;

  let topRow: DataRow | null = null;

  /**
   * Parse one value. Its row joins `siblings` as soon as it exists, so a syntax
   * error deeper down still leaves every container that was open on screen.
   */
  const visit = (
    key: string | null,
    keyRange: readonly [number, number] | null,
    depth: number,
    siblings: DataRow[] | null,
  ): void => {
    const keyStart = keyRange?.[0] ?? null;
    skip();
    const start = at;
    if (depth > PARSE_DEPTH_LIMIT) {
      throw new JsonSyntaxError(start, `Nesting deeper than ${PARSE_DEPTH_LIMIT} levels`);
    }
    // Past the caps the value is still parsed (errors further down must be
    // found), but no row is kept for it.
    const keep = rows < DATA_ROW_CAP && depth <= DATA_DEPTH_CAP;
    if (!keep) truncated = true;
    else rows++;
    const row: DataRow = {
      key,
      kind: "scalar",
      line: line(keyStart ?? start),
      lineEnd: line(keyStart ?? start),
    };
    if (keyRange) row.keyRange = keyRange;
    if (keep) {
      if (siblings) siblings.push(row);
      else topRow = row;
    }
    const finish = (): void => {
      row.lineEnd = Math.max(row.line, line(Math.max(start, at - 1)));
      if (row.kind === "scalar" && at > start) row.valueRange = [start, at];
    };
    const character = source[at];

    if (character === "{" || character === "[") {
      const object = character === "{";
      const close = object ? "}" : "]";
      row.kind = object ? "map" : "seq";
      row.children = [];
      row.count = 0;
      at++;
      const seen = new Map<string, number>();
      skip();
      if (source[at] === close) {
        at++;
        return finish();
      }
      for (;;) {
        skip();
        let childKey: string;
        let childKeyRange: readonly [number, number] | null = null;
        if (object) {
          const childKeyStart = at;
          if (source[at] !== '"') {
            const found = source[at];
            throw new JsonSyntaxError(
              at,
              found === "'"
                ? "Keys need double quotes in JSON"
                : `Expected a quoted key, found ${describe(found)}`,
            );
          }
          childKey = parseString();
          childKeyRange = [childKeyStart, at];
          const previous = seen.get(childKey);
          if (previous !== undefined) {
            report(
              "warning",
              `Duplicate key "${childKey}" (first on line ${previous}): JSON.parse keeps only the last value`,
              childKeyStart,
              at,
            );
          } else {
            seen.set(childKey, line(childKeyStart));
          }
          expect(":", "after a key");
        } else {
          childKey = `[${row.count}]`;
        }
        visit(childKey, childKeyRange, depth + 1, keep ? row.children : null);
        row.count++;
        skip();
        if (source[at] === ",") {
          const comma = at;
          at++;
          skip();
          if (source[at] === close) {
            trailingCommas++;
            report("info", "A trailing comma is JSONC, not JSON: JSON.parse rejects it", comma);
            at++;
            return finish();
          }
          continue;
        }
        if (source[at] === close) {
          at++;
          return finish();
        }
        throw new JsonSyntaxError(
          at,
          `Expected "," or "${close}" after ${object ? "a value" : "an item"}, found ${describe(source[at])}`,
        );
      }
    }

    if (character === '"') {
      row.type = "string";
      row.value = parseString();
      row.block = row.value.includes("\n");
      return finish();
    }

    NUMBER.lastIndex = at;
    const number = NUMBER.exec(source);
    if (number && number[0] !== "-") {
      const text = number[0];
      at += text.length;
      // `01`, `1.`, `.5` and `+1` stop here: the next character is not part of a value.
      if (/^[0-9.eE+]/.test(source[at] ?? "")) {
        throw new JsonSyntaxError(start, `Invalid number "${text}${source[at]}"`, at + 1);
      }
      row.type = "number";
      row.value = text;
      const value = Number(text);
      if (!Number.isFinite(value)) {
        row.hint = "JavaScript reads this as Infinity";
      } else if (value === 0 && /[1-9]/.test(text.split(/[eE]/)[0])) {
        row.hint = "JavaScript reads this as 0";
      } else if (/^-?\d+$/.test(text) && !Number.isSafeInteger(value)) {
        row.hint = `JavaScript reads this as ${value} (beyond 2^53, precision lost)`;
      }
      return finish();
    }

    for (const [word, type, value] of [
      ["true", "bool", "true"],
      ["false", "bool", "false"],
      ["null", "null", "null"],
    ] as const) {
      if (source.startsWith(word, at) && !/[A-Za-z0-9_$]/.test(source[at + word.length] ?? "")) {
        at += word.length;
        row.type = type;
        row.value = value;
        return finish();
      }
    }

    const word = /^[A-Za-z_$][\w$]*/.exec(source.slice(at, at + 40))?.[0];
    if (word) {
      const advice =
        word === "undefined" || word === "NaN" || word === "Infinity"
          ? `${word} is not a JSON value`
          : word === "True" || word === "False" || word === "None"
            ? `"${word}" is not JSON: use ${word === "None" ? "null" : word.toLowerCase()}`
            : `Unexpected word "${word}": strings need double quotes`;
      throw new JsonSyntaxError(at, advice, at + word.length);
    }
    if (character === "'") throw new JsonSyntaxError(at, "Strings need double quotes in JSON");
    throw new JsonSyntaxError(at, `Expected a value, found ${describe(character)}`);
  };

  // The containers are filled as they are parsed, so an error keeps the part
  // that came before it: the tree shows how far the file is valid.
  try {
    skip();
    if (at < source.length) {
      visit(null, null, 0, null);
      skip();
      if (at < source.length) {
        throw new JsonSyntaxError(at, "Unexpected content after the JSON value", source.length);
      }
    }
  } catch (error) {
    if (!(error instanceof JsonSyntaxError)) throw error;
    report("error", error.message, error.offset, error.end);
  }
  return { root: topRow, problems, truncated, comments, trailingCommas };
}

/**
 * Build the tree for `source`. A file is one document; an error keeps no tree
 * when it came before the first complete value.
 */
export function buildJsonView(source: string): DataView & { parsed: Parsed } {
  const parsed = parseJson(source);
  const empty = parsed.root === null && parsed.problems.length === 0;
  return {
    documents: empty ? [] : [{ root: parsed.root, problems: parsed.problems }],
    truncated: parsed.truncated,
    parsed,
  };
}

/** The diagnostics the editor shows in its gutter. */
export function jsonProblems(source: string): DataProblem[] {
  return parseJson(source).problems;
}

/** Render `source` into `host`, replacing what it held. */
export function renderJsonInto(host: HTMLElement, source: string): DataRender {
  const view = buildJsonView(source);
  const { comments, trailingCommas } = view.parsed;
  const notes: DataProblem[] = [];
  if (comments + trailingCommas > 0) {
    const first = view.parsed.problems.find((problem) => problem.severity === "info");
    const parts = [
      comments > 0 ? `${comments} comment${comments === 1 ? "" : "s"}` : "",
      trailingCommas > 0
        ? `${trailingCommas} trailing comma${trailingCommas === 1 ? "" : "s"}`
        : "",
    ].filter(Boolean);
    notes.push({
      severity: "info",
      message: `JSONC: ${parts.join(" and ")}. MDraft reads them; JSON.parse and strict JSON tools reject the file.`,
      line: first?.line ?? 1,
      column: first?.column ?? 1,
      from: first?.from ?? 0,
      to: first?.to ?? 0,
    });
  }
  return renderDataViewInto(
    host,
    view,
    { map: "object", seq: "array", emptyFile: "Empty JSON file" },
    {
      className: "json-preview",
      notes,
      // The JSONC notes are summarised above; the gutter still marks each one.
      listedProblems: (problem) => problem.severity !== "info",
    },
  );
}
