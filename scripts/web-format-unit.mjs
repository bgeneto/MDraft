// Prettier as the JavaScript, CSS and JSON formatter.
//
//   node scripts/web-format-unit.mjs
//
// What these checks pin:
//
//   1. **Each source language is registered**, and AsciiDoc still is not.
//   2. **The output is formatted** with the repository's width and LF endings.
//   3. **JSON keeps its comments**: a JSONC-style config must not lose them.
//   4. **Idempotent.** Formatting twice equals formatting once.
//   5. **A syntax error fails the call** instead of returning mangled text, so
//      the document is left as it was.
//
// No application: the formatter runs under Node, straight from `src/`.

import { formatDocument, hasFormatter } from "../src/format/formatters.ts";

const checks = [];
function check(ok, label, detail = "") {
  checks.push({ ok, label, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

console.log("=== the formatters are registered ===");
for (const language of ["javascript", "css", "json"]) {
  check(hasFormatter(language), `${language} reports a formatter`);
}
check(hasFormatter("asciidoc") === false, "AsciiDoc still reports none");

const cases = [
  {
    language: "javascript",
    source:
      "const a={b:1,c:[1,2,3]}\nfunction f(x){return x*2}\nconst el=<div className='x'>hi</div>\n",
    expected:
      "const a = { b: 1, c: [1, 2, 3] };\nfunction f(x) {\n  return x * 2;\n}\n" +
      'const el = <div className="x">hi</div>;\n',
  },
  {
    language: "css",
    source: "a{color:red;margin:0 auto}\n@media (max-width:600px){a{color:blue}}\n",
    expected:
      "a {\n  color: red;\n  margin: 0 auto;\n}\n@media (max-width: 600px) {\n  a {\n    color: blue;\n  }\n}\n",
  },
  {
    language: "json",
    source: '{"name":"x",\n// keep me\n"list":[1,2,3],"nested":{"a":true}}',
    expected:
      '{\n  "name": "x",\n  // keep me\n  "list": [1, 2, 3],\n  "nested": { "a": true }\n}\n',
  },
];

console.log("\n=== formatting ===");
for (const { language, source, expected } of cases) {
  const formatted = await formatDocument(source, language);
  check(
    formatted === expected,
    `${language} is formatted`,
    formatted === expected ? "" : JSON.stringify(formatted),
  );
  check(
    (await formatDocument(formatted ?? "", language)) === formatted,
    `${language} formatting is idempotent`,
  );
}

console.log("\n=== a syntax error leaves the document alone ===");
for (const [language, broken] of [
  ["javascript", "function (\n"],
  ["css", "a { color: red;\n"],
  ["json", '{"a": }'],
]) {
  let threw = false;
  try {
    await formatDocument(broken, language);
  } catch {
    threw = true;
  }
  check(threw, `${language} syntax error rejects`);
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
if (failed.length > 0) process.exit(1);
