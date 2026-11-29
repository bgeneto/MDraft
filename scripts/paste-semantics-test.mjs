// Permanent semantic matrix for the rich-paste pipeline.
//
//   node scripts/paste-semantics-test.mjs
//
// Runs under Node 24 without building or launching the application.
// Every assertion evaluates an independent oracle (rendered DOM signature,
// expanded coordinate grid, target parser tree, or real CodeMirror transaction)
// rather than round-tripping through the reader under test.
//
// How to add a new generated case:
//   1. Express the property in terms of producer-agnostic synthetic HTML/markup
//      (no captured user content or external URLs).
//   2. Add the new dimension value to the relevant matrix array below or append
//      a dedicated invariant section with an independent oracle.
//   3. On failure, reduce the reported case to a minimal unit regression in
//      `scripts/paste-convert-test.mjs`.

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { EditorSelection, EditorState } from "@codemirror/state";
import { typstParser } from "codemirror-lang-typst/lezer";
import { parseFragment } from "parse5";
import ts from "typescript";
import { renderAsciidocChunks } from "../src/asciidoc-render.ts";
import { planPaste } from "../src/paste/index.ts";
import { readAsciidoc } from "../src/paste/read-asciidoc.ts";
import { readHtml } from "../src/paste/read-html.ts";
import { readLatex } from "../src/paste/read-latex.ts";
import { readMarkdown } from "../src/paste/read-markdown.ts";
import { readTypst } from "../src/paste/read-typst.ts";
import { renderAsciidoc } from "../src/paste/render-asciidoc.ts";
import { renderHtmlFragment } from "../src/paste/render-html.ts";
import { renderLatex } from "../src/paste/render-latex.ts";
import { renderMarkdown } from "../src/paste/render-markdown.ts";
import { renderTypst } from "../src/paste/render-typst.ts";
import { renderChunks } from "../src/preview-render.ts";

let passed = 0;
let total = 0;
function check(ok, label, detail = "") {
  total += 1;
  if (ok) passed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

const literalHtml = (text) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function descendants(node, tag) {
  return [
    ...(tag === "*" || node.nodeName === tag ? [node] : []),
    ...(node.childNodes ?? []).flatMap((child) => descendants(child, tag)),
  ];
}

function attr(node, key) {
  return node?.attrs?.find(({ name }) => name === key)?.value ?? null;
}

function textData(node) {
  if (!node) return "";
  if (node.nodeName === "#text") return node.value;
  return (node.childNodes ?? []).map(textData).join("");
}

const first = (dom, tag) => descendants(dom, tag)[0];

function renderedMarkdownDom(source) {
  const preview = renderChunks(source, { math: false });
  const html = preview.chunks
    .join("\n")
    .replace(
      /@@CODE(\d+)@@/g,
      (_, index) => `<code>${literalHtml(preview.codes[Number(index)]?.text ?? "")}</code>`,
    );
  return parseFragment(html);
}

async function renderedAsciidocDom(source) {
  const { chunks } = await renderAsciidocChunks(source, {
    baseDir: null,
    sourcePath: "",
    math: false,
  });
  return parseFragment(chunks.join("\n"));
}

const styledTags = new Map([
  ["b", "strong"],
  ["strong", "strong"],
  ["i", "em"],
  ["em", "em"],
  ["s", "del"],
  ["del", "del"],
  ["strike", "del"],
]);

function inlineSignature(dom, fromSource) {
  let normalized = "";
  const coverage = [];
  let pending = false;
  const visit = (node, styles) => {
    if (node.nodeName === "#text") {
      for (const char of node.value) {
        if (/[ \t\r\n\f]/.test(char)) {
          pending = true;
          continue;
        }
        if (pending && normalized.length > 0) normalized += " ";
        pending = false;
        normalized += char;
        if (!/\p{White_Space}/u.test(char)) {
          coverage.push([char, [...styles].sort().join(",")]);
        }
      }
      return;
    }
    const style =
      styledTags.get(node.nodeName) ??
      (attr(node, "class")?.split(/\s+/).includes("line-through") ? "del" : null);
    const nested = style ? new Set([...styles, style]) : styles;
    for (const child of node.childNodes ?? []) visit(child, nested);
  };
  const fragment = fromSource ? dom : (first(dom, "p") ?? dom);
  visit(fragment, new Set());
  return { text: normalized, coverage };
}

function expandedGrid(dom) {
  const rows = descendants(dom, "tr");
  const grid = rows.map(() => []);
  for (const [y, row] of rows.entries()) {
    let x = 0;
    for (const cell of (row.childNodes ?? []).filter(
      (node) => node.nodeName === "th" || node.nodeName === "td",
    )) {
      while (grid[y][x] !== undefined) x += 1;
      const colSpan = Number(attr(cell, "colspan") ?? 1);
      const rowSpan = Number(attr(cell, "rowspan") ?? 1);
      const lastRow =
        rowSpan === 0
          ? rows.findLastIndex((candidate) => candidate.parentNode === row.parentNode) + 1
          : Math.min(rows.length, y + rowSpan);
      for (let yy = y; yy < lastRow; yy += 1) {
        for (let xx = x; xx < x + colSpan; xx += 1) {
          if (grid[yy][xx] !== undefined) throw new Error("Rendered table overlaps cells");
          grid[yy][xx] = yy === y && xx === x ? textData(cell).trim() : "";
        }
      }
      x += colSpan;
    }
  }
  const columns = Math.max(0, ...grid.map((row) => row.length));
  return grid.map((row) => Array.from({ length: columns }, (_, column) => row[column] ?? ""));
}

console.log("=== generated inline emphasis matrix (2,310 cases) ===");
{
  const neighbors = [
    ["letters", "left", "right"],
    ["punct", "(", "!)"],
    ["wide", "東", "京"],
    ["arabic", "في", "قيد"],
    ["emoji", "🙂", "💡"],
    ["asterisk", "*", "*"],
  ];
  const variants = [
    ["word", "word"],
    ["colon-end", "Title:"],
    ["punct-start", "“quote"],
    ["punct-only", "!"],
  ];
  const spacings = [
    ["none", "", ""],
    ["both-in", " ", " "],
    ["right-in", "", " "],
    ["left-in", " ", ""],
    ["both-out", " ", " ", true],
    ["duplicate", " ", " ", true, true],
    ["nbsp", "\u00a0", "\u00a0"],
    ["nnbsp", "\u202f", "\u202f"],
    ["control", "\r\n", "\t"],
  ];
  const wrappers = [
    ["bold", "<b>", "</b>"],
    ["italic", "<i>", "</i>"],
    ["strike", "<del>", "</del>"],
    ["both", "<b><i>", "</i></b>"],
    ["same", "<b><strong>", "</strong></b>"],
  ];

  const singleFailures = { markdown: [], asciidoc: [] };
  let singleCases = 0;
  for (const [kind, open, close] of wrappers) {
    for (const [space, before, after, outside, duplicate] of spacings) {
      for (const [neighbor, left, right] of neighbors) {
        for (const [variant, body] of variants) {
          singleCases += 1;
          const fragment =
            "<p>" +
            literalHtml(left) +
            (outside ? before : "") +
            open +
            (outside && !duplicate ? "" : before) +
            literalHtml(body) +
            (outside && !duplicate ? "" : after) +
            close +
            (outside ? after : "") +
            literalHtml(right) +
            "</p>";
          const expected = inlineSignature(first(parseFragment(fragment), "p"), true);
          for (const lang of ["markdown", "asciidoc"]) {
            const result = await planPaste({ html: fragment, text: null, markdown: null }, lang);
            const dom =
              lang === "markdown"
                ? renderedMarkdownDom(result?.text ?? "")
                : await renderedAsciidocDom(result?.text ?? "");
            const actual = inlineSignature(dom, false);
            if (JSON.stringify(actual) !== JSON.stringify(expected)) {
              singleFailures[lang].push({
                id: [kind, space, neighbor, variant].join("/"),
                output: result?.text ?? null,
                expected: expected.text,
                actual: actual.text,
              });
            }
          }
        }
      }
    }
  }

  const adjacentFailures = { markdown: [], asciidoc: [] };
  let adjacentCases = 0;
  for (const [kindA, openA, closeA] of wrappers) {
    for (const [kindB, openB, closeB] of wrappers) {
      for (const space of ["", " ", "\u00a0"]) {
        adjacentCases += 1;
        const fragment = `<p>Left ${openA}north${closeA}${space}${openB}star${closeB} Right</p>`;
        const expected = inlineSignature(first(parseFragment(fragment), "p"), true);
        for (const lang of ["markdown", "asciidoc"]) {
          const result = await planPaste({ html: fragment, text: null, markdown: null }, lang);
          const dom =
            lang === "markdown"
              ? renderedMarkdownDom(result?.text ?? "")
              : await renderedAsciidocDom(result?.text ?? "");
          const actual = inlineSignature(dom, false);
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            adjacentFailures[lang].push({
              id: [kindA, kindB, space.codePointAt(0) ?? 0].join("/"),
              output: result?.text ?? null,
              expected: expected.text,
              actual: actual.text,
            });
          }
        }
      }
    }
  }

  for (const lang of ["markdown", "asciidoc"]) {
    check(
      singleCases === 1080 && singleFailures[lang].length === 0,
      `${lang}: all ${singleCases} generated emphasis/boundary/spacing cases match visible text and style coverage`,
      singleFailures[lang][0] ? JSON.stringify(singleFailures[lang][0]) : "",
    );
    check(
      adjacentCases === 75 && adjacentFailures[lang].length === 0,
      `${lang}: all ${adjacentCases} adjacent emphasis pair cases match visible text and style coverage`,
      adjacentFailures[lang][0] ? JSON.stringify(adjacentFailures[lang][0]) : "",
    );
  }
}

console.log("\n=== generated table coordinate matrix (140 cases) ===");
{
  const failures = { markdown: [], asciidoc: [] };
  let tables = 0;
  for (let width = 2; width <= 6; width += 1) {
    for (let column = 0; column < width; column += 1) {
      for (let colSpan = 1; column + colSpan <= width && colSpan <= 2; colSpan += 1) {
        for (const rowSpan of [2, 3]) {
          tables += 1;
          const header = Array.from({ length: width }, (_, x) => `H${x}`);
          const expected = [header];
          let markup = `<table><tr>${header.map((label) => `<th>${label}</th>`).join("")}</tr>`;
          for (let y = 0; y <= rowSpan; y += 1) {
            const row = [];
            markup += "<tr>";
            for (let x = 0; x < width; x += 1) {
              if (y === 0 && x === column) {
                markup += `<td colspan="${colSpan}" rowspan="${rowSpan}">Merged</td>`;
                row.push("Merged");
              } else if (y < rowSpan && x >= column && x < column + colSpan) {
                row.push("");
              } else {
                const value = `R${y}C${x}`;
                markup += `<td>${value}</td>`;
                row.push(value);
              }
            }
            markup += "</tr>";
            expected.push(row);
          }
          for (const lang of ["markdown", "asciidoc"]) {
            const result = await planPaste(
              { html: `${markup}</table>`, text: null, markdown: null },
              lang,
            );
            const dom =
              lang === "markdown"
                ? renderedMarkdownDom(result?.text ?? "")
                : await renderedAsciidocDom(result?.text ?? "");
            const actual = expandedGrid(dom);
            if (JSON.stringify(actual) !== JSON.stringify(expected)) {
              failures[lang].push({ width, column, colSpan, rowSpan, expected, actual });
            }
          }
        }
      }
    }
  }
  for (const lang of ["markdown", "asciidoc"]) {
    check(
      tables === 70 && failures[lang].length === 0,
      `${lang}: all ${tables} generated rowspan/colspan coordinate grids match`,
      failures[lang][0] ? JSON.stringify(failures[lang][0]) : "",
    );
  }
}

console.log("\n=== 25 direct reader -> IR -> writer semantic routes ===");
{
  const readers = {
    html: readHtml,
    markdown: readMarkdown,
    asciidoc: readAsciidoc,
    typst: readTypst,
    latex: readLatex,
  };
  const writers = {
    html: renderHtmlFragment,
    markdown: renderMarkdown,
    asciidoc: renderAsciidoc,
    typst: renderTypst,
    latex: renderLatex,
  };
  const samples = [
    ["html", "<h1>Audit</h1><p>A <b>signal</b> here.</p>"],
    ["markdown", "# Audit\n\nA **signal** here."],
    ["asciidoc", "= Audit\n:doctype: article\n\nA *signal* here."],
    ["typst", "= Audit\n\nA #strong[signal] here."],
    ["latex", "\\section{Audit}\n\nA \\textbf{signal} here."],
  ];

  const routeFailures = [];
  let routeCount = 0;
  for (const [source, input] of samples) {
    for (const [destination] of samples) {
      routeCount += 1;
      const ir = await readers[source](input);
      const output = writers[destination](ir);
      let ok = false;
      if (destination === "markdown" || destination === "asciidoc" || destination === "html") {
        const dom =
          destination === "markdown"
            ? renderedMarkdownDom(output)
            : destination === "asciidoc"
              ? await renderedAsciidocDom(output)
              : parseFragment(output);
        const visible = textData(dom).replace(/\s+/g, " ").trim();
        const strongs = descendants(dom, "strong").map((node) => textData(node).trim());
        ok =
          visible.includes("Audit") &&
          visible.includes("A signal here.") &&
          strongs.includes("signal");
      } else if (destination === "typst") {
        const tree = typstParser.parse(output);
        let hasHeading = false;
        let hasStrong = false;
        const walk = (node) => {
          if (node.name === "Heading") hasHeading = true;
          if (node.name === "Strong") hasStrong = true;
          for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
        };
        walk(tree.topNode);
        ok =
          hasHeading &&
          hasStrong &&
          output.includes("Audit") &&
          output.includes("signal") &&
          output.includes("here.");
      } else {
        ok = output.includes("\\section{Audit}") && output.includes("A \\textbf{signal} here.");
      }
      if (!ok) routeFailures.push({ source, destination, output });
    }
  }
  check(
    routeCount === 25 && routeFailures.length === 0,
    "all 25 reader -> IR -> writer routes preserve heading, prose and strong emphasis",
    routeFailures[0] ? JSON.stringify(routeFailures[0]) : "",
  );
}

console.log("\n=== editor insertion boundaries (real EditorState) ===");
{
  const editorPath = new URL("../src/editor.ts", import.meta.url);
  const code = readFileSync(editorPath, "utf8");
  const tree = ts.createSourceFile("editor.ts", code, ts.ScriptTarget.Latest, true);
  const wanted = new Set([
    "blockInsertSpec",
    "nativeTextSpec",
    "pastedInsertSpec",
    "pasteInsertionSpec",
  ]);
  const declarations = tree.statements.filter(
    (statement) => ts.isFunctionDeclaration(statement) && wanted.has(statement.name?.text),
  );
  if (declarations.length !== wanted.size) {
    throw new Error("Could not load real paste insertion functions from src/editor.ts");
  }
  const compiled = ts.transpileModule(
    declarations.map((decl) => decl.getText(tree).replace(/^export /, "")).join("\n") +
      "\nglobalThis.pasteInsertionSpec = pasteInsertionSpec;",
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText;
  const runtime = { EditorSelection };
  runInNewContext(compiled, runtime);
  const pasteInsertionSpec = runtime.pasteInsertionSpec;

  const applyInsertion = (state, insertion) => {
    const spec = pasteInsertionSpec(state, insertion);
    return spec ? state.update(spec).newDoc.toString() : state.doc.toString();
  };

  const boldSignal = await planPaste(
    { html: "<b>signal</b>", text: null, markdown: null },
    "markdown",
  );
  const twoSelections = EditorState.create({
    doc: "First a and b",
    selection: EditorSelection.create([EditorSelection.range(6, 7), EditorSelection.range(12, 13)]),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  });
  check(
    applyInsertion(twoSelections, { kind: "native", text: "signal" }) === "First signal and signal",
    "native paste replaces every selection",
  );
  check(
    applyInsertion(twoSelections, {
      kind: "pasted",
      text: boldSignal.text,
      block: boldSignal.block,
    }) === "First **signal** and **signal**",
    "rich inline paste replaces every selection",
  );

  const punctPaste = await planPaste(
    { html: "<strong>:signal</strong>", text: null, markdown: null },
    "markdown",
  );
  const afterWord = applyInsertion(
    EditorState.create({ doc: "First", selection: EditorSelection.cursor(5) }),
    { kind: "pasted", text: punctPaste.text, block: punctPaste.block },
  );
  const afterWordStrongs = descendants(renderedMarkdownDom(afterWord), "strong").map(textData);
  check(
    JSON.stringify(afterWordStrongs) === '[":signal"]',
    "inline punctuation-starting emphasis stays strong when inserted directly after a word",
    afterWord,
  );

  const blockPaste = await planPaste(
    { html: "<ul><li>One</li><li>Two</li></ul>", text: null, markdown: null },
    "markdown",
  );
  const midLine = applyInsertion(
    EditorState.create({ doc: "Before After", selection: EditorSelection.cursor(6) }),
    { kind: "pasted", text: blockPaste.text, block: blockPaste.block },
  );
  const midDom = renderedMarkdownDom(midLine);
  check(
    descendants(midDom, "li").length === 2 &&
      textData(midDom).includes("Before") &&
      textData(midDom).includes("After"),
    "block paste mid-line isolates the list without merging surrounding text",
    JSON.stringify(midLine),
  );
}

console.log("\n=== generated HTML list & container fidelity matrix ===");
{
  const expectedTree = [
    {
      text: "Alpha: Lead",
      children: [
        { text: "Alpha 1: Sub", children: [] },
        { text: "Alpha 2: Sub", children: [{ text: "Alpha 2a: Leaf", children: [] }] },
      ],
    },
    {
      text: "Beta: Lead",
      children: [{ text: "Beta 1: Sub", children: [] }],
    },
  ];

  const renderItemHtml = (text) => {
    const [head, rest] = text.split(": ");
    return `<b>${head}: </b>${rest}`;
  };

  const buildStandardList = (nodes) =>
    "<ul>" +
    nodes
      .map(
        (node) =>
          `<li>${renderItemHtml(node.text)}${node.children.length ? buildStandardList(node.children) : ""}</li>`,
      )
      .join("") +
    "</ul>";

  const buildSiblingList = (nodes) =>
    "<ul>" +
    nodes
      .map(
        (node) =>
          `<li>${renderItemHtml(node.text)}</li>${node.children.length ? buildSiblingList(node.children) : ""}`,
      )
      .join("") +
    "</ul>";

  const flattenTree = (nodes, depth = 0, out = []) => {
    for (const node of nodes) {
      out.push({ text: node.text, depth });
      flattenTree(node.children, depth + 1, out);
    }
    return out;
  };
  const flatNodes = flattenTree(expectedTree);

  const listVariants = [
    ["nested-li", buildStandardList(expectedTree)],
    ["gmail-sibling-ul", buildSiblingList(expectedTree)],
    [
      "aria-level",
      "<ul>" +
        flatNodes
          .map((item) => `<li aria-level="${item.depth + 1}">${renderItemHtml(item.text)}</li>`)
          .join("") +
        "</ul>",
    ],
    [
      "quill-indent",
      "<ul>" +
        flatNodes
          .map(
            (item) =>
              `<li${item.depth ? ` class="ql-indent-${item.depth}"` : ""}>${renderItemHtml(item.text)}</li>`,
          )
          .join("") +
        "</ul>",
    ],
    [
      "slack-data-indent",
      flatNodes
        .map(
          (item) =>
            `<ul data-indent="${item.depth}"><li data-stringify-indent="${item.depth}">${renderItemHtml(item.text)}</li></ul>`,
        )
        .join(""),
    ],
    [
      "word-mso-list",
      flatNodes
        .map(
          (item) =>
            `<p class="MsoListParagraph" style="mso-list:l0 level${item.depth + 1} lfo1">` +
            `<span style="mso-list:Ignore">·<span>&nbsp;&nbsp;</span></span>${renderItemHtml(item.text)}</p>`,
        )
        .join(""),
    ],
  ];

  const wrappers = [
    ["plain", (inner) => inner],
    [
      "docs-guid",
      (inner) => `<b style="font-weight:normal;" id="docs-internal-guid-matrix">${inner}</b>`,
    ],
    ["span", (inner) => `<span>${inner}</span>`],
    ["div-normal", (inner) => `<div style="font-weight: 400">${inner}</div>`],
  ];

  const ownItemText = (li) => {
    const out = [];
    const walk = (node) => {
      if (node.nodeName === "#text") {
        out.push(node.value);
        return;
      }
      if (node.nodeName === "ul" || node.nodeName === "ol") return;
      for (const child of node.childNodes ?? []) walk(child);
    };
    walk(li);
    return out.join("").replace(/\s+/g, " ").trim();
  };

  const extractListTree = (listNode) =>
    (listNode.childNodes ?? [])
      .filter((child) => child.nodeName === "li")
      .map((li) => {
        const childLists = descendants(li, "ul").filter((ul) => {
          let cursor = ul.parentNode;
          while (cursor && cursor !== li) {
            if (cursor.nodeName === "ul" || cursor.nodeName === "ol") return false;
            cursor = cursor.parentNode;
          }
          return true;
        });
        return {
          text: ownItemText(li),
          children: childLists.flatMap(extractListTree),
        };
      });

  const expectedJson = JSON.stringify(expectedTree);
  for (const [language, renderDom] of [
    ["markdown", renderedMarkdownDom],
    ["asciidoc", renderedAsciidocDom],
  ]) {
    let failures = 0;
    let firstFailure = null;
    let count = 0;
    for (const [variantName, listHtml] of listVariants) {
      for (const [wrapperName, wrapHtml] of wrappers) {
        count += 1;
        const html = wrapHtml(`<div style="font-weight: 400">Intro line.</div>${listHtml}`);
        const planned = await planPaste({ html, text: null, markdown: null }, language);
        const dom = await renderDom(planned?.text ?? "");
        const topUl = descendants(dom, "ul")[0];
        const actualTree = topUl ? extractListTree(topUl) : [];
        const introPresent = textData(dom).includes("Intro line.");
        if (!introPresent || JSON.stringify(actualTree) !== expectedJson) {
          failures += 1;
          firstFailure ??= JSON.stringify({
            case: `${language}/${variantName}/${wrapperName}`,
            output: planned?.text,
            actualTree,
          });
        }
      }
    }
    check(
      failures === 0,
      `${language}: all ${count} generated HTML list/container combinations match exact tree and text`,
      firstFailure,
    );
  }
}

console.log(`\n${passed}/${total} checks passed`);
process.exit(passed === total ? 0 : 1);
