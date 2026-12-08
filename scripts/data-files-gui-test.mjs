// Plain text and YAML in the running application.
//
//   node scripts/data-files-gui-test.mjs <port>
//
// The harness launches MDraft with samples/data-files/notes.txt; this suite
// opens config.yaml itself. What it pins, per format:
//
//   - notes.txt: the preview is the text as written (no list, heading or
//     emphasis; line breaks and indentation kept), in blocks that carry
//     `data-line`, so a click lands on the source line and the source scroll
//     moves the preview.
//   - config.yaml: the tree types values, flags what YAML 1.1 reads
//     differently, an alias click lands on its anchor, a syntax error reaches
//     both the preview and the editor's lint gutter, and Format Document works.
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
      : [...document.querySelectorAll('#preview .yaml-key')].find((k) => k.textContent === key);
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

  // ---------------------------------------------------------------------------
  console.log("\n=== config.yaml ===");
  await openFile("config.yaml");
  check(
    await waitFor(`!!document.querySelector('#preview .yaml-preview .yaml-row')`),
    "the YAML tree renders",
  );
  const yaml = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#preview .yaml-row')];
    const row = (key) => rows.find((r) => r.querySelector(':scope > .yaml-key')?.textContent === key);
    const badges = (key) => [...(row(key)?.querySelectorAll('.yaml-badge') ?? [])].map((b) => b.textContent);
    return {
      retries: badges('retries'),
      enabled: badges('enabled'),
      mode: badges('mode'),
      started: badges('started'),
      merge: badges('<<'),
      block: row('description')?.querySelector('.yaml-block')?.textContent ?? null,
      alias: document.querySelector('#preview [data-jump-line]')?.dataset.jumpLine ?? null,
      anchored: document.querySelectorAll('#preview [data-line]').length,
      problems: document.querySelectorAll('#preview .yaml-problem').length,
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

  const yamlOriginal = await editorText();
  await setText("key: [1, 2\nother: value\n");
  const yamlError = await waitFor(
    `!!document.querySelector('#preview .yaml-problem-error')`,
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
} catch (error) {
  check(false, "the suite ran to the end", error instanceof Error ? error.message : String(error));
} finally {
  page.close();
}

console.log(`\n${total - failed}/${total} passed`);
process.exit(failed === 0 ? 0 : 1);
