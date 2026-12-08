// The JSON structured preview, as a model (the YAML view's twin).
//
//   node scripts/json-preview-unit.mjs
//
// What these checks pin:
//
//   1. **The tree is right**, including for JSONC: `{"a": 1 // note}` is the
//      number 1 with a comment, never the string "1 // note" the YAML parser
//      would produce.
//   2. **What JSON.parse would do differently is said**: duplicate keys,
//      integers beyond 2^53, overflow to Infinity, underflow to 0; JSONC
//      comments and trailing commas are information, not errors.
//   3. **Syntax errors carry line and column**, and the part before the error
//      stays in the tree.
//   4. **Lines are right**, caps and the depth limit hold, and markup is text.
//   5. **The parser agrees with JSON.parse** on every strict file it accepts.
//
// No application and no DOM.

import { buildJsonView, jsonProblems, parseJson } from "../src/json-view.ts";
import { DATA_ROW_CAP } from "../src/data-tree.ts";

const checks = [];
function check(ok, label, detail = "") {
  checks.push({ ok, label, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

function find(row, key) {
  if (!row) return null;
  if (row.key === key) return row;
  for (const child of row.children ?? []) {
    const hit = find(child, key);
    if (hit) return hit;
  }
  return null;
}

/** The value a row stands for, rebuilt from the tree, to compare with JSON.parse. */
function valueOf(row) {
  if (row.kind === "map")
    return Object.fromEntries(row.children.map((child) => [child.key, valueOf(child)]));
  if (row.kind === "seq") return row.children.map(valueOf);
  if (row.type === "number") return Number(row.value);
  if (row.type === "bool") return row.value === "true";
  if (row.type === "null") return null;
  return row.value;
}

console.log("=== types and lines ===");
{
  const source = [
    "{", //                                   1
    '  "name": "MDraft",', //                 2
    '  "version": 13,', //                    3
    '  "ratio": 1.5e2,', //                   4
    '  "ok": true,', //                       5
    '  "none": null,', //                     6
    '  "list": [1, "two", false],', //        7
    '  "nested": {', //                       8
    '    "deep": "\\u00e9\\n"', //            9
    "  }", //                                10
    "}", //                                  11
    "",
  ].join("\n");
  const { documents } = buildJsonView(source);
  const root = documents[0].root;
  const row = (key) => find(root, key);
  check(
    root.kind === "map" && root.count === 7 && root.line === 1 && root.lineEnd === 11,
    "the root object spans its lines",
  );
  check(
    row("name").type === "string" && row("name").value === "MDraft" && row("name").line === 2,
    "a string, on its line",
  );
  check(
    row("version").type === "number" && row("version").value === "13",
    "an integer is a number, shown as written",
  );
  check(row("ratio").value === "1.5e2", "a number keeps its source spelling");
  check(row("ok").type === "bool" && row("none").type === "null", "booleans and null");
  check(
    row("list").kind === "seq" && row("list").count === 3 && row("[1]").value === "two",
    "arrays count and index their items",
  );
  check(
    row("nested").line === 8 && row("nested").lineEnd === 10,
    "a nested object spans its lines",
  );
  check(
    row("deep").value === "é\n" && row("deep").block === true,
    "escapes are decoded; a multi-line string is a block",
  );
  check(documents[0].problems.length === 0, "a strict file has no problems");
}

console.log("\n=== JSONC ===");
{
  const source = '{\n  // a note\n  "a": 1 /* inline */,\n  "b": [1, 2,],\n}\n';
  const parsed = parseJson(source);
  const a = find(parsed.root, "a");
  check(
    a.type === "number" && a.value === "1",
    "a value before a comment is the value, not a string",
    JSON.stringify(a),
  );
  check(
    parsed.comments === 2 && parsed.trailingCommas === 2,
    "comments and trailing commas are counted",
  );
  check(
    parsed.problems.every((problem) => problem.severity === "info") && parsed.problems.length === 4,
    "JSONC tolerance is information, one per occurrence",
    JSON.stringify(parsed.problems.map((problem) => problem.severity)),
  );
  check(parsed.problems[0].line === 2, "a comment's note is on its line");
}

console.log("\n=== what JSON.parse does differently ===");
{
  const source =
    '{"id": 1, "big": 12345678901234567890, "huge": 1e400, "tiny": 1e-400, "id": 2, "safe": 9007199254740991}';
  const parsed = parseJson(source);
  const duplicate = parsed.problems.find((problem) => problem.severity === "warning");
  check(
    duplicate &&
      /Duplicate key "id"/.test(duplicate.message) &&
      /last value/.test(duplicate.message),
    "a duplicate key is a warning",
    duplicate?.message,
  );
  check(
    /precision lost/.test(find(parsed.root, "big").hint ?? ""),
    "an integer beyond 2^53 says it loses precision",
    find(parsed.root, "big").hint,
  );
  check(
    /Infinity/.test(find(parsed.root, "huge").hint ?? ""),
    "an overflowing number says Infinity",
  );
  check(/as 0/.test(find(parsed.root, "tiny").hint ?? ""), "an underflowing number says 0");
  check(find(parsed.root, "safe").hint === undefined, "the largest safe integer has no hint");
}

console.log("\n=== errors ===");
{
  const cases = [
    ['{"a": 1,\n "b": }', 2, "Expected a value"],
    ['{"a": 1\n "b": 2}', 2, 'Expected "," or "}"'],
    ["{'a': 1}", 1, "double quotes"],
    ['{"a": undefined}', 1, "undefined is not a JSON value"],
    ['{"a": True}', 1, "use true"],
    ['{"a": 01}', 1, "Invalid number"],
    ['{"a": "x', 1, "Unclosed string"],
    ['{"a": 1} {"b": 2}', 1, "after the JSON value"],
    ["[1, 2", 1, 'Expected "," or "]"'],
  ];
  for (const [source, lineNumber, words] of cases) {
    const errors = parseJson(source).problems.filter((problem) => problem.severity === "error");
    check(
      errors.length === 1 &&
        errors[0].line === lineNumber &&
        errors[0].message.includes(words) &&
        errors[0].column >= 1,
      `${JSON.stringify(source)} → ${words}`,
      JSON.stringify(errors[0]),
    );
  }
  const partial = parseJson('{\n  "kept": 1,\n  "list": [1, 2,\n  "bad": ]\n}');
  check(
    find(partial.root, "kept")?.value === "1" && find(partial.root, "list")?.count >= 2,
    "the part before an error stays in the tree",
  );
  check(jsonProblems('{"a": }').length === 1, "the editor gets the same problems");
}

console.log("\n=== limits and safety ===");
{
  check(
    buildJsonView("").documents.length === 0 && buildJsonView("  \n").documents.length === 0,
    "an empty file has no documents",
  );
  check(
    parseJson('"<script>alert(1)</script>"').root.value === "<script>alert(1)</script>",
    "markup is a plain string value",
  );
  const big = `[${Array.from({ length: DATA_ROW_CAP + 100 }, (_, index) => index).join(",")}]`;
  const view = buildJsonView(big);
  check(
    view.truncated && view.documents[0].problems.length === 0,
    "rows past the cap are truncated, not errors",
  );
  const deep = `${"[".repeat(5000)}${"]".repeat(5000)}`;
  const parsedDeep = parseJson(deep);
  check(
    parsedDeep.problems.some((problem) => /Nesting deeper/.test(problem.message)),
    "pathological nesting stops with an error instead of a stack overflow",
  );
  const started = performance.now();
  const large = JSON.stringify(
    Array.from({ length: 50_000 }, (_, index) => ({
      id: index,
      name: `item ${index}`,
      tags: ["a", "b"],
    })),
    null,
    2,
  );
  parseJson(large);
  const elapsed = performance.now() - started;
  check(
    elapsed < 2000,
    "a 4 MB file parses in under two seconds",
    `${(large.length / 1e6).toFixed(1)} MB in ${elapsed.toFixed(0)} ms`,
  );
}

console.log("\n=== agreement with JSON.parse ===");
{
  const samples = [
    '{"a":[1,2,{"b":null}],"c":"\\"quoted\\"","d":-0.5e-3}',
    "[]",
    "{}",
    '"just a string"',
    "42",
    '[true,false,null,"\\ud83d\\ude00"]',
  ];
  for (const sample of samples) {
    const parsed = parseJson(sample);
    check(
      parsed.problems.length === 0 &&
        JSON.stringify(valueOf(parsed.root)) === JSON.stringify(JSON.parse(sample)),
      `same value as JSON.parse: ${sample.slice(0, 40)}`,
    );
  }
}

console.log("\n=== word-sync ranges ===");
{
  // Word sync finds a row's words in these source ranges, so each must cover
  // exactly the token the tree shows.
  const source =
    '{\n  "name": "MDraft",\n  "n": -1.5e3,\n  "ok": true,\n  "list": ["first item", null],\n  "esc\\u00e9": "a\\nb"\n}\n';
  const root = parseJson(source).root;
  const slice = (range) => (range ? source.slice(range[0], range[1]) : null);
  check(slice(find(root, "name").keyRange) === '"name"', "a key covers its quoted token");
  check(slice(find(root, "name").valueRange) === '"MDraft"', "a string covers its quoted token");
  check(slice(find(root, "n").valueRange) === "-1.5e3", "a number covers its spelling");
  check(slice(find(root, "ok").valueRange) === "true", "a literal covers its word");
  check(
    slice(find(root, "[0]").valueRange) === '"first item"' &&
      find(root, "[0]").keyRange === undefined,
    "an array item covers its token; its index is not source text",
  );
  check(
    slice(find(root, "esc\u00e9").keyRange) === '"esc\\u00e9"' &&
      slice(find(root, "esc\u00e9").valueRange) === '"a\\nb"',
    "escaped tokens are covered whole",
  );
  check(find(root, "list").valueRange === undefined, "an array has no value range");
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
if (failed.length > 0) process.exit(1);
