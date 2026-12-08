// The YAML structured preview, as a model.
//
//   node scripts/yaml-preview-unit.mjs
//
// What these checks pin:
//
//   1. **Types are YAML 1.2's**: `no` is a string, `true` a boolean, `0x1F` an
//      int, `~` null; block scalars keep their line breaks.
//   2. **YAML 1.1 hints** appear on plain `no`, `0755`, `1:20` and dates, and
//      not on quoted scalars.
//   3. **Aliases stay references**: an alias bomb renders within the cap and
//      never expands.
//   4. **Lines are right**: every row's line is the source line of its key.
//   5. **Errors carry line and column**, per document of a multi-document file.
//   6. **`.yaml`/`.yml` are YAML** and Format Document is available.
//
// No application and no DOM: the model is pure apart from the parser.

import { buildYamlView, YAML_ROW_CAP, yaml11Hint, yamlProblems } from "../src/yaml-view.ts";
import { languageForExtension, LANGUAGE_LABEL } from "../src/paste/detect-document.ts";
import { formatDocument, hasFormatter } from "../src/format/formatters.ts";
import { isWebSource } from "../src/api.ts";

const checks = [];
function check(ok, label, detail = "") {
  checks.push({ ok, label, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

/** The row whose key is `key`, depth-first. */
function find(row, key) {
  if (!row) return null;
  if (row.key === key) return row;
  for (const child of row.children ?? []) {
    const hit = find(child, key);
    if (hit) return hit;
  }
  return null;
}

console.log("=== the language ===");
check(languageForExtension("ci.yaml") === "yaml", ".yaml is YAML");
check(languageForExtension("CONFIG.YML") === "yaml", ".yml is YAML");
check(LANGUAGE_LABEL.yaml === "YAML", "the status bar names it YAML");
check(isWebSource("yaml"), "YAML is a source file (menus, export, spell checking)");
check(hasFormatter("yaml"), "YAML has a formatter");

console.log("\n=== types ===");
{
  const source = [
    "name: MDraft", //           1
    "enabled: no", //            2
    "quoted: 'no'", //           3
    "flag: true", //             4
    "count: 0x1F", //            5
    "ratio: 1.5", //             6
    "nothing: ~", //             7
    "mode: 0755", //             8
    "time: 1:20", //             9
    "date: 2026-12-08", //      10
    "text: |", //               11
    "  line one", //            12
    "  line two", //            13
    "list:", //                 14
    "  - a", //                 15
    "  - 2", //                 16
    "",
  ].join("\n");
  const view = buildYamlView(source);
  const root = view.documents[0].root;
  const row = (key) => find(root, key);
  check(
    root.kind === "map" && root.count === 12,
    "the root is a map of twelve keys",
    JSON.stringify(root.count),
  );
  check(
    row("enabled").type === "string" && row("enabled").value === "no",
    "plain `no` is a YAML 1.2 string",
  );
  check(
    /boolean false/.test(row("enabled").hint ?? ""),
    "…with a YAML 1.1 boolean hint",
    row("enabled").hint,
  );
  check(
    row("quoted").type === "string" && row("quoted").hint === undefined,
    "quoted `'no'` has no hint",
  );
  check(row("flag").type === "bool" && row("flag").value === "true", "`true` is a boolean");
  check(row("count").type === "int" && row("count").value === "31", "`0x1F` is the int 31");
  check(row("ratio").type === "float", "`1.5` is a float");
  check(row("nothing").type === "null", "`~` is null");
  check(
    /octal: 493/.test(row("mode").hint ?? ""),
    "`0755` hints YAML 1.1 octal 493",
    row("mode").hint,
  );
  check(
    /number 80/.test(row("time").hint ?? ""),
    "`1:20` hints the YAML 1.1 number 80",
    row("time").hint,
  );
  check(
    /timestamp/.test(row("date").hint ?? ""),
    "a date hints a YAML 1.1 timestamp",
    row("date").hint,
  );
  check(
    row("text").block === true && row("text").value === "line one\nline two\n",
    "a block scalar keeps its line breaks",
    JSON.stringify(row("text").value),
  );
  check(row("list").kind === "seq" && row("list").count === 2, "a list counts its items");
  check(row("[1]").type === "int", "list items are typed too");
  check(
    row("name").line === 1 &&
      row("date").line === 10 &&
      row("text").line === 11 &&
      row("text").lineEnd === 13,
    "rows carry their source lines",
    `${row("text").line}-${row("text").lineEnd}`,
  );
  check(row("[0]").line === 15 && row("[1]").line === 16, "list items carry their own lines");
  check(view.documents[0].problems.length === 0, "a valid file has no problems");
}

console.log("\n=== YAML 1.1 hints in isolation ===");
check(yaml11Hint("yes", "string")?.includes("true") === true, "`yes` → true");
check(yaml11Hint("off", "string")?.includes("false") === true, "`off` → false");
check(yaml11Hint("hello", "string") === undefined, "ordinary words have no hint");
check(yaml11Hint("10", "int") === undefined, "an ordinary int has no hint");
check(yaml11Hint("0", "int") === undefined, "zero is not octal");

console.log("\n=== anchors, aliases and merge keys ===");
{
  const source = "base: &base\n  a: 1\nchild:\n  <<: *base\n  b: 2\nother: *base\n";
  const root = buildYamlView(source).documents[0].root;
  check(find(root, "base").anchor === "base", "the anchor is labelled");
  const merge = find(root, "<<");
  check(
    merge.merge === true && merge.kind === "alias" && merge.value === "base",
    "a merge key is an alias, labelled merge",
  );
  const other = find(root, "other");
  check(other.kind === "alias" && other.children === undefined, "an alias is not expanded");

  const bomb = ["a: &a [x, x, x, x, x, x, x, x, x, x]"];
  for (let level = 1; level < 12; level++) {
    const previous = String.fromCharCode(96 + level);
    const name = String.fromCharCode(97 + level);
    bomb.push(`${name}: &${name} [${Array(10).fill(`*${previous}`).join(", ")}]`);
  }
  const started = performance.now();
  const view = buildYamlView(`${bomb.join("\n")}\n`);
  const elapsed = performance.now() - started;
  check(
    elapsed < 2000 && !view.truncated,
    "an alias bomb renders as references, fast and whole",
    `${elapsed.toFixed(0)} ms`,
  );
}

console.log("\n=== caps ===");
{
  const big = `${Array.from({ length: YAML_ROW_CAP + 500 }, (_, index) => `k${index}: ${index}`).join("\n")}\n`;
  const view = buildYamlView(big);
  check(view.truncated, "more rows than the cap are truncated, with a notice");
  let deep = "v";
  for (let level = 0; level < 80; level++) deep = `[${deep}]`;
  check(buildYamlView(`${deep}\n`).truncated, "nesting past the depth cap is truncated");
}

console.log("\n=== errors ===");
{
  const source = "a: 1\nb: [1, 2\nc: 3\n---\nd: 4\n---\ne: : :\n";
  const view = buildYamlView(source);
  check(
    view.documents.length === 3,
    "three documents in the stream",
    String(view.documents.length),
  );
  const first = view.documents[0].problems;
  check(first.length > 0 && first[0].severity === "error", "the unclosed flow list is an error");
  check(
    first[0].line >= 2 && first[0].column >= 1,
    "the error has a line and column",
    JSON.stringify(first[0]),
  );
  check(
    view.documents[1].problems.length === 0 && find(view.documents[1].root, "d").line === 5,
    "the second document is fine, on its own lines",
  );
  check(yamlProblems(source).length >= 1, "the editor gets the same problems");
  check(buildYamlView("").documents.length === 0, "an empty file has no documents");
  check(
    buildYamlView("<script>alert(1)</script>\n").documents[0].root.value ===
      "<script>alert(1)</script>",
    "markup is a plain string value",
  );
}

console.log("\n=== Format Document ===");
{
  const source = "# keep me\nkey:   value\nlist:\n    - a\n    -   b\n";
  const formatted = await formatDocument(source, "yaml");
  check(
    formatted === "# keep me\nkey: value\nlist:\n  - a\n  - b\n",
    "YAML is formatted with comments kept",
    JSON.stringify(formatted),
  );
  check((await formatDocument(formatted, "yaml")) === formatted, "formatting is idempotent");
}

console.log("\n=== word-sync ranges ===");
{
  // Word sync finds a row's words in these source ranges, so each must cover
  // exactly the text the tree shows for a plain scalar.
  const source = [
    "name: MDraft", //                       1
    "'quoted key': \"quoted value\"", //    2
    "base: &base", //                        3
    "  level: 3", //                         4
    "copy: *base", //                        5
    "list:", //                              6
    "  - first item", //                     7
    "text: |", //                            8
    "  block line one", //                   9
    "  block line two", //                  10
    "",
  ].join("\n");
  const root = buildYamlView(source).documents[0].root;
  const slice = (range) => (range ? source.slice(range[0], range[1]) : null);
  check(slice(find(root, "name").keyRange) === "name", "a plain key covers its text");
  check(slice(find(root, "name").valueRange) === "MDraft", "a plain value covers its text");
  check(
    slice(find(root, "quoted key").keyRange) === "'quoted key'" &&
      slice(find(root, "quoted key").valueRange) === '"quoted value"',
    "a quoted key and value cover their quotes too",
  );
  check(slice(find(root, "copy").valueRange) === "*base", "an alias covers its token");
  check(slice(find(root, "[0]").valueRange) === "first item", "a list item covers its text");
  check(find(root, "[0]").keyRange === undefined, "a list index is not source text");
  check(
    slice(find(root, "text").valueRange)?.includes("block line one\n  block line two"),
    "a block scalar covers its lines",
  );
  check(
    find(root, "base").valueRange === undefined && find(root, "list").valueRange === undefined,
    "a map or a list has no value range: its children carry theirs",
  );
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
if (failed.length > 0) process.exit(1);
