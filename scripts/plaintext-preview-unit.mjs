// The plain-text preview: a `.txt` is shown as written.
//
//   node scripts/plaintext-preview-unit.mjs
//
// What these checks pin:
//
//   1. **Nothing is interpreted.** `-`, `#`, `*`, `>` and `<script>` stay text.
//   2. **Every line survives**, with its spaces, in order; blank lines too.
//   3. **Anchors cover each line exactly once**, so scroll sync and
//      click-to-source land on the right block.
//   4. **A large file stays small in the DOM**: blocks are capped.
//   5. **`.txt` is plain text**, not Markdown, wherever a language is chosen.
//
// No application and no DOM: the block splitter is pure, and the renderer is
// exercised through a minimal element stub.

import {
  PLAINTEXT_BLOCK_LINES,
  plaintextBlocks,
  renderPlaintextInto,
} from "../src/plaintext-preview.ts";
import { LANGUAGE_LABEL, languageForExtension } from "../src/paste/detect-document.ts";
import { hasFormatter } from "../src/format/formatters.ts";

const checks = [];
function check(ok, label, detail = "") {
  checks.push({ ok, label, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

/** Rebuild the source from the blocks' own text and line numbers. */
function joined(blocks, source) {
  return blocks.map((block) => source.slice(block.src0, block.src1)).join("");
}

console.log("=== the language ===");
check(languageForExtension("livro.txt") === "plaintext", ".txt is plain text");
check(languageForExtension("NOTES.TEXT") === "plaintext", ".text is plain text");
check(languageForExtension("notes.md") === "markdown", ".md is still Markdown");
check(LANGUAGE_LABEL.plaintext === "Plain Text", "the status bar names it Plain Text");
check(hasFormatter("plaintext") === false, "plain text has no formatter");

console.log("\n=== nothing is interpreted ===");
{
  const source =
    "- Página 11 -\n- Página 12 -\nINTRODUÇÃO AO ESTUDO\n# not a heading\n*not emphasis*\n> not a quote\n<script>alert(1)</script>\n";
  const blocks = plaintextBlocks(source);
  const text = blocks.map((block) => block.text).join("\n");
  check(
    text === source.slice(0, -1),
    "the blocks' text is the source, minus the final newline",
    JSON.stringify(text),
  );
  check(joined(blocks, source) === source, "the source ranges tile the whole file");
}

console.log("\n=== lines, spaces and blank lines ===");
{
  const source = "first   paragraph\n  indented line\n\n\nsecond\n\tafter a tab\n";
  const blocks = plaintextBlocks(source);
  check(blocks.length === 2, "two paragraphs make two blocks", String(blocks.length));
  check(
    blocks[0].text === "first   paragraph\n  indented line\n\n" &&
      blocks[0].line === 1 &&
      blocks[0].lineEnd === 4,
    "a block keeps its spaces and the blank lines after it",
    JSON.stringify(blocks[0]),
  );
  check(
    blocks[1].text === "second\n\tafter a tab" && blocks[1].line === 5 && blocks[1].lineEnd === 6,
    "the next block starts on its own line",
    JSON.stringify(blocks[1]),
  );
  check(plaintextBlocks("").length === 0, "an empty file has no blocks");
  const leading = plaintextBlocks("\n\ntext");
  check(
    leading.length === 2 &&
      leading[0].line === 1 &&
      leading[0].lineEnd === 2 &&
      leading[1].line === 3 &&
      leading[1].text === "text",
    "leading blank lines form their own block before the first paragraph",
    JSON.stringify(leading),
  );
  const noFinal = plaintextBlocks("a\nb");
  check(
    noFinal.length === 1 && noFinal[0].text === "a\nb" && noFinal[0].src1 === 3,
    "a file without a final newline",
  );
}

console.log("\n=== anchors ===");
{
  const lines = [];
  for (let index = 0; index < 1000; index++) lines.push(index % 7 === 0 ? "" : `line ${index}`);
  const source = `${lines.join("\n")}\n`;
  const blocks = plaintextBlocks(source);
  let expected = 1;
  let contiguous = true;
  for (const block of blocks) {
    if (block.line !== expected || block.lineEnd < block.line) contiguous = false;
    expected = block.lineEnd + 1;
  }
  check(contiguous && expected === 1001, "every line belongs to exactly one block, in order");
  check(joined(blocks, source) === source, "the ranges tile the source");
}

console.log("\n=== a large file ===");
{
  const source = `${Array.from({ length: 100_000 }, (_, index) => `verse ${index}`).join("\n")}\n`;
  const started = performance.now();
  const blocks = plaintextBlocks(source);
  const elapsed = performance.now() - started;
  check(
    blocks.length <= Math.ceil(100_000 / PLAINTEXT_BLOCK_LINES) + 1,
    "100 000 lines without blank lines stay within the block cap",
    `${blocks.length} blocks`,
  );
  check(
    blocks.every((block) => block.lineEnd - block.line + 1 <= PLAINTEXT_BLOCK_LINES),
    "no block exceeds the cap",
  );
  check(elapsed < 1000, "splitting takes under a second", `${elapsed.toFixed(0)} ms`);
}

console.log("\n=== the renderer ===");
{
  // The smallest element the renderer uses: it only creates divs and sets
  // className, dataset, textContent and children.
  class Element {
    constructor() {
      this.children = [];
      this.dataset = {};
      this.className = "";
      this.textContent = "";
      this.ownerDocument = documentStub;
    }
    append(child) {
      this.children.push(child);
    }
    replaceChildren(...children) {
      this.children = children;
    }
  }
  const documentStub = { createElement: () => new Element() };
  const host = new Element();
  const source = "<b>not bold</b>\n\nlast";
  const result = renderPlaintextInto(host, source);
  const root = host.children[0];
  const [first, second] = root.children;
  check(
    root.className === "plaintext-preview",
    "a single plain-text root replaces the host's content",
  );
  check(
    first.textContent === "<b>not bold</b>\n\n" &&
      first.dataset.line === "1" &&
      first.dataset.lineEnd === "2",
    "markup is set as text, and a trailing blank line gets its extra newline",
    JSON.stringify(first.textContent),
  );
  check(
    second.textContent === "last" && second.dataset.b === "1",
    "blocks are numbered for the word map",
  );
  check(result.linesMapped && result.blocks.length === 2, "two blocks are mapped");
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
if (failed.length > 0) process.exit(1);
