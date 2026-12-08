// Plain text, YAML and JSON in the running application.
//
//   node scripts/data-files-gui-test.mjs <port>
//
// The harness launches MDraft with samples/data-files/notes.txt; this suite
// opens config.yaml and catalog.json itself. What it pins, per format:
//
//   - notes.txt: the preview is the text as written (no list, heading or
//     emphasis; line breaks and indentation kept), in blocks that carry
//     `data-line`, so a click lands on the source line and the source scroll
//     moves the preview.
//   - config.yaml: the tree types values, flags what YAML 1.1 reads
//     differently, an alias click lands on its anchor, a syntax error reaches
//     both the preview and the editor's lint gutter, and Format Document works.
//   - catalog.json: the same tree for JSONC, with the comment summarised, the
//     duplicate key warned, and Format Document.
//
// Edits stay in the buffer; nothing is saved, so the fixtures never change.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { openPage, sleep } from "./cdp-page.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(repo, "samples", "data-files");
const port = process.argv[2] ?? "9222";
const page = await openPage(port);
const evaluate = (expression) => page.evaluate(expression);
const invoke = (command, args = {}) =>
  evaluate(
    `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}).then(JSON.stringify)`,
  ).then((text) => (text === undefined ? undefined : JSON.parse(text)));

let failed = 0;
let total = 0;
function check(ok, label, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}
async function waitFor(expression, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(expression)) return true;
    } catch {
      // The preview may be swapping its DOM.
    }
    await sleep(120);
  }
  return false;
}

/** Poll `read` until it returns `expected`; the last value read. */
async function waitForValue(read, expected, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  let value = await read();
  while (value !== expected && Date.now() < deadline) {
    await sleep(120);
    value = await read();
  }
  return value;
}

const VIEW = "document.querySelector('.cm-content').cmTile.root.view";
const tab = (name) =>
  `[...document.querySelectorAll('.doc-tab')].find((t) => t.querySelector('.doc-tab-name')?.textContent === ${JSON.stringify(name)})`;
async function menu(id) {
  await invoke("plugin:event|emit", { event: "menu", payload: id });
  await sleep(300);
}
async function openFile(name) {
  await invoke("plugin:event|emit", { event: "open-files", payload: [path.join(fixtures, name)] });
  const opened = await waitFor(`${tab(name)}?.getAttribute('aria-selected') === 'true'`);
  check(opened, `${name} opens in its own tab`);
  await sleep(400);
}
const editorText = () => evaluate(`${VIEW}.state.doc.toString()`);
const caretLine = () =>
  evaluate(
    `(() => { const v = ${VIEW}; return v.state.doc.lineAt(v.state.selection.main.head).number; })()`,
  );
async function setText(text) {
  await evaluate(
    `(() => { const v = ${VIEW}; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(text)} } }); })()`,
  );
}
/** Press on a preview element, as a click does; returns the line it named. */
async function pressPreview(selector, key = null) {
  return evaluate(`(() => {
    const key = ${JSON.stringify(key)};
    const target = key === null
      ? document.querySelector('#preview ${selector}')
      : [...document.querySelectorAll('#preview .tree-key')].find((k) => k.textContent === key);
    if (!target) return null;
    const box = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: box.left + 2, clientY: box.top + 2 }));
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: box.left + 2, clientY: box.top + 2 }));
    const named = target.closest('[data-jump-line], [data-line]');
    return Number(named.dataset.jumpLine ?? named.dataset.line);
  })()`);
}
/** Scroll the source to its end; true when the preview followed. */
async function sourceScrollMovesPreview() {
  await evaluate(`${VIEW}.scrollDOM.scrollTop = 0`);
  await sleep(400);
  await evaluate(`document.getElementById('preview-pane').scrollTop = 0`);
  await sleep(400);
  // Scroll the way a wheel does, in steps, so each one is a user scroll.
  for (let step = 0; step < 6; step++) {
    await evaluate(`${VIEW}.scrollDOM.scrollTop += 250`);
    await sleep(120);
  }
  return waitFor(`document.getElementById('preview-pane').scrollTop > 200`, 5_000);
}

/** The words the preview paints for the source selection, joined. */
const paintedText = () =>
  evaluate(`(() => {
    const h = CSS.highlights?.get("mdraft-sync") ?? CSS.highlights?.get("mdraft-sync-peak");
    return h ? [...h].map((r) => r.toString()).join("") : "";
  })()`);
/** The text of the preview element holding the first painted word. */
const paintedContext = () =>
  evaluate(`(() => {
    const h = CSS.highlights?.get("mdraft-sync") ?? CSS.highlights?.get("mdraft-sync-peak");
    const range = h ? [...h][0] : null;
    return range ? range.startContainer.parentElement.closest("[data-line]")?.textContent ?? "" : "";
  })()`);
/** Select `word` in the source, inside the first occurrence of `context`. */
async function selectSourceWord(context, word) {
  await evaluate(`(() => {
    const v = ${VIEW};
    const text = v.state.doc.toString();
    const at = text.indexOf(${JSON.stringify(context)}) + ${JSON.stringify(context)}.indexOf(${JSON.stringify(word)});
    v.focus();
    v.dispatch({ selection: { anchor: at, head: at + ${word.length} }, userEvent: "select", scrollIntoView: true });
  })()`);
}
/**
 * Select `word` in the preview, inside the first text node whose text contains
 * `context`; returns the source line the editor marks, or null. The editor
 * draws only the lines on screen, so `sourceContext` is scrolled into view first.
 */
async function selectPreviewWord(context, word, sourceContext = context) {
  await evaluate(`(() => {
    const v = ${VIEW};
    const at = v.state.doc.toString().indexOf(${JSON.stringify(sourceContext)});
    v.dispatch({ effects: v.constructor.scrollIntoView(at, { y: "center" }) });
  })()`);
  await sleep(300);
  await evaluate(`(() => {
    const walker = document.createTreeWalker(document.getElementById('preview'), NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && !node.textContent.includes(${JSON.stringify(context)})) node = walker.nextNode();
    const at = node.textContent.indexOf(${JSON.stringify(context)}) + ${JSON.stringify(context)}.indexOf(${JSON.stringify(word)});
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + ${word.length});
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  })()`);
  const marked = await waitFor(
    `[...document.querySelectorAll('.cm-sync-word')].map((m) => m.textContent).join('') === ${JSON.stringify(word)}`,
    5_000,
  );
  const line = marked
    ? await evaluate(
        `(() => { const v = ${VIEW}; const mark = document.querySelector('.cm-sync-word'); return v.state.doc.lineAt(v.posAtDOM(mark)).number; })()`,
      )
    : null;
  await evaluate(`window.getSelection().removeAllRanges()`);
  return line;
}
const sourceLineOf = (context) =>
  evaluate(
    `(() => { const v = ${VIEW}; return v.state.doc.lineAt(v.state.doc.toString().indexOf(${JSON.stringify(context)})).number; })()`,
  );
try {
  check(await waitFor(`!!document.querySelector('.cm-content')`, 30_000), "the editor is ready");
  await menu("view.split");
  await waitFor(`document.querySelector('.app').classList.contains('mode-split')`);

  // ---------------------------------------------------------------------------
  console.log("=== notes.txt ===");
  const textReady = await waitFor(`!!document.querySelector('#preview .plaintext-preview')`);
  check(textReady, "a .txt file gets the plain-text preview");
  const text = await evaluate(`(() => {
    const host = document.querySelector('#preview .plaintext-preview');
    return {
      markup: host.querySelectorAll('li, ul, ol, h1, h2, em, strong, p').length,
      blocks: host.querySelectorAll('[data-line]').length,
      shown: [...host.querySelectorAll('.plaintext-block')].map((b) => b.textContent).join(''),
      whiteSpace: getComputedStyle(host.querySelector('.plaintext-block')).whiteSpace,
    };
  })()`);
  const source = await editorText();
  check(text.markup === 0, "dashes, stars and hashes stay text", `${text.markup} markup elements`);
  check(
    text.shown.replace(/\n+$/, "") === source.replace(/\n+$/, ""),
    "the preview shows the source character for character",
  );
  check(text.whiteSpace === "pre-wrap", "line breaks and indentation are kept", text.whiteSpace);
  check(text.blocks >= 10, "the text is split into anchored blocks", `${text.blocks} blocks`);
  const textLine = await pressPreview(".plaintext-block:nth-child(6)");
  await sleep(200);
  const textCaret = await caretLine();
  check(
    textLine > 1 && textCaret === textLine,
    "a click on a block puts the caret on its line",
    `block ${textLine}, caret ${textCaret}`,
  );
  check(await sourceScrollMovesPreview(), "scrolling the source scrolls the preview");

  // Word sync: the preview is the text itself, so a word selected on either
  // side is painted on the other, as in Markdown.
  check(
    await waitFor(`window.__mdraftDebug?.wordMapDoneAt != null`, 10_000),
    "the word map is built for plain text",
  );
  await selectSourceWord("of a poem", "poem");
  const painted = await waitForValue(paintedText, "poem");
  check(painted === "poem", "a word selected in the source is painted in the preview", painted);
  const textMark = await selectPreviewWord("line two keeps", "keeps");
  check(
    textMark === (await sourceLineOf("line two keeps")),
    "a word selected in the preview is marked on its source line",
    String(textMark),
  );

  // ---------------------------------------------------------------------------
  console.log("\n=== config.yaml ===");
  await openFile("config.yaml");
  check(
    await waitFor(`!!document.querySelector('#preview .yaml-preview .tree-row')`),
    "the YAML tree renders",
  );
  const yaml = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#preview .tree-row')];
    const row = (key) => rows.find((r) => r.querySelector(':scope > .tree-key')?.textContent === key);
    const badges = (key) => [...(row(key)?.querySelectorAll('.tree-badge') ?? [])].map((b) => b.textContent);
    return {
      retries: badges('retries'),
      enabled: badges('enabled'),
      mode: badges('mode'),
      started: badges('started'),
      merge: badges('<<'),
      block: row('description')?.querySelector('.tree-block')?.textContent ?? null,
      alias: document.querySelector('#preview [data-jump-line]')?.dataset.jumpLine ?? null,
      anchored: document.querySelectorAll('#preview [data-line]').length,
      problems: document.querySelectorAll('#preview .tree-problem').length,
    };
  })()`);
  check(yaml.retries.includes("int"), "an integer is typed int", yaml.retries.join(", "));
  check(
    yaml.enabled.includes("string") && yaml.enabled.some((b) => /YAML 1\.1 .*boolean true/.test(b)),
    "`yes` is a string, with the YAML 1.1 boolean hint",
    yaml.enabled.join(", "),
  );
  check(
    yaml.mode.some((b) => /octal: 493/.test(b)),
    "`0755` carries the octal hint",
    yaml.mode.join(", "),
  );
  check(
    yaml.started.some((b) => /number 750/.test(b)),
    "`12:30` carries the sexagesimal hint",
    yaml.started.join(", "),
  );
  check(yaml.merge.includes("merge"), "a merge key is marked", yaml.merge.join(", "));
  check(
    yaml.block === "A block scalar\non two lines\n",
    "a block scalar keeps its lines",
    JSON.stringify(yaml.block),
  );
  check(yaml.problems === 0, "a valid file shows no problems");
  check(yaml.anchored > 100, "every row carries a source line", `${yaml.anchored} anchors`);
  const aliasLine = await pressPreview("[data-jump-line]");
  await sleep(200);
  const aliasCaret = await caretLine();
  check(
    aliasLine === 2 && aliasCaret === 2,
    "a click on an alias lands on its anchor",
    `caret ${aliasCaret}`,
  );
  const yamlRowLine = await pressPreview("", "description");
  await sleep(200);
  check(
    yamlRowLine > 2 && (await caretLine()) === yamlRowLine,
    "a click on a row lands on its line",
    `row ${yamlRowLine}`,
  );
  check(await sourceScrollMovesPreview(), "scrolling the source scrolls the tree");

  // Word sync: every key and value is source text with its exact range.
  await selectSourceWord("label: item 42", "item");
  const yamlPainted = await waitForValue(paintedText, "item", 10_000);
  check(
    yamlPainted === "item",
    "a value word selected in the source is painted in the tree",
    yamlPainted,
  );
  check(
    /label.*item 42/.test(await paintedContext()),
    "the paint is on that row, not another 'item'",
  );
  await selectSourceWord("description: |", "description");
  check((await waitForValue(paintedText, "description")) === "description", "a key is painted too");
  await evaluate(
    `(() => { const row = [...document.querySelectorAll('#preview details')].find((d) => d.querySelector(':scope > summary .tree-key')?.textContent === 'service'); row.open = false; })()`,
  );
  await selectSourceWord("A block scalar", "scalar");
  check(
    (await waitForValue(paintedText, "scalar")) === "scalar" &&
      (await evaluate(
        `[...document.querySelectorAll('#preview details')].find((d) => d.querySelector(':scope > summary .tree-key')?.textContent === 'service').open`,
      )),
    "a word in a collapsed node opens it and is painted",
  );
  const yamlMark = await selectPreviewWord("item 42", "item", "label: item 42");
  check(
    yamlMark === (await sourceLineOf("label: item 42")),
    "a word selected in the tree is marked on its source line",
    String(yamlMark),
  );
  const badgeMark = await evaluate(`(() => {
    const badge = document.querySelector('#preview .tree-badge-hint');
    const range = document.createRange();
    range.selectNodeContents(badge);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return true;
  })()`);
  await sleep(600);
  check(
    badgeMark && (await evaluate(`document.querySelectorAll('.cm-sync-word').length`)) === 0,
    "a hint badge is not source text and marks nothing",
  );
  await evaluate(`window.getSelection().removeAllRanges()`);

  const yamlOriginal = await editorText();
  await setText("key: [1, 2\nother: value\n");
  const yamlError = await waitFor(
    `!!document.querySelector('#preview .tree-problem-error')`,
    8_000,
  );
  check(yamlError, "a syntax error is shown in the preview");
  check(
    await waitFor(`!!document.querySelector('.cm-lint-marker-error')`, 8_000),
    "a syntax error reaches the editor's lint gutter",
  );
  await setText("key:    value\nlist:\n    - 1\n    - 2\n");
  await sleep(300);
  await menu("format.document");
  const yamlFormatted = await waitFor(
    `${VIEW}.state.doc.toString() === "key: value\\nlist:\\n  - 1\\n  - 2\\n"`,
    10_000,
  );
  check(yamlFormatted, "Format Document formats YAML", JSON.stringify(await editorText()));
  await setText(yamlOriginal);

  // ---------------------------------------------------------------------------
  console.log("\n=== catalog.json ===");
  await openFile("catalog.json");
  check(
    await waitFor(`!!document.querySelector('#preview .json-preview .tree-row')`),
    "the JSON tree renders",
  );
  const json = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#preview .tree-row')];
    const row = (key) => rows.find((r) => r.querySelector(':scope > .tree-key')?.textContent === key);
    const badges = (key) => [...(row(key)?.querySelectorAll('.tree-badge') ?? [])].map((b) => b.textContent);
    return {
      root: document.querySelector('#preview .json-preview > .tree-document .tree-row .tree-badge')?.textContent ?? null,
      items: badges('items'),
      big: badges('big'),
      notes: [...document.querySelectorAll('#preview .tree-problem-info')].map((p) => p.textContent),
      warnings: [...document.querySelectorAll('#preview .tree-problem-warning')].map((p) => p.textContent),
      errors: document.querySelectorAll('#preview .tree-problem-error').length,
    };
  })()`);
  check(
    /^object · 6$/.test(json.root ?? ""),
    "the root is an object of six entries (the duplicate listed twice)",
    json.root,
  );
  check(json.items.includes("array · 60"), "an array counts its items", json.items.join(", "));
  check(
    json.big.some((b) => /precision/.test(b)),
    "a large integer warns about precision",
    json.big.join(", "),
  );
  check(
    json.notes.some((n) => /comment/i.test(n)),
    "the JSONC comment is summarised as a note",
    json.notes.join(" | "),
  );
  check(
    json.warnings.some((w) => /Duplicate key "name"/.test(w)),
    "the duplicate key is a warning",
    json.warnings.join(" | "),
  );
  check(json.errors === 0, "JSONC is not an error");
  const jsonRowLine = await pressPreview("", "version");
  await sleep(200);
  check(
    jsonRowLine > 1 && (await caretLine()) === jsonRowLine,
    "a click on a row lands on its line",
    `row ${jsonRowLine}`,
  );
  check(await sourceScrollMovesPreview(), "scrolling the source scrolls the tree");

  // Word sync, as in YAML.
  await selectSourceWord('"label": "item 42"', "item");
  const jsonPainted = await waitForValue(paintedText, "item", 10_000);
  check(
    jsonPainted === "item",
    "a value word selected in the source is painted in the tree",
    jsonPainted,
  );
  check(
    /label.*item 42/.test(await paintedContext()),
    "the paint is on that row, not another 'item'",
  );
  const jsonMark = await selectPreviewWord("item 42", "42", '"label": "item 42"');
  check(
    jsonMark === (await sourceLineOf('"label": "item 42"')),
    "a word selected in the tree is marked on its source line",
    String(jsonMark),
  );

  const jsonOriginal = await editorText();
  await setText('{"a": 1,\n "b": }\n');
  check(
    await waitFor(`!!document.querySelector('#preview .tree-problem-error')`, 8_000),
    "a syntax error is shown in the preview",
  );
  check(
    await waitFor(`!!document.querySelector('.cm-lint-marker-error')`, 8_000),
    "a syntax error reaches the editor's lint gutter",
  );
  await setText('{"a":1,"b":[1,2]}');
  await sleep(300);
  await menu("format.document");
  const jsonFormatted = await waitFor(
    `${VIEW}.state.doc.toString() === '{ "a": 1, "b": [1, 2] }\\n'`,
    10_000,
  );
  check(jsonFormatted, "Format Document formats JSON", JSON.stringify(await editorText()));
  await setText(jsonOriginal);
} catch (error) {
  check(false, "the suite ran to the end", error instanceof Error ? error.message : String(error));
} finally {
  page.close();
}

console.log(`\n${total - failed}/${total} passed`);
process.exit(failed === 0 ? 0 : 1);
