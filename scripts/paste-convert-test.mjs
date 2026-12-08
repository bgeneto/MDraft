// Conversion matrix for the rich-paste pipeline.
//
//   node scripts/paste-convert-test.mjs
//
// This layer runs without the application. The paste core imports only ordinary
// packages (`marked`, `parse5`, `katex`, `codemirror-lang-typst/lezer`), and Node
// 24 strips the TypeScript types, so the modules are imported as-is.
//
// What it is for: the conversion rules are pure decisions, and a CDP test cannot
// cheaply cover every reader/writer pair. This suite pins the matrix, the
// destination resolution and the escaping before the UI layer sees it.

import {
  chooseSource,
  isHtmlSource,
  detectDocumentSyntax,
  detectTextSyntax,
  isJsonDocument,
  scoreCss,
  scoreJavascript,
  scoreLatex,
  scoreTypst,
} from "../src/paste/detect.ts";
import {
  CANONICAL_EXTENSION,
  DETECTION_SAMPLE,
  LANGUAGE_EXTENSIONS,
  LANGUAGE_LABEL,
  documentType,
  languageForExtension,
  resolvePasteDestination,
  suggestSave,
} from "../src/paste/detect-document.ts";
import { planPaste } from "../src/paste/index.ts";
import { imageSyntaxFor } from "../src/image-syntax.ts";
import {
  analyzeMath,
  escapeMarkdownCurrency,
  markdownProseSelection,
} from "../src/math-delimiters.ts";
import { readMarkdown } from "../src/paste/read-markdown.ts";
import { readHtml } from "../src/paste/read-html.ts";
import { readAsciidoc } from "../src/paste/read-asciidoc.ts";
import { readTypst } from "../src/paste/read-typst.ts";
import { readLatex } from "../src/paste/read-latex.ts";
import { translateTexToTypst, translateTypstToTex } from "../src/paste/math.ts";
import { renderMarkdown } from "../src/paste/render-markdown.ts";
import { renderTypst } from "../src/paste/render-typst.ts";
import { renderAsciidoc } from "../src/paste/render-asciidoc.ts";
import { detectLatexPackages, escapeLatex, renderLatex } from "../src/paste/render-latex.ts";
import { renderHtmlFragment } from "../src/paste/render-html.ts";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { marked } from "marked";
import { parseFragment } from "parse5";
import { renderAsciidocChunks } from "../src/asciidoc-render.ts";
import { renderChunks } from "../src/preview-render.ts";
import ts from "typescript";

let passed = 0;
let total = 0;
function check(ok, label, detail = "") {
  total += 1;
  if (ok) passed += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

function payload(html = null, text = null, markdown = null) {
  return { html, text, markdown };
}

console.log("=== destination resolution ===");
{
  const saved = resolvePasteDestination({
    saved: true,
    language: "markdown",
    buffer: "= Typst looking\n#set text(size: 9pt)",
  });
  check(
    saved.language === "markdown" && !saved.detected,
    "a saved file ignores its content",
    saved.language,
  );

  const typst = resolvePasteDestination({
    saved: false,
    language: "markdown",
    buffer: "= A Typst title\n\n#set text(size: 10pt)\n\n- one\n- two",
  });
  check(
    typst.language === "typst" && typst.detected,
    "unsaved Typst content beats a Markdown default",
    typst.language,
  );

  const markdown = resolvePasteDestination({
    saved: false,
    language: "typst",
    buffer: "# A Markdown title\n\nA **bold** sentence and [a link](https://example.com).",
  });
  check(
    markdown.language === "markdown" && markdown.detected,
    "unsaved Markdown content beats a Typst default",
    markdown.language,
  );

  const html = resolvePasteDestination({
    saved: false,
    language: "markdown",
    buffer: "<h1>Title</h1>\n<p>Hello</p>",
  });
  check(
    html.language === "html" && html.detected,
    "an HTML-looking buffer detects HTML",
    html.language,
  );

  const blank = resolvePasteDestination({ saved: false, language: "typst", buffer: "   \n\n" });
  check(
    blank.language === "typst" && blank.fallback,
    "a blank buffer falls back to the default",
    blank.language,
  );

  const ambiguous = resolvePasteDestination({
    saved: false,
    language: "markdown",
    buffer: "A sentence.\n\n- one\n- two\n\nA little math $x^2$.",
  });
  check(
    ambiguous.language === "markdown" && ambiguous.fallback,
    "shared constructs fall back",
    ambiguous.language,
  );

  const fenced = resolvePasteDestination({
    saved: false,
    language: "markdown",
    buffer: "Prose.\n\n```typst\n= not a heading\n#set text(size: 9pt)\n```\n",
  });
  check(
    fenced.language === "markdown" && fenced.fallback,
    "a code sample cannot classify the document",
    fenced.language,
  );
}

console.log("\n=== save suggestion ===");
{
  // `main.ts` maps Default File Extension to the language a new document starts
  // in and passes both here; these calls use the same pairs.
  const suggest = (buffer, options = {}) =>
    suggestSave({
      path: null,
      language: "markdown",
      defaultExtension: "md",
      defaultLanguage: "markdown",
      ...options,
      buffer,
    });

  const saved = suggest("# A Markdown title\n\nA **bold** sentence.", {
    path: "C:/docs/paper.typ",
    language: "typst",
  });
  check(
    saved.language === "typst" && saved.extension === null,
    "a saved file keeps its own path and language",
    `${saved.language}/${saved.extension}`,
  );

  const typst = suggest("= A Typst title\n\n#set text(size: 10pt)\n\n- one\n- two");
  check(
    typst.language === "typst" && typst.extension === "typ",
    "untitled Typst content suggests .typ",
    `${typst.language}/${typst.extension}`,
  );

  const markdown = suggest(
    "# A Markdown title\n\nA **bold** sentence and [a link](https://example.com).",
    { language: "typst", defaultExtension: "typ", defaultLanguage: "typst" },
  );
  check(
    markdown.language === "markdown" && markdown.extension === "md",
    "untitled Markdown content beats a Typst default",
    `${markdown.language}/${markdown.extension}`,
  );

  const html = suggest("<h1>Title</h1>\n<p>Hello</p>", {
    language: "typst",
    defaultExtension: "typ",
    defaultLanguage: "typst",
  });
  check(
    html.language === "html" && html.extension === "html",
    "untitled HTML content suggests .html",
    `${html.language}/${html.extension}`,
  );

  const asciidoc = suggest(
    "= A book\n:doctype: book\n:toc:\n\nNOTE: Keep this.\n\nimage::cover.png[Cover]",
  );
  check(
    asciidoc.language === "asciidoc" && asciidoc.extension === "adoc",
    "untitled AsciiDoc content suggests .adoc",
    `${asciidoc.language}/${asciidoc.extension}`,
  );

  const blank = suggest("   \n\n", {
    language: "typst",
    defaultExtension: "typ",
    defaultLanguage: "typst",
  });
  check(
    blank.language === "typst" && blank.extension === "typ",
    "a blank buffer keeps the configured default",
    `${blank.language}/${blank.extension}`,
  );

  const preference = suggest("# Title\n\nA **bold** sentence.", {
    defaultExtension: "markdown",
  });
  check(
    preference.language === "markdown" && preference.extension === "markdown",
    "the reader's own Markdown spelling survives",
    `${preference.language}/${preference.extension}`,
  );

  // A plain-text default starts the buffer as plain text; Markdown typed into
  // it is offered as `.md`, because a `.txt` would reopen without its markup.
  const plainDefault = {
    language: "plaintext",
    defaultExtension: "txt",
    defaultLanguage: "plaintext",
  };
  const text = suggest("# Title\n\nA **bold** sentence.", plainDefault);
  check(
    text.language === "markdown" && text.extension === "md",
    "detected Markdown under a plain-text default is offered as .md",
    `${text.language}/${text.extension}`,
  );
  const prose = suggest("Just a sentence.", plainDefault);
  check(
    prose.language === "plaintext" && prose.extension === "txt",
    "undetected prose under a plain-text default stays .txt",
    `${prose.language}/${prose.extension}`,
  );

  const tie = suggest("= Title\n\nA sentence.");
  check(
    tie.language === "markdown" && tie.extension === "md",
    "a bare title is not a recommendation",
    `${tie.language}/${tie.extension}`,
  );

  const fenced = suggest("Prose.\n\n```typst\n= not a heading\n#set text(size: 9pt)\n```\n");
  check(
    fenced.language === "markdown" && fenced.extension === "md",
    "a fenced Typst sample cannot classify the buffer",
    `${fenced.language}/${fenced.extension}`,
  );

  const restored = suggest("A sentence with no markup yet.", { language: "typst" });
  check(
    restored.language === "typst" && restored.extension === "typ",
    "an untitled Typst buffer keeps Typst over a Markdown preference",
    `${restored.language}/${restored.extension}`,
  );
}

console.log("\n=== LaTeX detection ===");
{
  const DOCUMENT = [
    "\\documentclass[11pt]{article}",
    "\\usepackage{amsmath}",
    "\\usepackage[english]{babel}",
    "",
    "\\title{A Study of Things}",
    "\\author{A. Reader}",
    "",
    "\\begin{document}",
    "\\maketitle",
    "",
    "\\section{Introduction}",
    "The first paragraph of the paper.",
    "",
    "\\end{document}",
  ].join("\n");

  // A real document leads by a wide margin, so it is recognised.
  check(
    detectTextSyntax(DOCUMENT, "document")?.language === "latex",
    "a LaTeX document is recognised",
    String(detectTextSyntax(DOCUMENT, "document")?.score),
  );

  // The gate the plan promised: prose that mentions a command once is not
  // reclassified. This is the case that would re-parse a reader's Markdown.
  const PROSE = [
    "# Typesetting with LaTeX",
    "",
    "We used \\LaTeX{} to set the paper, and the result was good.",
    "",
    "- one point",
    "- another point",
  ].join("\n");
  check(
    detectTextSyntax(PROSE, "document")?.language !== "latex",
    "a Markdown document mentioning a LaTeX command is not reclassified",
    String(detectTextSyntax(PROSE, "document")?.language),
  );
  check(
    scoreLatex(PROSE) < 4,
    "a prose mention does not reach the threshold",
    String(scoreLatex(PROSE)),
  );

  // The boundary the plan names: score >= 4 and a lead >= 2.
  check(
    scoreLatex(DOCUMENT) >= 4,
    "a document clears the score gate",
    String(scoreLatex(DOCUMENT)),
  );
  check(
    scoreLatex("\\documentclass{article}") === 5 &&
      scoreLatex("\\begin{document}\nx\n\\end{document}") === 8,
    "the preamble and the document body score separately",
    `${scoreLatex("\\documentclass{article}")}/${scoreLatex("\\begin{document}\nx\n\\end{document}")}`,
  );
  check(
    scoreLatex("A sentence about \\section{prose} in the middle of a line.") === 0,
    "an inline command in prose scores nothing",
    String(scoreLatex("A sentence about \\section{prose} in the middle of a line.")),
  );

  // Save As recommends `.tex` for an untitled LaTeX buffer.
  const suggestion = suggestSave({
    path: null,
    language: "markdown",
    buffer: DOCUMENT,
    defaultExtension: "md",
    defaultLanguage: "markdown",
  });
  check(
    suggestion.language === "latex" && suggestion.extension === "tex",
    "an untitled LaTeX buffer suggests .tex",
    `${suggestion.language}/${suggestion.extension}`,
  );

  // The reader's own default spelling survives when the content agrees.
  const preferred = suggestSave({
    path: null,
    language: "latex",
    buffer: DOCUMENT,
    defaultExtension: "tex",
    defaultLanguage: "latex",
  });
  check(
    preferred.language === "latex" && preferred.extension === "tex",
    "a LaTeX default keeps its own extension",
    `${preferred.language}/${preferred.extension}`,
  );

  // A LaTeX clipboard pasted into Markdown has no reader, so it stays literal.
  // (This was true of every LaTeX destination before `read-latex.ts` existed;
  // the destination case below is the one that changed.)
  const clipboard = chooseSource(payload(null, DOCUMENT), "markdown");
  check(
    clipboard.source === "plain" && clipboard.native,
    "a LaTeX clipboard is pasted as plain text",
    `${clipboard.source}/${clipboard.native}`,
  );
  // **Into LaTeX, rich text is now converted.** This assertion used to read
  // `source === "plain"`, because `chooseSource` short-circuited every LaTeX
  // destination to the literal path — which is exactly why "Convert Rich Text on
  // Paste" did nothing for a `.tex` buffer. HTML is detected and converted now.
  const intoLatex = chooseSource(payload("<p>Hello</p>", "Hello"), "latex");
  check(
    intoLatex.source === "html" && !intoLatex.native,
    "rich text into LaTeX is converted, not pasted literally",
    `${intoLatex.source}/${intoLatex.native}`,
  );

  // The extension table is the one classifier, so a filter cannot offer a name
  // the opener would read as Markdown.
  check(
    languageForExtension("C:/docs/paper.tex") === "latex" &&
      languageForExtension("paper.TEX") === "latex" &&
      languageForExtension("tex") === "latex",
    "a .tex path and a bare tex extension are both LaTeX",
  );
  check(
    languageForExtension("notes.md") === "markdown" &&
      languageForExtension("notes.markdown") === "markdown" &&
      languageForExtension("notes.txt") === "plaintext" &&
      languageForExtension("notes.TEXT") === "plaintext" &&
      languageForExtension("paper.typ") === "typst" &&
      languageForExtension("page.htm") === "html" &&
      languageForExtension("doc.asciidoc") === "asciidoc",
    "every alias resolves to its language",
  );
  check(
    languageForExtension(null) === "markdown" && languageForExtension("noextension") === "markdown",
    "an absent or unknown extension is Markdown",
  );
  check(
    ["app.js", "app.mjs", "app.CJS"].every((name) => languageForExtension(name) === "javascript") &&
      languageForExtension("style.CSS") === "css" &&
      languageForExtension("package.json") === "json" &&
      languageForExtension("tsconfig.JSONC") === "json",
    "web source extensions resolve to their syntax languages",
  );
  check(
    CANONICAL_EXTENSION.latex === "tex" &&
      LANGUAGE_EXTENSIONS.latex.includes("tex") &&
      LANGUAGE_EXTENSIONS.markdown.includes("md"),
    "the canonical extension is the first entry of its language",
  );
}

console.log("\n=== clipboard source choice ===");
{
  const html = chooseSource(payload("<p>Hello</p>", "Hello"), "markdown");
  check(html.source === "html" && !html.native, "HTML wins for Markdown", html.source);

  const nativeMd = chooseSource(payload(null, "# Title\n\nA **bold** word."), "markdown");
  check(
    nativeMd.source === "markdown" && nativeMd.native,
    "plain Markdown into Markdown is native",
    `${nativeMd.source}/${nativeMd.native}`,
  );

  const typst = chooseSource(payload(null, "= Title\n\nSome *strong* text."), "markdown");
  check(
    typst.source === "typst" && !typst.native,
    "plain Typst into Markdown converts",
    typst.source,
  );

  const nativeTyp = chooseSource(payload(null, "= Title\n\nSome *strong* text."), "typst");
  check(
    nativeTyp.source === "typst" && nativeTyp.native,
    "plain Typst into Typst is native",
    `${nativeTyp.source}/${nativeTyp.native}`,
  );

  const plain = chooseSource(payload(null, "Just a sentence about nothing."), "typst");
  check(plain.source === "plain" && plain.native, "plain prose stays native", plain.source);

  const htmlList = chooseSource(payload(null, "- one\n- two\n- three"), "html");
  check(
    htmlList.source === "markdown" && !htmlList.native,
    "a list pasted into HTML converts",
    htmlList.source,
  );
}

console.log("\n=== markup source on the clipboard ===");
{
  const link =
    '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/reveal.js/5.2.1/reset.min.css">';

  const table = [
    [link, true, "a link tag"],
    [
      `${link}\n<script src="https://cdnjs.cloudflare.com/ajax/libs/reveal.js/5.2.1/reveal.js"></script>`,
      true,
      "two tags",
    ],
    ["<p>Hello</p>", true, "an element with text"],
    ["<div>\n  <p>Hello <strong>world</strong></p>\n</div>", true, "a nested fragment"],
    ["<style>p { color: red }</style>", true, "a style element"],
    ["<div>", true, "an opening tag left open at the end"],
    ["Use the <div> tag", false, "prose that mentions a tag"],
    ["<div> is how you group", false, "a tag followed by prose"],
    ["a < b", false, "a comparison"],
    ["<!-- only a comment -->", false, "a comment alone"],
    ["\\<p\\>", false, "an escaped tag"],
  ];
  for (const [text, expected, label] of table) {
    check(
      isHtmlSource(text) === expected,
      `${expected ? "source" : "not source"}: ${label}`,
      JSON.stringify(text).slice(0, 52),
    );
  }

  // What a syntax-highlighting editor puts on the clipboard: every token, its
  // leading space included, is its own span inside a styled wrapper.
  const highlighted =
    `<meta charset='utf-8'><div style="color: #d4d4d4;white-space: pre;"><div>` +
    `<span style="color: #808080;">&lt;</span><span style="color: #9CDCFE;">link</span>` +
    `<span style="color: #9CDCFE;"> rel</span>=<span style="color: #CE9178;">"stylesheet"</span> ` +
    `<span style="color: #9CDCFE;">href</span>=<span style="color: #CE9178;">"https://cdnjs.cloudflare.com/ajax/libs/reveal.js/5.2.1/reset.min.css"</span>` +
    `<span style="color: #808080;">&gt;</span></div></div>`;

  const choice = chooseSource(payload(highlighted, link), "html");
  check(
    choice.source === "html" && choice.native && choice.fromText,
    "HTML source into HTML is the text, untouched",
    JSON.stringify(choice),
  );

  const pasted = await planPaste(payload(highlighted, link), "html");
  check(
    pasted?.text === link && pasted.converted === false,
    "the snippet is pasted byte-for-byte",
    pasted?.text,
  );

  const bare = await planPaste(payload(link, link), "html");
  check(bare?.text === link, "a bare link tag is not dropped by the sanitizer", bare?.text);

  const codeBlock = await planPaste(
    payload(
      `<code class="language-html">&lt;link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/reveal.js/5.2.1/reset.min.css"&gt;</code>`,
      link,
    ),
    "html",
  );
  check(
    codeBlock?.text === link,
    "a code block copied from a docs page keeps the text",
    codeBlock?.text,
  );

  const htmlSource = "  <p>Source</p>\r\n\r\n";
  const native = await planPaste(payload("<div>Decorated source</div>", htmlSource), "html");
  check(
    native?.source === "html" && !native.converted && native.text === htmlSource,
    "native HTML keeps its spaces and CRLF even when HTML highlighting is available",
    JSON.stringify(native?.text),
  );

  // The destination decides the intent: the same clipboard that is left alone
  // in an HTML document is *converted* into Markdown. The HTML representation
  // is a placeholder here on purpose — using it instead of the text would give
  // "Elsewhere".
  const article =
    '<p>Enviar sua chave Pix pode expor dados sensíveis como <strong>CPF, e-mail ou telefone</strong> a estranhos, abrindo portas para golpes, <a href="/blog/o-que-e-doxxing-e-como-evitar/">doxing</a> e exposição indesejada.</p>';
  const articleMarkdown =
    "Enviar sua chave Pix pode expor dados sensíveis como **CPF, e-mail ou telefone** a estranhos, abrindo portas para golpes, [doxing](/blog/o-que-e-doxxing-e-como-evitar/) e exposição indesejada.";
  const articleHtml = "<p>Elsewhere</p>";

  const markdown = await planPaste(payload(articleHtml, article), "markdown");
  check(
    markdown?.text === articleMarkdown && markdown.converted === true,
    "an HTML article pasted into Markdown becomes Markdown",
    markdown?.text,
  );

  const asciidoc = await planPaste(payload(articleHtml, article), "asciidoc");
  check(
    (asciidoc?.text ?? "").includes("*CPF, e-mail ou telefone*") &&
      (asciidoc?.text ?? "").includes("link:/blog/o-que-e-doxxing-e-como-evitar/[doxing]"),
    "the same article into AsciiDoc becomes AsciiDoc",
    asciidoc?.text,
  );

  const prose = await planPaste(
    payload("Use the <code>&lt;div&gt;</code> tag", "Use the <div> tag"),
    "html",
  );
  check(
    prose?.converted === true && (prose?.text ?? "").includes("&lt;div&gt;"),
    "prose that mentions a tag still converts",
    prose?.text,
  );

  const list = await planPaste(
    payload(`<div style="white-space: pre">- one<br>- two</div>`, "- one\n- two"),
    "markdown",
  );
  check(
    list?.text === "- one\n- two" && list.converted === false,
    "a Markdown list snippet stays byte-identical",
    JSON.stringify(list?.text),
  );

  // A tag has no content to convert, and `<link>` is a label in Typst: the
  // characters are pasted as escaped literal text rather than raw.
  const highlightedTag =
    '<div style="white-space: pre">&lt;link rel="stylesheet" href="a.css"&gt;</div>';
  const tag = '<link rel="stylesheet" href="a.css">';
  const typst = await planPaste(payload(highlightedTag, tag), "typst");
  check(
    typst?.converted === false && (typst?.text ?? "").includes("\\<link"),
    "a tag snippet into Typst becomes escaped literal text",
    typst?.text,
  );
}

console.log("\n=== whitespace across inline elements ===");
{
  const sentence =
    "Enviar sua chave Pix pode expor dados sensíveis como <strong>CPF, e-mail ou telefone</strong> a\n" +
    "estranhos, abrindo portas para golpes, <a href=/blog/o-que-e-doxxing-e-como-evitar/>doxing</a>\n" +
    "e exposição indesejada.";
  const quoted =
    "Enviar sua chave Pix pode expor dados sensíveis como **CPF, e-mail ou telefone** a estranhos, " +
    "abrindo portas para golpes, [doxing](/blog/o-que-e-doxxing-e-como-evitar/) e exposição indesejada.";

  const exact = await planPaste(payload(`<p>${sentence}</p>`, "prose"), "markdown");
  check(exact?.text === quoted, "spaces survive around bold and links", exact?.text);

  // A browser or an extension may wrap every text run in an inline element; the
  // space then sits inside that element, at the edge of its content.
  const wrapped =
    "<meta charset='utf-8'>" +
    "<span>Enviar sua chave Pix pode expor dados sensíveis como </span>" +
    "<strong>CPF, e-mail ou telefone</strong>" +
    "<span> a estranhos, abrindo portas para golpes, </span>" +
    "<a href=/blog/o-que-e-doxxing-e-como-evitar/>doxing</a>" +
    "<span> e exposição indesejada.</span>";
  const nested = await planPaste(payload(wrapped, "prose"), "markdown");
  check(nested?.text === quoted, "span wrappers do not swallow the boundary spaces", nested?.text);

  const asciidoc = await planPaste(payload(wrapped, "prose"), "asciidoc");
  check(
    asciidoc?.text ===
      "Enviar sua chave Pix pode expor dados sensíveis como *CPF, e-mail ou telefone* a estranhos, " +
        "abrindo portas para golpes, link:/blog/o-que-e-doxxing-e-como-evitar/[doxing] e exposição indesejada.",
    "the same copy keeps its spaces in AsciiDoc",
    asciidoc?.text,
  );

  const edges = await planPaste(
    payload("<p> <strong>  Hello  </strong> </p>", "Hello"),
    "markdown",
  );
  check(edges?.text === "**Hello**", "a block's own outer edges are still trimmed", edges?.text);

  const runs = await planPaste(
    payload("<p>a <em>b</em>  <strong>c</strong> d</p>", "a b c d"),
    "markdown",
  );
  check(runs?.text === "a *b* **c** d", "runs of whitespace collapse to one space", runs?.text);

  const wrappedSpaces = [
    [
      "<ul><li><b>Action: </b>Review</li></ul>",
      "- **Action:** Review",
      "<li><strong>Action:</strong> Review</li>",
    ],
    [
      "<p>See <strong><em> the plan </em></strong> today</p>",
      "See ***the plan*** today",
      "<p>See <em><strong>the plan</strong></em> today</p>",
    ],
    [
      "<p>See<i> the plan </i>and<del> the draft </del>today</p>",
      "See *the plan* and ~~the draft~~ today",
      "<p>See <em>the plan</em> and <del>the draft</del> today</p>",
    ],
    [
      "<p>See<strong>&nbsp;the plan&nbsp;</strong>today</p>",
      "See\u00a0**the plan**\u00a0today",
      "<p>See\u00a0<strong>the plan</strong>\u00a0today</p>",
    ],
    [
      "<p>Run<b> <code> x </code> </b>today</p>",
      "Run **`  x  `** today",
      "<p>Run <strong><code> x </code></strong> today</p>",
    ],
  ];
  for (const [html, markdown, rendered] of wrappedSpaces) {
    const result = await planPaste(payload(html), "markdown");
    const text = result?.text ?? "";
    check(
      result?.converted && text === markdown && marked.parse(text).includes(rendered),
      `spaces outside the Markdown delimiters in ${html}`,
      text,
    );
  }

  const emptyStrong = await planPaste(payload("<p>a<strong> </strong>b</p>", "a b"), "markdown");
  check(
    emptyStrong?.text === "a b",
    "a whitespace-only emphasis keeps its space",
    emptyStrong?.text,
  );

  const emptyLink = await planPaste(payload('<p>a<a href="/x"> </a>b</p>', "a b"), "markdown");
  check(emptyLink?.text === "a b", "a whitespace-only link keeps its space", emptyLink?.text);
}

console.log("\n=== HTML to Markdown ===");
{
  const result = await planPaste(
    payload(
      `<h2>Title</h2><p>Hello <strong>world</strong> and <em>you</em>.</p>` +
        `<ul><li>One</li><li>Two</li></ul>` +
        `<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>`,
    ),
    "markdown",
  );
  const text = result?.text ?? "";
  check(text.includes("## Title"), "heading", text.split("\n")[0]);
  check(text.includes("**world**") && text.includes("*you*"), "emphasis");
  check(text.includes("- One") && text.includes("- Two"), "bullets");
  check(text.includes("| A | B |") && text.includes("| --- | --- |"), "GFM table");
  check(result?.block === true, "the fragment is block-level");

  // The UnB news page writes its visual paragraphs as `<br><br>` inside one
  // `<p>`. Two hard breaks used to become a `\` at the end of every paragraph
  // and another alone on the blank line.
  const cms = await planPaste(
    payload("<p><br>One.<br><br>Two.<br><br>Three.</p>", "One.\n\nTwo.\n\nThree."),
    "markdown",
  );
  check(
    cms?.text === "One.\n\nTwo.\n\nThree.",
    "a CMS's <br><br> paragraphs become blank lines",
    JSON.stringify(cms?.text),
  );
  check(
    !(cms?.text ?? "").includes("\\"),
    "no hard-break backslash is left at a paragraph edge",
    JSON.stringify(cms?.text),
  );
  check(cms?.block === true, "split paragraphs paste as a block");

  const lineBreak = await planPaste(payload("<p>One<br>Two</p>", "One\nTwo"), "markdown");
  check(
    lineBreak?.text === "One\\\nTwo",
    "a single <br> stays a hard break",
    JSON.stringify(lineBreak?.text),
  );
}

console.log("\n=== HTML to Typst ===");
{
  const result = await planPaste(
    payload(
      `<h2>Title</h2><p>Hello <strong>world</strong> and <em>you</em>.</p>` +
        `<ul><li>One</li><li>Two</li></ul>` +
        `<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>` +
        `<pre><code class="language-js">let x = 1</code></pre>`,
    ),
    "typst",
  );
  const text = result?.text ?? "";
  check(text.includes("= Title"), "heading");
  check(text.includes("*world*") && text.includes("_you_"), "strong and emphasis");
  check(text.includes("- One") && text.includes("- Two"), "bullets");
  check(text.includes("#table("), "table");
  check(text.includes("```js"), "code language");
  check(!/<\/?[a-z][^>]*>/i.test(text), "no HTML tags survive");
}

console.log("\n=== Markdown to Typst ===");
{
  const result = await planPaste(
    payload(
      null,
      "# Title\n\nSome **bold** and *em* and `code`.\n\n- one\n- two\n\n| A | B |\n|:--|--:|\n| 1 | 2 |",
    ),
    "typst",
  );
  const text = result?.text ?? "";
  check(text.includes("= Title"), "ATX heading becomes Typst");
  check(
    text.includes("*bold*") && text.includes("_em_") && text.includes("`code`"),
    "inline syntax",
  );
  check(text.includes("- one") && text.includes("- two"), "list");
  check(
    text.includes("#table(columns: 2") && text.includes("align: (left, right)"),
    "table alignment",
  );
}

console.log("\n=== Typst to Markdown ===");
{
  const result = await planPaste(
    payload(null, "= Title\n\nSome *strong* and _emph_ and `raw`.\n\n- one\n- two\n\n$ x^2 $\n"),
    "markdown",
  );
  const text = result?.text ?? "";
  check(text.includes("# Title"), "Typst heading becomes Markdown");
  check(
    text.includes("**strong**") && text.includes("*emph*") && text.includes("`raw`"),
    "inline syntax",
  );
  check(text.includes("- one") && text.includes("- two"), "list");
  check(text.includes("$$\n") || text.includes("$x^2$"), "equation carried", JSON.stringify(text));
}

console.log("\n=== HTML and Markdown to AsciiDoc ===");
{
  const html = await planPaste(
    payload(
      `<h1>Title</h1><p>Hello <strong>world</strong> and <em>you</em>.</p>` +
        `<ul><li>One</li><li>Two</li></ul>` +
        `<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>`,
    ),
    "asciidoc",
  );
  const htmlText = html?.text ?? "";
  check(htmlText.includes("== Title"), "h1 becomes an AsciiDoc section", htmlText.split("\n")[0]);
  check(htmlText.includes("*world*") && htmlText.includes("_you_"), "strong and emphasis");
  check(htmlText.includes("* One") && htmlText.includes("* Two"), "bullets");
  check(htmlText.includes("|==="), "table");
  check(!/<\/?[a-z][^>]*>/i.test(htmlText), "no HTML tags survive");

  const markdown = await planPaste(
    payload(
      null,
      "# Title\n\nSome **bold** and *em* and `code`.\n\n- one\n- two\n\n| A | B |\n|:--|--:|\n| 1 | 2 |",
    ),
    "asciidoc",
  );
  const mdText = markdown?.text ?? "";
  check(mdText.includes("== Title"), "Markdown heading becomes an AsciiDoc section");
  check(
    mdText.includes("*bold*") && mdText.includes("_em_") && mdText.includes("`code`"),
    "inline syntax",
  );
  check(mdText.includes("* one") && mdText.includes("* two"), "list");
  check(mdText.includes('options="header"') && mdText.includes("|==="), "header table");
}

console.log("\n=== AsciiDoc to Markdown and AsciiDoc ===");
{
  const source = "= Title\n\n== Section\n\nA *strong* word and latexmath:[x^2].\n\n* one\n* two\n";
  const destination = resolvePasteDestination({
    saved: false,
    language: "markdown",
    buffer: source,
  });
  check(
    destination.language === "asciidoc",
    "an AsciiDoc buffer is detected",
    destination.language,
  );

  const markdown = await planPaste(payload(null, source), "markdown");
  const text = markdown?.text ?? "";
  check(
    text.includes("# Title") && text.includes("## Section"),
    "titles become Markdown headings",
    text,
  );
  check(text.includes("**strong**") && text.includes("$x^2$"), "inline syntax and math survive");
  check(text.includes("- one") && text.includes("- two"), "bullets become Markdown");

  const same = await planPaste(payload(null, source), "asciidoc");
  check(
    same?.text === source && same.converted === false,
    "AsciiDoc into AsciiDoc is byte-identical",
  );

  const fenced = resolvePasteDestination({
    saved: false,
    language: "markdown",
    buffer: "# Markdown\n\n```asciidoc\n= Not a title\n:toc:\n|===\n```\n",
  });
  check(
    fenced.language !== "asciidoc",
    "a fenced AsciiDoc example does not classify the document",
    fenced.language,
  );

  const asciiMath = await planPaste(payload(null, "A $x^2$ formula."), "asciidoc");
  check(!(asciiMath?.text ?? "").includes("latexmath"), "AsciiMath is not rewritten as TeX");
  check((asciiMath?.text ?? "").includes("$x^2$"), "AsciiMath is kept as text");
}

console.log("\n=== AsciiDoc images ===");
{
  check(
    imageSyntaxFor("asciidoc", "Alt", "./a.png") === "image::./a.png[Alt]",
    "AsciiDoc block image syntax",
  );
  check(
    imageSyntaxFor("asciidoc", "a]b,c", "./a.png") === "image::./a.png[a\\]b\\,c]",
    "AsciiDoc attribute escaping",
  );

  const inline = await planPaste(
    payload(`<p>Before <img src="data:image/png;base64,AAA" alt="shot"> after</p>`),
    "asciidoc",
    { resolveImage: async () => ({ src: "./assets/shot.png", alt: "shot" }) },
  );
  check(
    (inline?.text ?? "").includes("image:./assets/shot.png[shot]"),
    "an image in a sentence uses image:",
    inline?.text ?? "",
  );

  const block = await planPaste(
    payload(`<p><img src="data:image/png;base64,AAA" alt="shot"></p>`),
    "asciidoc",
    { resolveImage: async () => ({ src: "./assets/shot.png", alt: "shot" }) },
  );
  check(
    (block?.text ?? "").includes("image::./assets/shot.png[shot]"),
    "a standalone image uses image::",
    block?.text ?? "",
  );
}

console.log("\n=== same-format and plain passthrough ===");
{
  const markdown = "# Title\n\nA **bold** line.\n";
  const same = await planPaste(payload(null, markdown), "markdown");
  check(same?.text === markdown && same.converted === false, "Markdown stays byte-identical");

  const typst = "= Title\n\nSome *strong* text.\n";
  const sameTypst = await planPaste(payload(null, typst), "typst");
  check(sameTypst?.text === typst && sameTypst.converted === false, "Typst stays byte-identical");

  const plain = "A sentence with no markup at all.";
  const samePlain = await planPaste(payload(null, plain), "html");
  check(samePlain?.text === plain && samePlain.converted === false, "plain prose stays intact");
}

console.log("\n=== escaping and structure ===");
{
  const result = await planPaste(
    payload(null, "# Title\n\n- one\n  - nested\n- two\n\n> quote\n\n```js\nlet x = 1\n```\n"),
    "markdown",
  );
  const text = result?.text ?? "";
  check(text.includes("  - nested"), "nested list indentation", JSON.stringify(text));
  check(text.includes("> quote"), "blockquote");
  check(text.includes("```js"), "fenced code");

  const special = await planPaste(payload("<p>* _ [ ] &lt; $ | ` #</p>"), "markdown");
  const escaped = special?.text ?? "";
  check(
    escaped.includes("\\*") &&
      escaped.includes("\\_") &&
      escaped.includes("\\[") &&
      escaped.includes("\\$"),
    "special characters escaped",
    escaped,
  );

  const typstSpecial = await planPaste(payload("<p>a * b _ c # d @ e [ f ]</p>"), "typst");
  check(
    !/(^|[^\\])\*/.test(typstSpecial?.text ?? ""),
    "Typst markup escaped",
    typstSpecial?.text ?? "",
  );
}

console.log("\n=== sanitation and safety ===");
{
  const result = await planPaste(
    payload(
      `<p onclick="steal()">Hello <a href="javascript:alert(1)">link</a></p><script>alert(1)</script><style>p{color:red}</style>`,
    ),
    "html",
  );
  const text = result?.text ?? "";
  check(!/script/i.test(text) && !/onclick/i.test(text), "scripts and handlers removed", text);
  check(!/javascript:/i.test(text), "javascript URL removed");
  check(text.includes("Hello"), "text survives");

  const alternate = await planPaste(
    payload("<button>Open menu</button>", "Use <sample> & keep it."),
    "html",
  );
  check(
    alternate?.source === "html" &&
      !alternate.converted &&
      !alternate.block &&
      alternate.text === "Use &lt;sample&gt; &amp; keep it." &&
      alternate.notices.length === 1,
    "empty sanitized HTML uses the plain representation as literal HTML text",
    JSON.stringify(alternate),
  );

  const discarded = "<template><p>Template text</p></template>";
  const markdown = await planPaste(payload(discarded, " \r\n", "Use **example**."), "html");
  check(
    markdown?.text === "Use **example**." && !markdown.converted,
    "empty sanitized HTML can also use an explicit Markdown alternative as literal text",
    JSON.stringify(markdown),
  );

  const empty = await planPaste(payload(discarded, " \r\n"), "html");
  check(
    empty?.text === "" && empty.notices.length === 0,
    "discarded elements stay discarded when the clipboard has no usable text alternative",
    JSON.stringify(empty),
  );
}

console.log("\n=== images and math ===");
{
  for (const source of [
    String.raw`C:\Users\reader\.codex\.image.png`,
    String.raw`C:\My Pictures\.images\(cover).png`,
    String.raw`\\server\share\.images\cover.png`,
    String.raw`C:\images\\.hidden\cover.png`,
    "./images/space (cover).png",
    "https://example.test/a%20b.png?size=1",
    "/home/reader/.images/cover.png",
    "https://example.test/.images/cover.png",
  ]) {
    const markup = renderMarkdown([
      { kind: "paragraph", children: [{ kind: "image", src: source, alt: "Alt", title: "Title" }] },
    ]);
    const image = marked.lexer(markup)[0]?.tokens?.[0];
    check(
      image?.type === "image" && image.href === source && image.title === "Title",
      "rich-paste Markdown preserves an image destination and title",
      markup,
    );
  }
  check(
    imageSyntaxFor("markdown", "Alt", "./a.png") === "![Alt](./a.png)",
    "Markdown image syntax",
  );
  check(
    imageSyntaxFor("typst", "Alt", "./a.png") === '#image("./a.png", alt: "Alt")',
    "Typst image syntax",
  );
  check(imageSyntaxFor("typst", "", "./a.png") === '#image("./a.png")', "Typst empty alt");
  check(
    imageSyntaxFor("html", 'A "quote"', "./a.png") ===
      '<img src="./a.png" alt="A &quot;quote&quot;">',
    "HTML image syntax",
  );

  const result = await planPaste(
    payload(`<p>Before <img src="data:image/png;base64,AAA" alt="shot"> after</p>`),
    "typst",
    { resolveImage: async () => ({ src: "./assets/shot.png", alt: "shot" }) },
  );
  check(
    result?.text.includes('#image("./assets/shot.png", alt: "shot")'),
    "resolved image path",
    result?.text ?? "",
  );

  const requests = [];
  const linked = await planPaste(
    payload('<p><a href="/full"><img src="https://example.test/thumb.png" alt=""></a></p>'),
    "markdown",
    {
      resolveImage: async ({ src, alt }) => {
        requests.push({ src, alt });
        return { src: "./assets/thumb.png", alt };
      },
    },
  );
  const linkedToken = marked.lexer(linked?.text ?? "")[0]?.tokens?.[0];
  const thumbnail = linkedToken?.tokens?.[0];
  check(
    linked?.converted &&
      linkedToken?.type === "link" &&
      linkedToken.href === "/full" &&
      thumbnail?.type === "image" &&
      thumbnail.href === "./assets/thumb.png" &&
      thumbnail.text === "",
    "a linked image without alt text survives as a clickable image",
    JSON.stringify(linked),
  );
  check(
    requests.length === 1 && requests[0].src === "https://example.test/thumb.png",
    "a linked image without alt text reaches the image resolver",
    JSON.stringify(requests),
  );

  const math = await planPaste(
    payload(
      `<p><span class="katex"><math><semantics><annotation encoding="application/x-tex">\\frac{a}{b}</annotation></semantics></math></span></p>`,
    ),
    "typst",
  );
  check(
    math?.text.includes("frac(a, b)") || math?.text.includes("\\frac"),
    "TeX math reaches Typst",
    math?.text ?? "",
  );
}

console.log("\n=== image failures ===");
{
  const html = `<p>Before <img src="https://x.test/a.png" alt="a"> after</p>`;

  const thrown = await planPaste(payload(html), "markdown", {
    resolveImage: async () => {
      throw new Error("https://x.test/a.png answered HTTP 401.");
    },
  });
  check(
    (thrown?.text ?? "").includes("https://x.test/a.png"),
    "a failed image keeps its original address",
    thrown?.text ?? "",
  );
  check(
    (thrown?.notices ?? []).some(
      (notice) => notice.includes("could not be saved") && notice.includes("401"),
    ),
    "a failed image reaches the reader as a notice",
    JSON.stringify(thrown?.notices),
  );

  const reported = await planPaste(payload(html), "markdown", {
    resolveImage: async (_image, report) => {
      report("No document folder yet.");
      return null;
    },
  });
  check(
    (reported?.notices ?? []).includes("No document folder yet."),
    "a resolver can explain a kept address",
    JSON.stringify(reported?.notices),
  );
  check(
    (reported?.text ?? "").includes("https://x.test/a.png"),
    "the explained address is still the one in the document",
    reported?.text ?? "",
  );

  const kept = await planPaste(payload(html), "markdown", {
    resolveImage: async () => null,
  });
  check(
    (kept?.notices ?? []).length === 0,
    "a deliberate keep stays silent",
    JSON.stringify(kept?.notices),
  );
}

console.log("\n=== fallbacks ===");
{
  const huge = "A Markdown paragraph. ".repeat(60_000);
  const result = await planPaste(payload(null, null, huge), "html");
  check(
    result?.text === huge,
    "an oversized Markdown-only clipboard falls back to its Markdown text",
  );
  check(
    result?.notices.some((notice) => notice.includes("too large")),
    "the oversized fallback is announced",
    JSON.stringify(result?.notices),
  );

  const hugeHtmlText = "a".repeat(2_000_000) + " End.";
  const fromHtml = await planPaste(payload("<p>" + hugeHtmlText + "</p>", " \r\n\t"), "markdown");
  check(
    fromHtml?.text === hugeHtmlText && !fromHtml.converted && fromHtml.notices.length === 1,
    "blank plain text does not hide the usable text of an oversized HTML fragment",
    JSON.stringify({ length: fromHtml?.text.length, notices: fromHtml?.notices }),
  );

  const escapedHtmlFallback = await planPaste(
    payload('<p title="' + "a".repeat(2_000_000) + '">&lt;sample&gt; &amp; text</p>', " "),
    "html",
  );
  check(
    escapedHtmlFallback?.text === "&lt;sample&gt; &amp; text" && !escapedHtmlFallback.converted,
    "oversized HTML fallback text stays literal in an HTML destination",
    JSON.stringify(escapedHtmlFallback),
  );

  const markdownFallback = await planPaste(
    payload("<style>p { color: red }</style>", " \t", "**Markdown alternative**"),
    "markdown",
  );
  check(
    markdownFallback?.text === "**Markdown alternative**" && !markdownFallback.converted,
    "empty HTML extraction still lets a usable Markdown alternative through",
    JSON.stringify(markdownFallback),
  );
}

console.log("\n=== conversion budget ===");
{
  const img = '<img src="https://example.test/budget.png" alt="Budget">';
  const alternate = "  Clipboard alternative.\r\n";
  const row = "<tr>" + "<td>A</td>".repeat(100) + "</tr>";
  const tooComplex = [
    [
      "nested inline nodes",
      "<blockquote><ul><li><strong>" +
        "<em>x</em>".repeat(10_001) +
        "</strong></li></ul></blockquote>",
    ],
    ["table cell contents", "<table>" + row.repeat(105) + "</table>"],
    ["empty table slots", "<table><tr>" + "<th></th>".repeat(20_000) + "</tr></table>"],
  ];
  let resolvedImages = 0;
  const options = {
    resolveImage: async () => {
      resolvedImages += 1;
      return { src: "./assets/budget.png", alt: "Budget" };
    },
  };
  for (const [label, html] of tooComplex) {
    const before = resolvedImages;
    const result = await planPaste(
      payload(html + "<p>" + img + "</p>", alternate),
      "markdown",
      options,
    );
    check(
      result?.text === alternate &&
        !result.converted &&
        result.notices.some((notice) => notice.includes("too complex")),
      "the node budget counts " + label,
      JSON.stringify({ converted: result?.converted, notices: result?.notices }),
    );
    check(resolvedImages === before, "an oversized fragment skips image resolution for " + label);
  }

  // One paragraph, 9,999 wrappers and their text nodes, and one image.
  const beforeLimit = resolvedImages;
  const atLimit = await planPaste(
    payload("<p>" + "<strong>x</strong>".repeat(9_999) + img + "</p>", alternate),
    "markdown",
    options,
  );
  check(
    atLimit?.converted &&
      atLimit.notices.length === 0 &&
      atLimit.text.endsWith("![Budget](./assets/budget.png)") &&
      resolvedImages === beforeLimit + 1,
    "20,000 nodes are accepted and their image is resolved",
    JSON.stringify({ converted: atLimit?.converted, notices: atLimit?.notices, resolvedImages }),
  );
}

function htmlNodes(node, tag) {
  return [
    ...(node.nodeName === tag ? [node] : []),
    ...(node.childNodes ?? []).flatMap((child) => htmlNodes(child, tag)),
  ];
}

function htmlAttribute(node, name) {
  return node?.attrs?.find((attr) => attr.name === name)?.value;
}

function htmlText(node) {
  return node.nodeName === "#text" ? node.value : (node.childNodes ?? []).map(htmlText).join("");
}

function renderedMarkdown(source) {
  return parseFragment(renderChunks(source).chunks.join("\n"));
}

async function renderedAsciidoc(source) {
  const { chunks } = await renderAsciidocChunks(source, {
    baseDir: null,
    sourcePath: "",
    math: false,
  });
  return parseFragment(chunks.join("\n"));
}

// Paint rectangles from the rendered table into explicit coordinates. A
// physical cell index alone cannot distinguish a shifted cell from a rowspan.
function renderedGrid(dom) {
  const rows = htmlNodes(dom, "tr");
  const grid = rows.map(() => []);
  for (const [y, row] of rows.entries()) {
    let x = 0;
    for (const cell of row.childNodes.filter(
      (node) => node.nodeName === "th" || node.nodeName === "td",
    )) {
      while (grid[y][x] !== undefined) x += 1;
      const colSpan = Number(htmlAttribute(cell, "colspan") ?? 1);
      const rowSpan = Number(htmlAttribute(cell, "rowspan") ?? 1);
      const lastRow =
        rowSpan === 0
          ? rows.findLastIndex((candidate) => candidate.parentNode === row.parentNode) + 1
          : Math.min(rows.length, y + rowSpan);
      for (let yy = y; yy < lastRow; yy++) {
        for (let xx = x; xx < x + colSpan; xx++) {
          if (grid[yy][xx] !== undefined) throw new Error("Rendered table overlaps cells");
          grid[yy][xx] = yy === y && xx === x ? htmlText(cell).trim() : "";
        }
      }
      x += colSpan;
    }
  }
  const columns = Math.max(0, ...grid.map((row) => row.length));
  return grid.map((row) => Array.from({ length: columns }, (_, column) => row[column] ?? ""));
}

function windowsHtml(before, selection, after, origin) {
  const keys = ["StartHTML", "EndHTML", "StartFragment", "EndFragment"];
  const header = (offsets) =>
    "Version:1.0\r\n" +
    keys
      .map((key, index) => key + ":" + String(offsets[index]).padStart(10, "0") + "\r\n")
      .join("") +
    (origin ? "SourceURL:" + origin + "\r\n" : "");
  const context = Buffer.byteLength(header([0, 0, 0, 0]));
  const start = context + Buffer.byteLength(before);
  const end = start + Buffer.byteLength(selection);
  return header([context, end + Buffer.byteLength(after), start, end]) + before + selection + after;
}

console.log("\n=== clipboard HTML selection and visibility ===");
{
  const envelope = windowsHtml(
    '<html><head><base href="../assets/"></head><body><p>Outside café 🐱</p>',
    '<p>Ação <a href="guide.html">guide</a> <img src="//cdn.example.test/a.png" alt="A"></p>',
    "<p>After selection</p></body></html>",
    "https://example.test/docs/page.html",
  );
  for (const language of ["markdown", "html"]) {
    const result = await planPaste(payload(envelope), language);
    const dom =
      language === "markdown"
        ? renderedMarkdown(result?.text ?? "")
        : parseFragment(result?.text ?? "");
    check(
      htmlText(dom).trim() === "Ação guide" &&
        htmlAttribute(htmlNodes(dom, "a")[0], "href") ===
          "https://example.test/assets/guide.html" &&
        htmlAttribute(htmlNodes(dom, "img")[0], "src") === "https://cdn.example.test/a.png",
      language + " keeps only the UTF-8 range and resolves its relative and protocol-relative URLs",
      result?.text,
    );
  }
  const partial = windowsHtml(
    "<html><body><p>Outside</p><table><tbody><tr>",
    "<td>Ação</td><td>Keep</td>",
    "<td>Outside</td></tr></tbody></table></body></html>",
  );
  const selectedCells = await planPaste(payload(partial), "markdown");
  check(
    JSON.stringify(renderedGrid(renderedMarkdown(selectedCells?.text ?? ""))) ===
      '[["Ação","Keep"]]',
    "a selection of cells retains table context without copying the surrounding cells",
    selectedCells?.text,
  );
  const looseCells = await planPaste(payload("<td>First</td><td>Second</td>"), "markdown");
  check(
    JSON.stringify(renderedGrid(renderedMarkdown(looseCells?.text ?? ""))) ===
      '[["First","Second"]]',
    "a context-free fragment of cells also becomes a table",
    looseCells?.text,
  );

  const marker =
    '<html><head><base href="https://example.test/base/"></head><body><p>Outside</p>' +
    '<!--StartFragment --><p>Keep <a href="a">link</a></p><!--EndFragment --><p>After</p></body></html>';
  const markedSelection = await planPaste(payload(marker), "markdown");
  check(
    markedSelection?.text === "Keep [link](https://example.test/base/a)",
    "HTML clipboard markers delimit the fragment and keep its base",
    markedSelection?.text,
  );
  const cutCharacter = windowsHtml("<html><body>", "é🧪", "</body></html>").replace(
    /StartFragment:(\d+)/,
    (_, offset) => "StartFragment:" + String(Number(offset) + 1).padStart(10, "0"),
  );
  const invalid = await planPaste(payload(cutCharacter), "html");
  check(
    invalid?.text === "",
    "an invalid UTF-8 selection cannot expose the context",
    invalid?.text,
  );
  const halfMarker = await planPaste(
    payload("<p>Before</p><!--StartFragment--><p>After</p>"),
    "markdown",
  );
  check(
    !halfMarker?.text,
    "an incomplete selection marker cannot expose the context",
    halfMarker?.text,
  );

  const hiddenAncestor =
    "<div hidden><!--StartFragment--><p>Hidden ancestor</p><!--EndFragment--></div>";
  const hidden =
    '<ul><li hidden>Hidden item</li><li style="visibility: hidden !important">Hidden CSS</li>' +
    '<li style="--display:none"><input type="checkbox" checked>Keep</li></ul>';
  for (const language of ["markdown", "html"]) {
    const invisible = await planPaste(payload(hiddenAncestor), language);
    check(
      !invisible?.text,
      language + " respects hidden ancestors and the plain fallback",
      invisible?.text,
    );
    const result = await planPaste(payload(hidden), language);
    const dom =
      language === "markdown"
        ? renderedMarkdown(result?.text ?? "")
        : parseFragment(result?.text ?? "");
    const items = htmlNodes(dom, "li");
    const checkbox = htmlNodes(dom, "input");
    check(
      items.length === 1 &&
        htmlText(items[0]).trim() === "Keep" &&
        checkbox.length === 1 &&
        htmlAttribute(checkbox[0], "checked") !== undefined &&
        htmlAttribute(checkbox[0], "disabled") !== undefined,
      language + " keeps only the visible list item and its inert checkbox",
      result?.text,
    );
  }

  const calls = [];
  const image = await planPaste(
    payload(
      '<base href="https://example.test/"><img src="//example.test/a.png">' +
        '<img src="//example.test/b.png">',
    ),
    "markdown",
    {
      maxRemote: 1,
      resolveImage: async ({ src }) => {
        calls.push(src);
        return null;
      },
    },
  );
  check(
    calls.join(",") === "https://example.test/a.png" && image?.notices.length === 1,
    "protocol-relative images with a web base use the remote image budget",
    JSON.stringify(calls),
  );
}

console.log("\n=== rich paste table coordinates and cells ===");
{
  const visibility =
    "<table><tr><th>Left</th><th>Right</th></tr>" +
    '<tr><td style="visibility: hidden">Discard</td><td>Keep</td></tr></table>';
  for (const language of ["markdown", "html"]) {
    const result = await planPaste(payload(visibility), language);
    const dom =
      language === "markdown"
        ? renderedMarkdown(result?.text ?? "")
        : parseFragment(result?.text ?? "");
    check(
      JSON.stringify(renderedGrid(dom)) === '[["Left","Right"],["","Keep"]]',
      language + " blanks hidden cell contents without moving a visible neighbor",
      result?.text,
    );
  }

  const failures = { markdown: [], asciidoc: [] };
  let tables = 0;
  for (let width = 2; width <= 6; width++) {
    for (let start = 0; start < width; start++) {
      for (let colspan = 1; start + colspan <= width && colspan <= 2; colspan++) {
        for (const rowspan of [2, 3]) {
          tables += 1;
          const header = Array.from({ length: width }, (_, x) => "H" + x);
          const expected = [header];
          let table =
            "<table><tr>" + header.map((label) => "<th>" + label + "</th>").join("") + "</tr>";
          for (let y = 0; y <= rowspan; y++) {
            const row = [];
            table += "<tr>";
            for (let x = 0; x < width; x++) {
              if (x === start && y === 0) {
                table += '<td colspan="' + colspan + '" rowspan="' + rowspan + '">Merged</td>';
                row.push("Merged");
              } else if (y < rowspan && x >= start && x < start + colspan) {
                row.push("");
              } else {
                const value = "R" + y + "C" + x;
                table += "<td>" + value + "</td>";
                row.push(value);
              }
            }
            table += "</tr>";
            expected.push(row);
          }
          for (const language of ["markdown", "asciidoc"]) {
            const result = await planPaste(payload(table + "</table>"), language);
            const source = result?.text ?? "";
            const dom =
              language === "markdown" ? renderedMarkdown(source) : await renderedAsciidoc(source);
            const actual = renderedGrid(dom);
            if (JSON.stringify(actual) !== JSON.stringify(expected)) {
              failures[language].push({ width, start, colspan, rowspan, actual, expected, source });
            }
          }
        }
      }
    }
  }
  for (const [language, mismatches] of Object.entries(failures)) {
    check(
      tables === 70 && mismatches.length === 0,
      language + " preserves all 70 generated table coordinate grids",
      JSON.stringify(mismatches[0]),
    );
  }

  const groups =
    '<table><caption>Coordinates</caption><thead><tr><th scope="col">A</th><th>B</th></tr></thead>' +
    '<tbody><tr><th rowspan="0" scope="rowgroup">Label</th><td>1</td></tr><tr><td>2</td></tr></tbody>' +
    "<tbody><tr><td>Next</td><td>3</td></tr></tbody><tfoot><tr><td>Total</td><td>6</td></tr></tfoot></table>";
  const markdown = await planPaste(payload(groups), "markdown");
  const dom = renderedMarkdown(markdown?.text ?? "");
  check(
    htmlText(htmlNodes(dom, "caption")[0] ?? dom).trim() === "Coordinates" &&
      htmlNodes(dom, "tbody").length === 2 &&
      htmlNodes(dom, "tfoot").length === 1 &&
      htmlAttribute(htmlNodes(dom, "th")[2], "scope") === "rowgroup" &&
      JSON.stringify(renderedGrid(dom)) ===
        '[["A","B"],["Label","1"],["","2"],["Next","3"],["Total","6"]]',
    "rowspan zero stops at the row group and preserves caption and headers",
    markdown?.text,
  );

  const cellInput =
    "<table><tr><th>Left</th><th>Right</th></tr><tr><td>plain</td>" +
    "<td><p><code>x|y</code></p><p>Second<br>Third</p></td></tr></table>";
  for (const language of ["markdown", "asciidoc"]) {
    const result = await planPaste(payload(cellInput), language);
    const target =
      language === "markdown"
        ? renderedMarkdown(result?.text ?? "")
        : await renderedAsciidoc(result?.text ?? "");
    const cells = htmlNodes(target, "td");
    check(
      cells.length === 2 &&
        htmlText(cells[0]).trim() === "plain" &&
        htmlText(htmlNodes(cells[1], "code")[0] ?? cells[1]) === "x|y" &&
        htmlNodes(cells[1], "br").length === 2 &&
        htmlText(cells[1]).includes("Third"),
      language + " preserves a code pipe and two line breaks in the same cell",
      result?.text,
    );
  }
  const latex = await planPaste(payload(cellInput), "latex");
  check(
    latex?.text.includes("plain & \\shortstack[l]{\\texttt{x|y} \\\\ Second \\\\ Third}"),
    "LaTeX writes line breaks within the cell, not as tabular row separators",
    latex?.text,
  );
  const typst = await planPaste(payload(groups), "typst");
  check(
    typst?.text.includes("caption: [Coordinates]") &&
      typst.text.includes("table.cell(x: 0, y: 1, rowspan: 2)[#strong[Label]]") &&
      typst.text.includes("table.cell(x: 1, y: 2)[2]"),
    "Typst writes the caption, rowspan and absolute cell coordinates",
    typst?.text,
  );
}

console.log("\n=== rich paste list counters and task ownership ===");
{
  const list =
    "<ol start='9'><li>Nine<ul><li>Child nine</li></ul></li>" +
    "<li>Ten<ul><li>Child ten</li></ul></li></ol>";
  const task = "<ul><li>Parent<ul><li><input type='checkbox' checked>Child</li></ul></li></ul>";
  for (const language of ["markdown", "asciidoc"]) {
    const render = language === "markdown" ? renderedMarkdown : renderedAsciidoc;
    const numbered = await planPaste(payload(list), language);
    const dom = await render(numbered?.text ?? "");
    const ordered = htmlNodes(dom, "ol")[0];
    const items = ordered?.childNodes.filter((node) => node.nodeName === "li") ?? [];
    check(
      htmlAttribute(ordered, "start") === "9" &&
        items.length === 2 &&
        items.every((item) => htmlNodes(item, "ul").length === 1),
      language + " keeps both child lists on the correct side of the 9 to 10 marker width",
      numbered?.text,
    );
    const checklist = await planPaste(payload(task), language);
    const checklistDom = await render(checklist?.text ?? "");
    const child = htmlNodes(checklistDom, "li")[1];
    const checkbox = child && htmlNodes(child, "input");
    // Asciidoctor uses a checked glyph for a static checklist. GFM uses an input.
    check(
      child &&
        ((checkbox.length === 1 && htmlNodes(checklistDom, "input").length === 1) ||
          (language === "asciidoc" &&
            /✓/.test(htmlText(child)) &&
            htmlText(checklistDom).match(/✓/g)?.length === 1)),
      language + " assigns a nested task to the child only",
      checklist?.text,
    );
  }

  const reversed = '<ol reversed start="9"><li>Nine</li><li value="4">Four</li><li>Three</li></ol>';
  for (const language of ["markdown", "html", "asciidoc"]) {
    const result = await planPaste(payload(reversed), language);
    const source = result?.text ?? "";
    const dom = language === "asciidoc" ? await renderedAsciidoc(source) : parseFragment(source);
    const ol = htmlNodes(dom, "ol")[0];
    check(
      htmlAttribute(ol, "reversed") !== undefined &&
        htmlAttribute(ol, "start") === "9" &&
        htmlAttribute(htmlNodes(dom, "li")[1], "value") === "4",
      language + " preserves reversed lists and explicit counter jumps",
      source,
    );
  }
  const typst = await planPaste(payload(reversed), "typst");
  check(
    typst?.text === "9. Nine\n4. Four\n3. Three",
    "Typst preserves the resolved counters",
    typst?.text,
  );
  const signed = await planPaste(
    payload('<ol start="-1"><li>Negative</li><li>Zero</li></ol>'),
    "typst",
  );
  check(
    signed?.text === '#block[#text("-1.") Negative]\n#block[#text("0.") Zero]',
    "Typst keeps signed labels as visible text instead of invalid enum counters",
    signed?.text,
  );
  const latex = await planPaste(payload(reversed), "latex");
  check(
    latex?.text.includes("\\item[9.] Nine") && latex.text.includes("\\item[3.] Three"),
    "LaTeX preserves the resolved counters",
    latex?.text,
  );
}

console.log("\n=== real-world HTML clipboard containers, nested lists, styles and selections ===");
{
  const gmailHtml =
    '<html><div style="font-weight: 400; font-family: Cambria, Georgia, serif; color: rgb(0, 0, 0)">' +
    "Opening summary sentence." +
    '</div><ul style="font-weight: 400;">' +
    '<li style="margin-left: 15px;"><b>Primary One: </b>Top detail one.</li>' +
    "<ul>" +
    '<li style="margin-left: 15px;"><b>Detail 1A: </b>Nested detail alpha.</li>' +
    '<li style="margin-left: 15px;"><b>Detail 1B: </b>Nested detail beta.</li>' +
    "</ul>" +
    '<li style="margin-left: 15px;"><b>Primary Two: </b>Top detail two.</li>' +
    "<ul>" +
    '<li style="margin-left: 15px;"><b>Detail 2A: </b>Nested detail gamma.</li>' +
    "</ul>" +
    "</ul></html>";

  const gmailMd = await planPaste(payload(gmailHtml), "markdown");
  const gmailMdDom = await renderedMarkdown(gmailMd?.text ?? "");
  const gmailTopUl = htmlNodes(gmailMdDom, "ul")[0];
  const gmailTopLis = gmailTopUl?.childNodes.filter((node) => node.nodeName === "li") ?? [];
  check(
    gmailTopLis.length === 2 &&
      htmlNodes(gmailMdDom, "li").length === 5 &&
      htmlNodes(htmlNodes(gmailTopLis[0], "ul")[0], "li").length === 2 &&
      htmlNodes(htmlNodes(gmailTopLis[1], "ul")[0], "li").length === 1 &&
      !gmailMd?.text.includes("\n  \n"),
    "Gmail sibling nested <ul> preserves all nested items as a tight Markdown list",
    gmailMd?.text,
  );
  const gmailAdoc = await planPaste(payload(gmailHtml), "asciidoc");
  const gmailAdocDom = await renderedAsciidoc(gmailAdoc?.text ?? "");
  check(
    htmlNodes(gmailAdocDom, "li").length === 5 && htmlNodes(gmailAdocDom, "ul").length === 3,
    "Gmail sibling nested <ul> preserves nested structure in AsciiDoc",
    gmailAdoc?.text,
  );
  const gmailTypst = await planPaste(payload(gmailHtml), "typst");
  check(
    gmailTypst?.text.includes("- *Primary One:* Top detail one.\n  - *Detail 1A:*") &&
      gmailTypst.text.includes("- *Primary Two:* Top detail two.\n  - *Detail 2A:*"),
    "Gmail sibling nested <ul> preserves nested structure in Typst",
    gmailTypst?.text,
  );
  const gmailLatex = await planPaste(payload(gmailHtml), "latex");
  check(
    (gmailLatex?.text.match(/\\begin\{itemize\}/g)?.length ?? 0) === 3 &&
      (gmailLatex?.text.match(/\\item\b/g)?.length ?? 0) === 5,
    "Gmail sibling nested <ul> preserves nested structure in LaTeX",
    gmailLatex?.text,
  );

  const threeLevelSibling =
    "<ul><li>Level 1</li><ul><li>Level 2</li><ul><li>Level 3</li></ul></ul></ul>";
  const threeLevelMd = await planPaste(payload(threeLevelSibling), "markdown");
  check(
    threeLevelMd?.text === "- Level 1\n  - Level 2\n    - Level 3",
    "three-level sibling <ul> nests cleanly to depth 3",
    threeLevelMd?.text,
  );

  const leadingNested = "<ul><ul><li>Leading child</li></ul><li>Top item</li></ul>";
  const leadingMd = await planPaste(payload(leadingNested), "markdown");
  const leadingDom = await renderedMarkdown(leadingMd?.text ?? "");
  check(
    htmlNodes(leadingDom, "li").length === 2 &&
      htmlText(leadingDom).includes("Leading child") &&
      htmlText(leadingDom).includes("Top item"),
    "leading nested <ul> without a preceding <li> keeps all items without empty bullets",
    leadingMd?.text,
  );

  const docsHtml =
    '<b style="font-weight:normal;" id="docs-internal-guid-0001">' +
    "<p>First paragraph</p>" +
    "<p>Second paragraph</p>" +
    '<ul><li aria-level="1">Parent</li><ul><li aria-level="2">Child</li></ul></ul>' +
    "<table><tbody><tr><td><p>Cell A</p><p>Cell B</p></td></tr></tbody></table>" +
    "</b>";
  const docsMd = await planPaste(payload(docsHtml), "markdown");
  check(
    docsMd?.text.includes("First paragraph\n\nSecond paragraph") &&
      docsMd.text.includes("- Parent\n  - Child") &&
      !docsMd.text.includes("    - Child") &&
      !docsMd.text.includes("**First paragraph**") &&
      docsMd.text.includes("Cell A<br>Cell B"),
    "Google Docs guid wrapper preserves paragraphs, single-level nesting, and table breaks",
    docsMd?.text,
  );

  const spanBlocks = "<span><h1>Title</h1><p>One</p><p>Two</p></span>";
  const spanMd = await planPaste(payload(spanBlocks), "markdown");
  check(
    spanMd?.text === "# Title\n\nOne\n\nTwo",
    "inline <span> around block elements preserves heading and paragraph boundaries",
    spanMd?.text,
  );

  const cardLink = '<a href="https://example.test/post"><h3>Card title</h3><p>Card summary</p></a>';
  const cardMd = await planPaste(payload(cardLink), "markdown");
  check(
    cardMd?.text ===
      "### [Card title](https://example.test/post)\n\n[Card summary](https://example.test/post)",
    "block-level <a> card keeps heading and paragraph separation while linking each block",
    cardMd?.text,
  );

  const orphanLi =
    '<li><input type="checkbox" checked>Done task</li><ul><li>Sub note</li></ul><li>Next item</li>';
  const orphanMd = await planPaste(payload(orphanLi), "markdown");
  check(
    orphanMd?.text === "- [x] Done task\n  - Sub note\n- Next item",
    "orphan <li> elements with checkbox and sibling sublist form a proper list",
    orphanMd?.text,
  );

  const dlDiv =
    "<dl><div><dt>Alpha</dt><dd>First definition</dd></div>" +
    "<div hidden><dt>Hidden</dt><dd>Secret</dd></div></dl>";
  const dlMd = await planPaste(payload(dlDiv), "markdown");
  check(
    dlMd?.text === "**Alpha**\n\nFirst definition",
    "HTML5 <dl><div> groups keep visible terms/definitions and drop hidden groups",
    dlMd?.text,
  );

  const ariaFlat =
    '<ul><li aria-level="1">Top</li><li aria-level="2">Child</li><li aria-level="3">Deep</li>' +
    '<li aria-level="2">Child two</li><li aria-level="1">Second</li></ul>';
  const ariaMd = await planPaste(payload(ariaFlat), "markdown");
  check(
    ariaMd?.text === "- Top\n  - Child\n    - Deep\n  - Child two\n- Second",
    "flat aria-level list reconstructs nested hierarchy",
    ariaMd?.text,
  );

  const quillHtml =
    '<ol><li data-list="checked">Done</li>' +
    '<li data-list="unchecked" class="ql-indent-1">Todo child</li>' +
    '<li data-list="bullet">Plain bullet</li></ol>';
  const quillMd = await planPaste(payload(quillHtml), "markdown");
  check(
    quillMd?.text === "- [x] Done\n  - [ ] Todo child\n- Plain bullet",
    "Quill ql-indent and data-list markers reconstruct nested task/bullet lists",
    quillMd?.text,
  );

  const slackHtml =
    '<ul data-indent="0"><li data-stringify-indent="0">Slack top</li></ul>' +
    '<ul data-indent="1"><li data-stringify-indent="1">Slack child A</li><li data-stringify-indent="1">Slack child B</li></ul>' +
    '<ul data-indent="0"><li data-stringify-indent="0">Slack next</li></ul>';
  const slackMd = await planPaste(payload(slackHtml), "markdown");
  check(
    slackMd?.text === "- Slack top\n  - Slack child A\n  - Slack child B\n- Slack next",
    "Slack adjacent data-indent lists merge into one nested list",
    slackMd?.text,
  );

  const wordHtml =
    '<p class="MsoListParagraphCxSpFirst" style="mso-list:l0 level1 lfo1">' +
    '<span style="mso-list:Ignore">·<span>&nbsp;&nbsp;</span></span>Word parent</p>' +
    '<p class="MsoListParagraphCxSpMiddle" style="mso-list:l0 level2 lfo1">' +
    '<span style="mso-list:Ignore">o<span>&nbsp;&nbsp;</span></span>Word child</p>' +
    '<p class="MsoListParagraphCxSpLast" style="mso-list:l0 level1 lfo1">' +
    '<span style="mso-list:Ignore">·<span>&nbsp;&nbsp;</span></span>Word second</p>' +
    '<p class="MsoListParagraphCxSpFirst" style="mso-list:l1 level1 lfo2">' +
    '<span style="mso-list:Ignore">3.<span>&nbsp;&nbsp;</span></span>Numbered start</p>';
  const wordMd = await planPaste(payload(wordHtml), "markdown");
  check(
    wordMd?.text === "- Word parent\n  - Word child\n- Word second\n\n3. Numbered start",
    "Word MsoListParagraph builds nested lists and strips mso-list:Ignore markers",
    wordMd?.text,
  );

  const cssResets =
    '<p><b style="font-weight: 400">Plain B</b>, ' +
    '<i style="font-style: normal">Plain I</i>, ' +
    '<s style="text-decoration: none">Plain S</s>, ' +
    '<span style="--font-weight: 700">Custom prop</span>, ' +
    '<span style="font-weight: 700 !important; font-weight: 400">Important</span></p>';
  const cssResetMd = await planPaste(payload(cssResets), "markdown");
  check(
    cssResetMd?.text === "Plain B, Plain I, Plain S, Custom prop, **Important**",
    "CSS resets override tag defaults, ignore --* custom properties, and honor !important",
    cssResetMd?.text,
  );

  const cfHeading =
    "<html><body><h2><!--StartFragment-->Partial Heading<!--EndFragment--></h2></body></html>";
  const cfHeadingMd = await planPaste(payload(cfHeading), "markdown");
  check(
    cfHeadingMd?.text === "## Partial Heading",
    "CF_HTML partial selection preserves enclosing heading context",
    cfHeadingMd?.text,
  );

  const cfStyledSpan =
    '<html><body><span style="font-weight: 700"><!--StartFragment-->Bold slice<!--EndFragment--></span></body></html>';
  const cfStyledMd = await planPaste(payload(cfStyledSpan), "markdown");
  check(
    cfStyledMd?.text === "**Bold slice**",
    "CF_HTML partial selection preserves semantically styled span ancestors",
    cfStyledMd?.text,
  );

  const cfBlockCross =
    "<html><body><div><!--StartFragment-->First block</div>Second block<!--EndFragment--></body></html>";
  const cfBlockCrossMd = await planPaste(payload(cfBlockCross), "markdown");
  check(
    cfBlockCrossMd?.text === "First block\n\nSecond block",
    "CF_HTML selection crossing a closing block tag keeps paragraph separation",
    cfBlockCrossMd?.text,
  );

  const preWrapInline = '<div style="white-space: pre-wrap"><b>Line 1</b>\nLine 2</div>';
  const preWrapMd = await planPaste(payload(preWrapInline), "markdown");
  check(
    preWrapMd?.text === "**Line 1**\\\nLine 2",
    "white-space: pre-wrap with inline formatting preserves line breaks",
    preWrapMd?.text,
  );

  const mathBlock =
    '<math display="block"><semantics><mrow></mrow><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math>';
  const mathBlockMd = await planPaste(payload(mathBlock), "markdown");
  check(
    mathBlockMd?.text === "$$\nE = mc^2\n$$",
    '<math display="block"> produces a display math block',
    mathBlockMd?.text,
  );

  const styledCellAndLi =
    '<table><thead><tr><th style="font-weight: 700; font-style: italic">Col</th></tr></thead>' +
    '<tbody><tr><td style="font-weight: 700">Total</td></tr></tbody></table>' +
    '<ul><li style="font-weight: 700">Bold parent<ul><li>Normal child</li></ul></li></ul>';
  const styledCellMd = await planPaste(payload(styledCellAndLi), "markdown");
  check(
    styledCellMd?.text.includes("| *Col* |") &&
      styledCellMd.text.includes("| **Total** |") &&
      styledCellMd.text.includes("- **Bold parent**\n  - Normal child"),
    "table cell and list item inline styles apply without emboldening nested lists or <th>",
    styledCellMd?.text,
  );
}

console.log("\n=== contextual writing: emphasis, escaping, code and LaTeX compatibility ===");
{
  const mdRenderedText = (source) => {
    const preview = renderChunks(source, { math: false });
    const html = preview.chunks.join("\n").replace(/@@CODE(\d+)@@/g, (_, index) => {
      const text = preview.codes[Number(index)]?.text ?? "";
      return (
        "<code>" +
        text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") +
        "</code>"
      );
    });
    return parseFragment(html);
  };
  const tagTexts = (dom, tag) => htmlNodes(dom, tag).map((node) => htmlText(node).trim());

  // Emphasis next to punctuation, intraword, adjacent identical/mixed marks, and emoji.
  for (const language of ["markdown", "asciidoc"]) {
    const render = language === "markdown" ? mdRenderedText : renderedAsciidoc;
    for (const [label, fragment, expectedStrong, expectedText] of [
      ["punctuation boundary", "<p><b>Action:</b>Review</p>", ["Action:"], "Action:Review"],
      ["adjacent identical bold", "<p><b>north</b><b>star</b></p>", ["northstar"], "northstar"],
      ["redundant nested bold", "<p><b><strong>same</strong></b></p>", ["same"], "same"],
      ["intraword bold", "<p>a<b>bolt</b>b</p>", ["bolt"], "aboltb"],
      ["emoji punctuation bold", "<p>🙂<b>“quote</b>💡</p>", ["“quote"], "🙂“quote💡"],
      [
        "Gmail list boundary space",
        "<ul><li><b>Action: </b>Review</li></ul>",
        ["Action:"],
        "Action: Review",
      ],
    ]) {
      const result = await planPaste(payload(fragment), language);
      const dom = await render(result?.text ?? "");
      const visible = htmlText(dom).replace(/\s+/g, " ").trim();
      check(
        JSON.stringify(tagTexts(dom, "strong")) === JSON.stringify(expectedStrong) &&
          visible === expectedText,
        `${language}: ${label}`,
        JSON.stringify({ out: result?.text, visible, strong: tagTexts(dom, "strong") }),
      );
    }

    const mixedAdjacent = await planPaste(
      payload("<p>Left <i>north</i><b>star</b> Right</p>"),
      language,
    );
    const mixedDom = await render(mixedAdjacent?.text ?? "");
    check(
      JSON.stringify(tagTexts(mixedDom, "em")) === '["north"]' &&
        JSON.stringify(tagTexts(mixedDom, "strong")) === '["star"]' &&
        htmlText(mixedDom).replace(/\s+/g, " ").trim() === "Left northstar Right",
      `${language}: adjacent mixed italic and bold stay separate without leaking markers`,
      mixedAdjacent?.text,
    );

    const splitWrapped = await planPaste(
      payload("<p><strong>One<br><br>Two</strong></p>"),
      language,
    );
    const splitDom = await render(splitWrapped?.text ?? "");
    check(
      JSON.stringify(tagTexts(splitDom, "p")) === '["One","Two"]' &&
        JSON.stringify(tagTexts(splitDom, "strong")) === '["One","Two"]',
      `${language}: double <br> inside <strong> splits into two bold paragraphs`,
      splitWrapped?.text,
    );
  }

  // Exposed fragment edge with punctuation stays bold when inserted after a word.
  const exposedPunct = await planPaste(payload("<strong>:signal</strong>"), "markdown");
  const joinedDom = mdRenderedText("First" + (exposedPunct?.text ?? ""));
  check(
    JSON.stringify(tagTexts(joinedDom, "strong")) === '[":signal"]',
    "Markdown inline emphasis starting with punctuation stays valid after an existing word",
    exposedPunct?.text,
  );
  const lineStartContext = await planPaste(payload("<strong>:signal</strong>"), "markdown", {
    context: { before: "", after: "" },
  });
  check(
    lineStartContext?.text === "**:signal**",
    "Markdown uses native delimiters when editor context confirms empty boundaries",
    lineStartContext?.text,
  );

  // Markdown literal escaping: line starts, rules, fences, strikethrough, entities, alt text.
  for (const literalText of [
    "1. Literal",
    "7) Literal",
    "---",
    "~~~",
    "[x]: /notes",
    "literal ~~marks~~",
    "literal &copy; and &#35;",
  ]) {
    const escapedHtml = literalText
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    const result = await planPaste(payload(`<p>${escapedHtml}</p>`), "markdown");
    const dom = mdRenderedText(result?.text ?? "");
    check(
      JSON.stringify(tagTexts(dom, "p")) === JSON.stringify([literalText]),
      `Markdown literal text stays literal: ${literalText}`,
      JSON.stringify({ out: result?.text, actual: tagTexts(dom, "p") }),
    );
  }
  const secondLine = await planPaste(payload("<p>Start<br>1. Literal</p>"), "markdown");
  const secondLineDom = mdRenderedText(secondLine?.text ?? "");
  check(
    htmlNodes(secondLineDom, "li").length === 0 &&
      htmlText(secondLineDom).replace(/\s+/g, " ").trim() === "Start1. Literal",
    "Markdown escapes ordered list marker after a hard break",
    secondLine?.text,
  );
  const altEntity = await planPaste(
    payload("<p><img src='notes.png' alt='A [B] &amp;copy;'></p>"),
    "markdown",
  );
  const altDom = mdRenderedText(altEntity?.text ?? "");
  check(
    htmlAttribute(htmlNodes(altDom, "img")[0], "alt") === "A [B] &copy;",
    "Markdown image alt preserves brackets and literal entities",
    altEntity?.text,
  );
  const mathPipeTable = await planPaste(
    payload("<table><tr><th>A</th></tr><tr><td>$|x|$</td></tr></table>"),
    "markdown",
  );
  check(
    renderChunks(mathPipeTable?.text ?? "", { math: true }).maths.some((m) => m.body === "|x|"),
    "Markdown table cell keeps inline math pipes intact",
    mathPipeTable?.text,
  );

  // HTML inline styles, block styles, pre-wrap and trailing <pre> newlines.
  const preWrap = await planPaste(
    payload("<div style='white-space: pre-wrap'>One  two\nThree</div>"),
    "markdown",
  );
  const preWrapDom = mdRenderedText(preWrap?.text ?? "");
  check(
    /  two[\s\S]*Three/.test(preWrap?.text ?? "") && htmlNodes(preWrapDom, "pre").length === 1,
    "white-space: pre-wrap preserves repeated spaces and newlines",
    preWrap?.text,
  );
  const literalPre = await planPaste(payload("<pre>A\n\n</pre>"), "markdown");
  const literalPreDom = mdRenderedText(literalPre?.text ?? "");
  check(
    htmlText(htmlNodes(literalPreDom, "code")[0] ?? literalPreDom) === "A\n\n",
    "<pre> preserves trailing blank lines",
    JSON.stringify(literalPre?.text),
  );
  const blockStyle = await planPaste(
    payload("<div style='font-weight: 700'>Heavy</div>"),
    "markdown",
  );
  check(
    JSON.stringify(tagTexts(mdRenderedText(blockStyle?.text ?? ""), "strong")) === '["Heavy"]',
    "block-level font-weight style is preserved",
    blockStyle?.text,
  );
  const combinedStyle = await planPaste(
    payload("<p>A <span style='font-weight:700;font-style:italic'>heavy</span> word</p>"),
    "markdown",
  );
  const combinedDom = mdRenderedText(combinedStyle?.text ?? "");
  check(
    JSON.stringify(tagTexts(combinedDom, "strong")) === '["heavy"]' &&
      JSON.stringify(tagTexts(combinedDom, "em")) === '["heavy"]',
    "combined bold and italic inline styles preserve both marks",
    combinedStyle?.text,
  );
  const styledLink = await planPaste(
    payload("<p>A <a style='font-weight:bold' href='https://example.test/'>link</a></p>"),
    "markdown",
  );
  const styledLinkDom = mdRenderedText(styledLink?.text ?? "");
  check(
    JSON.stringify(tagTexts(styledLinkDom, "strong")) === '["link"]' &&
      htmlAttribute(htmlNodes(styledLinkDom, "a")[0], "href") === "https://example.test/",
    "styled link preserves both emphasis and href",
    styledLink?.text,
  );

  // AsciiDoc contextual escaping, code, links and math brackets.
  const adocAttr = await planPaste(payload("<p>literal {empty} end</p>"), "asciidoc");
  check(
    htmlText(await renderedAsciidoc(adocAttr?.text ?? "")).trim() === "literal {empty} end",
    "AsciiDoc escapes literal attribute references",
    adocAttr?.text,
  );
  const adocCodeTick = await planPaste(payload("<p>Run <code>a`b</code>.</p>"), "asciidoc");
  check(
    JSON.stringify(tagTexts(await renderedAsciidoc(adocCodeTick?.text ?? ""), "code")) ===
      '["a`b"]',
    "AsciiDoc inline code preserves literal backticks without extra backslashes",
    adocCodeTick?.text,
  );
  const adocFence = await planPaste(payload("<pre><code>A\n----\nB</code></pre>"), "asciidoc");
  const adocFencePre = tagTexts(await renderedAsciidoc(adocFence?.text ?? ""), "pre");
  check(
    adocFencePre.length === 1 && adocFencePre[0].includes("----") && adocFencePre[0].includes("B"),
    "AsciiDoc listing fence widens beyond ---- inside code",
    adocFence?.text,
  );
  const adocLink = await planPaste(
    payload("<p>Open <a href='https://example.test/notes'>One, Two [draft]</a> now.</p>"),
    "asciidoc",
  );
  const adocLinkDom = await renderedAsciidoc(adocLink?.text ?? "");
  check(
    htmlAttribute(htmlNodes(adocLinkDom, "a")[0], "href") === "https://example.test/notes" &&
      htmlText(htmlNodes(adocLinkDom, "a")[0]).trim() === "One, Two [draft]",
    "AsciiDoc link preserves commas and brackets in its label",
    adocLink?.text,
  );
  const adocMathBracket = await planPaste(payload("<p>A $[x,y]$ B</p>"), "asciidoc");
  const adocMathChunks = await renderAsciidocChunks(adocMathBracket?.text ?? "", {
    baseDir: null,
    sourcePath: "",
    math: true,
  });
  check(
    JSON.stringify(adocMathChunks.maths.map((m) => m.body)) === '["[x,y]"]',
    "AsciiDoc inline math escapes closing brackets",
    adocMathBracket?.text,
  );

  // Typst contextual writing: intraword, spaces, raw ticks, literal enum, start counter.
  const typstIntraword = await planPaste(payload("<p>a<b>bolt</b>b</p>"), "typst");
  check(
    typstIntraword?.text === "a#strong[bolt]b",
    "Typst uses #strong[...] for intraword emphasis",
    typstIntraword?.text,
  );
  const typstSpaces = await planPaste(
    payload("<p>See<strong> the plan </strong>today</p>"),
    "typst",
  );
  check(
    typstSpaces?.text === "See *the plan* today",
    "Typst hoists boundary spaces outside emphasis delimiters",
    typstSpaces?.text,
  );
  const typstTicks = await planPaste(payload("<p>Use <code>`key`</code> here.</p>"), "typst");
  check(
    typstTicks?.text === 'Use #raw("`key`") here.',
    "Typst uses #raw(...) when inline code contains backticks",
    typstTicks?.text,
  );
  const typstEnum = await planPaste(payload("<p>7. Literal</p>"), "typst");
  check(
    typstEnum?.text === "7\\. Literal",
    "Typst escapes literal numbered-list prefixes",
    typstEnum?.text,
  );
  const typstStart = await planPaste(
    payload("<ol start='9'><li>Nine</li><li>Ten</li></ol>"),
    "typst",
  );
  check(
    typstStart?.text === "#enum(start: 9, [Nine], [Ten])",
    "Typst emits #enum(start: n, ...) for positive non-1 start counters",
    typstStart?.text,
  );

  // LaTeX contextual writing: package-free fallback vs loaded packages, code spaces, verbatim safety.
  const detectedPkgs = detectLatexPackages(
    "\\documentclass{article}\n% \\usepackage{ignored}\n\\usepackage{hyperref, amssymb}\n" +
      "\\usepackage[normalem]{ulem}\n\\begin{document}\n\\usepackage{late}\n\\end{document}",
  );
  check(
    detectedPkgs.has("hyperref") &&
      detectedPkgs.has("amssymb") &&
      detectedPkgs.has("ulem") &&
      !detectedPkgs.has("ignored") &&
      !detectedPkgs.has("late"),
    "detectLatexPackages reads active preamble packages and ignores comments and body",
    JSON.stringify([...detectedPkgs]),
  );

  const plainStrike = await planPaste(payload("<p>A <del>signal</del> here.</p>"), "latex");
  check(
    plainStrike?.text === "A signal here." &&
      plainStrike.notices.some((note) => note.includes("ulem")),
    "LaTeX strikethrough degrades safely without ulem and reports a notice",
    JSON.stringify(plainStrike),
  );
  const pkgStrike = await planPaste(payload("<p>A <del>signal</del> here.</p>"), "latex", {
    documentText: "\\documentclass{article}\n\\usepackage[normalem]{ulem}\n\\begin{document}\n",
  });
  check(
    pkgStrike?.text === "A \\sout{signal} here." && pkgStrike.notices.length === 0,
    "LaTeX strikethrough emits \\sout when ulem is loaded",
    JSON.stringify(pkgStrike),
  );

  const plainHref = await planPaste(
    payload("<p>Read <a href='https://example.test/'>this</a>.</p>"),
    "latex",
  );
  check(
    plainHref?.text === "Read this (\\texttt{https://example.test/})." &&
      plainHref.notices.some((note) => note.includes("hyperref")),
    "LaTeX link degrades safely without hyperref while keeping text and URL",
    JSON.stringify(plainHref),
  );
  const pkgHref = await planPaste(
    payload("<p>Read <a href='https://example.test/'>this</a>.</p>"),
    "latex",
    { documentText: "\\documentclass{article}\n\\usepackage{hyperref}\n\\begin{document}\n" },
  );
  check(
    pkgHref?.text === "Read \\href{https://example.test/}{this}." && pkgHref.notices.length === 0,
    "LaTeX link emits \\href when hyperref is loaded",
    JSON.stringify(pkgHref),
  );

  const plainTask = await planPaste(
    payload("<ul><li><input type='checkbox' checked>Done</li></ul>"),
    "latex",
  );
  check(
    plainTask?.text.includes("\\item[\\texttt{[x]}] Done") &&
      !plainTask.text.includes("\\checkmark"),
    "LaTeX task list degrades safely without amssymb",
    plainTask?.text,
  );
  const pkgTask = await planPaste(
    payload("<ul><li><input type='checkbox' checked>Done</li></ul>"),
    "latex",
    { documentText: "\\documentclass{article}\n\\usepackage{amssymb}\n\\begin{document}\n" },
  );
  check(
    pkgTask?.text.includes("\\item[$\\checkmark$] Done"),
    "LaTeX task list emits $\\checkmark$ when amssymb is loaded",
    pkgTask?.text,
  );

  const codeSpaces = await planPaste(payload("<p>A <code>x    y</code>.</p>"), "latex");
  check(
    codeSpaces?.text === "A \\texttt{x~~~~y}.",
    "LaTeX inline code preserves runs of spaces",
    codeSpaces?.text,
  );
  const verbatimEnd = await planPaste(payload("<pre>first\n\\end{verbatim}\nlast</pre>"), "latex");
  check(
    !verbatimEnd?.text.includes("\\begin{verbatim}") &&
      verbatimEnd?.text.includes("\\textbackslash{}end\\{verbatim\\}") &&
      verbatimEnd?.text.includes("last"),
    "LaTeX code block containing \\end{verbatim} avoids premature environment close",
    verbatimEnd?.text,
  );
}

console.log("\n=== clipboard priority, readers and math preservation ===");
{
  const tagTexts = (dom, tag) => htmlNodes(dom, tag).map((node) => htmlText(node).trim());

  // Clipboard representation priority and conflict controls.
  const mdLinkTransport = await planPaste(
    payload(null, "Label", "[Label](https://example.test/)"),
    "markdown",
  );
  check(
    mdLinkTransport?.source === "markdown" &&
      mdLinkTransport.text === "[Label](https://example.test/)",
    "explicit text/markdown wins over plain label for the same content",
    JSON.stringify(mdLinkTransport),
  );
  const richerMime = await planPaste(payload("<p>A Label</p>", "A Label", "A **Label**"), "latex");
  check(
    richerMime?.source === "markdown" && richerMime.text.includes("\\textbf{Label}"),
    "explicit text/markdown beats unformatted wrapper HTML of the same text",
    JSON.stringify(richerMime),
  );
  const latexWindowsPath = await planPaste(
    payload("<p><strong>File:</strong> C:\\Temp\\draft.txt</p>", "File: C:\\Temp\\draft.txt"),
    "latex",
  );
  check(
    latexWindowsPath?.source === "html" &&
      latexWindowsPath.text.includes("\\textbf{File:}") &&
      latexWindowsPath.text.includes("\\textbackslash{}"),
    "rich HTML with a Windows path converts instead of dropping formatting as LaTeX source",
    JSON.stringify(latexWindowsPath),
  );
  const latexRichMath = await planPaste(
    payload("<p><strong>Area:</strong> $x^2$.</p>", "Area: $x^2$."),
    "latex",
  );
  check(
    latexRichMath?.source === "html" &&
      latexRichMath.text.includes("\\textbf{Area:}") &&
      latexRichMath.text.includes("$x^2$"),
    "rich HTML with inline math converts and keeps both emphasis and formula",
    JSON.stringify(latexRichMath),
  );
  const latexCodeControl = await planPaste(
    payload("<pre><code>\\textbf{Source}</code></pre>", "\\textbf{Source}"),
    "latex",
  );
  check(
    latexCodeControl?.source === "latex" &&
      !latexCodeControl.converted &&
      latexCodeControl.text === "\\textbf{Source}",
    "highlighted LaTeX code snippet stays native LaTeX source",
    JSON.stringify(latexCodeControl),
  );
  const renderedHash = await planPaste(
    payload("<p><strong># Signal</strong></p>", "# Signal"),
    "typst",
  );
  check(
    renderedHash?.source === "html" && renderedHash.text === "*\\# Signal*",
    "rendered bold '# Signal' converts from HTML instead of becoming a Markdown heading",
    JSON.stringify(renderedHash),
  );

  // Markdown reader aligned with preview extensions, entities, inline/nested HTML.
  const mdEntity = await planPaste(payload(null, null, "A &copy; and &#xE9;."), "html");
  check(
    htmlText(parseFragment(mdEntity?.text ?? "")).trim() === "A © and é.",
    "Markdown reader decodes named and numeric HTML entities",
    mdEntity?.text,
  );
  const mdInlineTag = await planPaste(
    payload(null, null, "H<sub>2</sub>O and <kbd>Enter</kbd>."),
    "html",
  );
  const mdInlineDom = parseFragment(mdInlineTag?.text ?? "");
  check(
    JSON.stringify(tagTexts(mdInlineDom, "sub")) === '["2"]' &&
      htmlText(mdInlineDom).trim() === "H2O and Enter.",
    "Markdown reader preserves paired inline HTML tags",
    mdInlineTag?.text,
  );
  const mdInlineList = await planPaste(payload(null, null, "- H<sub>2</sub>O"), "html");
  check(
    JSON.stringify(tagTexts(parseFragment(mdInlineList?.text ?? ""), "sub")) === '["2"]',
    "Markdown reader preserves inline HTML tags inside lists",
    mdInlineList?.text,
  );
  const mdHighlight = await planPaste(payload(null, null, "This is ==marked==."), "html");
  check(
    JSON.stringify(tagTexts(parseFragment(mdHighlight?.text ?? ""), "mark")) === '["marked"]',
    "Markdown reader preserves ==highlight== as <mark>",
    mdHighlight?.text,
  );
  const mdFootnote = await planPaste(
    payload(null, null, "Text[^1].\n\n[^1]: Footnote body."),
    "html",
  );
  check(
    htmlText(parseFragment(mdFootnote?.text ?? "")).includes("Footnote body"),
    "Markdown reader preserves cited footnote definitions",
    mdFootnote?.text,
  );
  const mdNestedHtml = await planPaste(
    payload(null, null, "> <p>A <strong>detail</strong></p>\n>\n> After."),
    "html",
  );
  const mdNestedText = htmlText(parseFragment(mdNestedHtml?.text ?? ""));
  check(
    mdNestedText.includes("detail") && mdNestedText.includes("After."),
    "Markdown reader preserves HTML blocks nested inside blockquotes",
    mdNestedHtml?.text,
  );

  // HTML math across split inline spans.
  const splitSpanMath = await planPaste(
    payload("<p>Area: <span>$</span><b>x</b><span>^2$</span>.</p>"),
    "markdown",
  );
  check(
    JSON.stringify(
      renderChunks(splitSpanMath?.text ?? "", { math: true }).maths.map((m) => m.body),
    ) === '["x^2"]',
    "HTML reader recognizes inline math split across sibling spans",
    splitSpanMath?.text,
  );

  // Formula translation and original-expression preservation.
  const cubeRoot = translateTexToTypst("\\sqrt[3]{x}");
  check(
    cubeRoot.exact && cubeRoot.text === "root(3, x)",
    "TeX indexed root translates to Typst root(3, x)",
    JSON.stringify(cubeRoot),
  );
  const quotedMathText = translateTexToTypst('\\text{a "b"}');
  check(
    quotedMathText.exact && quotedMathText.text === '"a \\"b\\""',
    "TeX \\text with quotes escapes inner quotes for Typst",
    JSON.stringify(quotedMathText),
  );
  const prOp = translateTexToTypst("\\Pr(X > x)");
  check(
    prOp.exact && prOp.text === 'op("Pr")(X > x)',
    "TeX \\Pr operator translates cleanly to Typst",
    JSON.stringify(prOp),
  );
  const unknownTexMath = await planPaste(
    payload("<p>Matrix: $\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}$.</p>"),
    "typst",
  );
  check(
    unknownTexMath?.text.includes("#raw(") &&
      unknownTexMath.text.includes("pmatrix") &&
      unknownTexMath.notices.some((note) => note.includes("original TeX")),
    "untranslatable TeX math keeps original source and reports a notice in Typst",
    JSON.stringify(unknownTexMath),
  );
  const typstFrac = translateTypstToTex("frac(x, y)");
  check(
    typstFrac.exact && typstFrac.text === "\\frac{x}{y}",
    "Typst frac(x, y) translates to TeX \\frac{x}{y}",
    JSON.stringify(typstFrac),
  );
  const unsupportedTypstMath = await readTypst("Matrix $mat(1, 2; 3, 4)$ here.");
  const typstMathNode =
    unsupportedTypstMath[0]?.kind === "paragraph"
      ? unsupportedTypstMath[0].children.find((n) => n.kind === "math")
      : null;
  check(
    typstMathNode?.kind === "math" && typstMathNode.syntax === "typst",
    "unsupported Typst math keeps its syntax tag as typst",
    JSON.stringify(typstMathNode),
  );
  check(
    renderMarkdown(unsupportedTypstMath).includes("`mat(1, 2; 3, 4)`") &&
      renderTypst(unsupportedTypstMath).includes("$mat(1, 2; 3, 4)$"),
    "unsupported Typst math stays intact in Typst and preserves original source in Markdown",
    JSON.stringify({
      md: renderMarkdown(unsupportedTypstMath),
      typst: renderTypst(unsupportedTypstMath),
    }),
  );

  // AsciiDoc reader coverage.
  const adocRich = parseFragment(
    renderHtmlFragment(readAsciidoc("= Audit\n\nA __word__ and ^2^ and ~3~.")),
  );
  check(
    JSON.stringify(tagTexts(adocRich, "em")) === '["word"]' &&
      JSON.stringify(tagTexts(adocRich, "sup")) === '["2"]' &&
      JSON.stringify(tagTexts(adocRich, "sub")) === '["3"]',
    "AsciiDoc reader reads unconstrained italic, superscript and subscript",
    renderHtmlFragment(readAsciidoc("= Audit\n\nA __word__ and ^2^ and ~3~.")),
  );
  const adocTable = parseFragment(
    renderHtmlFragment(readAsciidoc('[cols="2*"]\n|===\n| A\\|B | C\n|===')),
  );
  check(
    JSON.stringify(renderedGrid(adocTable)) === '[["A|B","C"]]',
    "AsciiDoc reader keeps escaped pipes inside table cells",
    JSON.stringify(renderedGrid(adocTable)),
  );
  const adocNested = parseFragment(
    renderHtmlFragment(readAsciidoc("* Parent\n** Child\n* Sibling")),
  );
  check(
    htmlNodes(adocNested, "ul").length === 2,
    "AsciiDoc reader preserves nested list depth",
    renderHtmlFragment(readAsciidoc("* Parent\n** Child\n* Sibling")),
  );
  const adocBreak = parseFragment(renderHtmlFragment(readAsciidoc("First +\nSecond")));
  check(
    htmlNodes(adocBreak, "br").length === 1,
    "AsciiDoc reader preserves hard line breaks",
    renderHtmlFragment(readAsciidoc("First +\nSecond")),
  );
  const adocEntity = parseFragment(renderHtmlFragment(readAsciidoc("A &copy; and \\*word*.")));
  check(
    htmlText(adocEntity).trim() === "A © and *word*.",
    "AsciiDoc reader decodes entities and backslash escapes",
    htmlText(adocEntity).trim(),
  );

  // Typst reader coverage.
  const typstMathBlocks = await readTypst("= Audit\n\nArea $x^2$ and $frac(x, y)$.");
  const typstFormulas = typstMathBlocks.flatMap((b) =>
    b.kind === "paragraph" ? b.children.filter((n) => n.kind === "math").map((n) => n.tex) : [],
  );
  check(
    JSON.stringify(typstFormulas) === '["x^2","\\\\frac{x}{y}"]',
    "Typst reader translates supported Typst math to TeX",
    JSON.stringify(typstFormulas),
  );
  const typstCols = parseFragment(
    renderHtmlFragment(await readTypst("#table(columns: (1fr, 2fr), [A], [B], [C], [D])")),
  );
  check(
    JSON.stringify(renderedGrid(typstCols)) === '[["A","B"],["C","D"]]',
    "Typst reader counts columns specified as an array",
    JSON.stringify(renderedGrid(typstCols)),
  );
  const typstUnicode = parseFragment(renderHtmlFragment(await readTypst("A \\u{00E9}.")));
  check(
    htmlText(typstUnicode).trim() === "A é.",
    "Typst reader decodes \\u{...} Unicode escapes",
    htmlText(typstUnicode).trim(),
  );
  const typstFigure = parseFragment(
    renderHtmlFragment(await readTypst("#figure([Important], caption: [Caption])")),
  );
  check(
    htmlText(typstFigure).includes("Important") && htmlText(typstFigure).includes("Caption"),
    "Typst reader preserves non-image #figure content and caption",
    htmlText(typstFigure),
  );

  // LaTeX reader coverage.
  const latexEscCell = parseFragment(
    renderHtmlFragment(readLatex("\\begin{tabular}{ll}\nA\\&B & C \\\\\n\\end{tabular}")),
  );
  check(
    JSON.stringify(renderedGrid(latexEscCell)) === '[["A&B","C"]]',
    "LaTeX reader keeps escaped \\& inside tabular cells",
    JSON.stringify(renderedGrid(latexEscCell)),
  );
  const latexOptHeading = parseFragment(
    renderHtmlFragment(readLatex("\\section[Short]{Full}\n\nBody")),
  );
  check(
    JSON.stringify(tagTexts(latexOptHeading, "h1")) === '["Full"]',
    "LaTeX reader skips optional short titles on section commands",
    renderHtmlFragment(readLatex("\\section[Short]{Full}\n\nBody")),
  );
  const latexNestedList = parseFragment(
    renderHtmlFragment(
      readLatex(
        "\\begin{itemize}\n\\item Parent\n\\begin{itemize}\n\\item Child\n\\end{itemize}\n\\item Sibling\n\\end{itemize}",
      ),
    ),
  );
  check(
    htmlNodes(latexNestedList, "ul").length === 2,
    "LaTeX reader preserves nested itemize environments",
    renderHtmlFragment(
      readLatex(
        "\\begin{itemize}\n\\item Parent\n\\begin{itemize}\n\\item Child\n\\end{itemize}\n\\item Sibling\n\\end{itemize}",
      ),
    ),
  );
  const latexFloatCaption = parseFragment(
    renderHtmlFragment(
      readLatex(
        "\\begin{table}\n\\begin{tabular}{l}A \\\\\n\\end{tabular}\n\\caption{Keep this caption}\n\\end{table}",
      ),
    ),
  );
  check(
    htmlText(latexFloatCaption).includes("Keep this caption"),
    "LaTeX reader preserves table float captions",
    renderHtmlFragment(
      readLatex(
        "\\begin{table}\n\\begin{tabular}{l}A \\\\\n\\end{tabular}\n\\caption{Keep this caption}\n\\end{table}",
      ),
    ),
  );
}

console.log("\n=== currency and math contract ===");
const money = ["R$50", "R$ 10.000", "R$ 15.200,75", "US$5", "US$5.00", "C$8,123.50"];
function formulas(items) {
  return items.flatMap((node) =>
    node.kind === "math"
      ? [node.tex]
      : "children" in node
        ? formulas(node.children)
        : "blocks" in node
          ? formulas(node.blocks)
          : node.kind === "list"
            ? node.items.flatMap((item) => formulas(item.blocks))
            : node.kind === "table"
              ? [...(node.header ?? []), ...node.rows.flat()].flatMap(formulas)
              : [],
  );
}
for (const amount of money) {
  for (const source of [
    amount,
    amount + " e " + amount,
    "**" + amount + "**",
    amount + " and $ a + b $",
    "$x$ and " + amount,
  ]) {
    const expected = source.replace(/\$/g, (dollar, at) =>
      source.slice(at - 1, at) === "R" ||
      source.slice(at - 1, at) === "C" ||
      source.slice(at - 2, at) === "US"
        ? "\\$"
        : dollar,
    );
    const output = escapeMarkdownCurrency(source);
    check(output === expected, "minimal escapes: " + source, JSON.stringify(output));
    check(escapeMarkdownCurrency(output) === output, "idempotent: " + source);
    const actual = await planPaste(payload(null, source), "markdown");
    check(actual?.text === expected && actual.converted, "native plan: " + source);
  }
}
const originals = [
  "Você está autorizando uma média de **R$50/dia, R$350/semana e ~R\\$1.500/mês**, e aceitando disputar cliques oferecendo **até R\\$13,50 por clique",
  "Você pode subir gradualmente (em dólares canadenses): C$5 → C$6 → C$7,50 etc. Eu evitaria começar diretamente em C$13,50.",
];
const currencyOnly = [
  ...originals,
  "US$5 and US$7",
  "R$50 e R$40",
  "$2.00 and $3.50",
  "$2.00–$3.50",
  "$2.00-$3.50",
  "$2.00/$3.50",
  "$5 + $7 = $12",
  "$10 > $5",
  "It costs $50 ($40 for members)",
  '"$50" or "$40"',
  "$350/week and ~$1,500/month",
  "U$S100 e U$S 100",
  "-$5, $-5, R$ -10,50, ($50), $.50",
  "R$\u00a015.200,75 / C$\u202f8,123.50",
  "US$1 000 and C$8'123.50",
  "R$50\\\nUS$5\r\nC$8,123.50",
];
for (const source of currencyOnly) {
  const expected = source.replace(/(?<!\\)\$/g, "\\$");
  const result = escapeMarkdownCurrency(source);
  check(
    result === expected &&
      analyzeMath(source).math.length === 0 &&
      formulas(await readMarkdown(source)).length === 0,
    "literal currency: " + JSON.stringify(source),
    result,
  );
}
const mathCases = [
  ["$[a](b)$", ["[a](b)"]],
  ["$ a + b $", ["a + b"]],
  ["$ a - b $", ["a - b"]],
  ["$ a * b $", ["a * b"]],
  ["$ a / bc $", ["a / bc"]],
  ["$ ^{1} $", ["^{1}"]],
  ["$ E_{n} $", ["E_{n}"]],
  ["$ L $", ["L"]],
  ["$ 2\\gamma\\hbar\\omega_x $", ["2\\gamma\\hbar\\omega_x"]],
  ["$5$", ["5"]],
  ["$ 5 $", []],
  ["$ -5 $", ["-5"]],
  ["$2x + 1$", ["2x + 1"]],
  ["$10^6$", ["10^6"]],
  ["$1/2$", ["1/2"]],
  ["$2/ab$", ["2/ab"]],
  ["$2M$", ["2M"]],
  ["f$2x+1$", ["2x+1"]],
  ["R$2x+1$", ["2x+1"]],
  ["Al$_x$Ga$_{1-x}$As", ["_x", "_{1-x}"]],
  ["assuming$^29$", ["^29"]],
  ["R$5$ and $x$", ["x"]],
  ["$50/day$", ["50/day"]],
  ["$5 + tax$", ["5 + tax"]],
  ["$5 and $x$", ["x"]],
  ["$5 + $x$", ["x"]],
  ["$50/day and $x$", ["x"]],
  ["$x$2", []],
  ["The symbol \\$ precedes $ a + b $", ["a + b"]],
  ["$ foo bar $ and $x$", ["x"]],
  ["$a*b*c$", ["a*b*c"]],
  ["$\\{x\\}$", ["\\{x\\}"]],
  ["\\(x + y\\)", ["x + y"]],
  ["\\[x^2\\]", ["x^2"]],
  ["$$x^2\n+ y^2$$", ["x^2\n+ y^2"]],
  ["$a → b$ and $x'$ and $x@@y$", ["a → b", "x'", "x@@y"]],
  ["[$x$](https://example.com/$5) and | $y$ |", ["x", "y"]],
];
for (const [source, expected] of mathCases) {
  const scanned = analyzeMath(source).math.map((range) => range.body);
  check(
    JSON.stringify(scanned) === JSON.stringify(expected),
    "math ranges: " + source,
    JSON.stringify(scanned),
  );
  const read = formulas(await readMarkdown(source));
  check(
    JSON.stringify(read) === JSON.stringify(expected),
    "math before Markdown tokenization: " + source,
    JSON.stringify(read),
  );
}
const protectedSnippets = [
  "https://example.com/$5",
  "www.example.com/$5",
  "`R$50 and $x$`",
  "``R$50 ` and $x$``",
  "`R$50\nUS$5`",
  "````md\nR$50\n```\nUS$5\n````",
  "~~~\nR$50\n~~~",
  "```\nR$50",
  "> - ````\n>   R$50\n>   ```\n>   US$5\n>   ````",
  "    R$50\n    US$5",
  '[price](https://example.com/$5 "R$50")',
  "![image](./$5.png)",
  '[price]: https://example.com/$5 "R$50"',
  "<https://example.com/$5>",
  '<p title="R$50">safe</p>',
  "<!-- R$50 -->",
  "<code>R$50</code>",
  "<pre>R$50</pre>",
  "$\\text{R\\$50}$",
  "$$\\text{R\\$50}$$",
  "\\[\\text{R\\$50}\\]",
  "\\(\\text{R\\$50}\\)",
];
for (const source of protectedSnippets) {
  check(escapeMarkdownCurrency(source) === source, "protected source: " + JSON.stringify(source));
  check(
    escapeMarkdownCurrency(source + "\n\nR$7") === source + "\n\nR\\$7" ||
      source.startsWith("```\n"),
    "prose resumes after protected region: " + JSON.stringify(source),
  );
}
for (let count = 0; count <= 6; count++) {
  const source = "\\".repeat(count) + "$5";
  const expected = "\\".repeat(count + (count % 2 === 0 ? 1 : 0)) + "$5";
  check(escapeMarkdownCurrency(source) === expected, "backslash parity " + count);
}
check(
  formulas(await readMarkdown("R\\$50 and R\\$40")).length === 0 &&
    renderMarkdown(await readMarkdown("R\\$50 and R\\$40")) === "R\\$50 and R\\$40",
  "Markdown escapes decode once",
);
for (const source of [
  "<p>R<span>$50 and R</span>$40</p>",
  "<p><span>US</span><span>$5+$</span>7</p>",
  "<p>R$50 e <strong>R$40</strong></p>",
]) {
  const blocks = await readHtml(source);
  check(
    formulas(blocks).length === 0 && !renderHtmlFragment(blocks).includes("katex"),
    "HTML adjacent text context: " + source,
  );
}
const htmlSlash = await readHtml("<p>R\\$50 and R\\$40</p>");
check(
  renderMarkdown(htmlSlash) === "R\\\\\\$50 and R\\\\\\$40",
  "HTML visible backslashes are retained",
);
for (const amount of money) {
  const blocks = await readHtml("<p>" + amount + "</p>");
  check(
    renderMarkdown(blocks) === amount.replace("$", "\\$") &&
      renderTypst(blocks) === amount.replace("$", "\\$") &&
      renderAsciidoc(blocks) === amount &&
      renderHtmlFragment(blocks).includes(amount),
    "currency through all renderers: " + amount,
  );
}
const annotated = await readHtml(
  '<span class="katex"><math><semantics><annotation encoding="application/x-tex">\\text{R\\$50}</annotation></semantics></math></span>',
);
check(formulas(annotated)[0] === "\\text{R\\$50}", "semantic HTML math is authoritative");
for (const [data, expected] of [
  [payload(null, null, "\n\nR$50\n\n"), "\n\nR\\$50\n\n"],
  [payload(null, "plain R$50", "# unrelated R$7"), "plain R\\$50"],
  [payload("<strong>decoration R$7</strong>", "# Source R$50"), "# Source R\\$50"],
]) {
  const result = await planPaste(data, "markdown");
  check(
    result?.text === expected && result.converted && !result.block,
    "selected representation without block formatting",
    JSON.stringify(result),
  );
}
for (const source of [
  "`R$5`",
  "```\nR$5",
  "$x + y$",
  "\\(x + y\\)",
  "[label](https://example.com/$5)",
  '<span title="R$5">',
]) {
  const position = source.includes("https:")
    ? source.indexOf("https:")
    : source.indexOf("$5") >= 0
      ? source.indexOf("$5") + 1
      : Math.floor(source.length / 2);
  check(
    !markdownProseSelection(source, [{ from: position, to: position }]),
    "protected insertion: " + source,
  );
}
check(
  markdownProseSelection("R$50 and $x$ after", [{ from: 4, to: 4 }]) &&
    markdownProseSelection("$x$", [{ from: 3, to: 3 }]),
  "currency and completed math boundaries are prose",
);
check(
  !markdownProseSelection("text `code`", [
    { from: 0, to: 0 },
    { from: 8, to: 8 },
  ]),
  "mixed multi-selection guard",
);
for (const [file, baseline] of Object.entries(
  JSON.parse(readFileSync(new URL("./fixtures/math-inventory.json", import.meta.url), "utf8")),
)) {
  const sourceUrl = new URL("../" + file, import.meta.url);
  const source = readFileSync(sourceUrl, "utf8").replace(/\r\n/g, "\n");
  check(
    createHash("sha256").update(source).digest("hex") === baseline.sha256,
    "independent synthetic baseline source hash: " + file,
  );
  const actual = analyzeMath(source).math.map(({ body, display, from, to }) => ({
    body,
    display,
    src0: from,
    src1: to,
  }));
  check(
    JSON.stringify(actual) === JSON.stringify(baseline.entries),
    "every baseline body/range/display kind: " + file,
  );
}
const malformed = "\\( ".repeat(20_000) + "$5 and ".repeat(15_000);
const started = performance.now();
escapeMarkdownCurrency(malformed);
check(
  performance.now() - started < 4000,
  "bounded malformed delimiter work",
  Math.round(performance.now() - started) + "ms",
);
const oversizedMoney = await planPaste(payload(null, "R$50 ".repeat(210_000)), "markdown");
check(
  oversizedMoney?.converted === false &&
    oversizedMoney.notices.some((n) => n.includes("too large")),
  "currency size cap retains fallback notice",
);

check(
  detectTextSyntax("- first\n- second\n\n@ref <label>\n\n$ 5 $")?.language === "typst",
  "native Typst numeric math retains its threshold signal",
);
check(
  scoreTypst("- first\n- second\n\n@ref <label>\n\nR$5 e R$7") === 3 &&
    detectTextSyntax("- first\n- second\n\n@ref <label>\n\nR$5 e R$7") === null,
  "currency does not award a false Typst threshold point",
);
check(
  escapeMarkdownCurrency("\\[unfinished R$50") === "\\[unfinished R$50",
  "unfinished explicit math protects its contents",
);
check(
  !markdownProseSelection("$x\n\nR$50", [{ from: 2, to: 2 }]),
  "unfinished math context ends at its own source line",
);
check(
  analyzeMath("😀 Café\r\nR$50 and $x$ final").math[0]?.from === 18,
  "CRLF and non-BMP source offsets remain UTF-16 positions",
);
const privateMarker = "\ue000PASTEMATH0:0\ue001";
const markerRead = await readMarkdown(privateMarker + " $x$");
check(
  renderMarkdown(markerRead).includes(privateMarker) &&
    JSON.stringify(formulas(markerRead)) === '["x"]',
  "literal placeholder-like input cannot become a formula",
);
check(
  JSON.stringify(analyzeMath("$x" + "\\".repeat(2) + "$").math.map((range) => range.body)) ===
    JSON.stringify(["x" + "\\".repeat(2)]) && analyzeMath("$x\\$").math.length === 0,
  "closing delimiter uses full backslash parity",
);
check(
  escapeMarkdownCurrency("Cr$ and Cz$") === "Cr$ and Cz$",
  "numberless currency prefixes remain ordinary text",
);

// ---------------------------------------------------------------------------
// LaTeX as a paste destination and source.
//
// Rich text and explicitly represented Markdown can be converted to LaTeX;
// text-only and recognizable LaTeX source must stay exactly as copied.
// ---------------------------------------------------------------------------
console.log("\n=== LaTeX: escaping ===");
{
  // The ten characters LaTeX treats as markup. Every one of them in pasted prose
  // is a compile error if it reaches the output unescaped.
  check(escapeLatex("50%") === "50\\%", "a percent is escaped", escapeLatex("50%"));
  check(escapeLatex("a_b") === "a\\_b", "an underscore is escaped", escapeLatex("a_b"));
  check(escapeLatex("$5") === "\\$5", "a dollar is escaped", escapeLatex("$5"));
  check(escapeLatex("A&B") === "A\\&B", "an ampersand is escaped", escapeLatex("A&B"));
  check(escapeLatex("#1") === "\\#1", "a hash is escaped", escapeLatex("#1"));
  check(escapeLatex("{x}") === "\\{x\\}", "braces are escaped", escapeLatex("{x}"));
  check(escapeLatex("~") === "\\textasciitilde{}", "a tilde becomes its command");
  check(escapeLatex("^") === "\\textasciicircum{}", "a caret becomes its command");
  check(
    escapeLatex("a\\b") === "a\\textbackslash{}b",
    "a backslash becomes its command",
    escapeLatex("a\\b"),
  );
  // The order matters: the backslash replacement introduces braces, and a later
  // pass would escape those if the order were wrong.
  check(
    !escapeLatex("a\\b").includes("\\{\\}"),
    "the backslash replacement is not escaped again",
    escapeLatex("a\\b"),
  );
  check(escapeLatex("plain prose") === "plain prose", "ordinary prose is untouched");
}

console.log("\n=== LaTeX: source pastes unchanged ===");
{
  const command = String.raw`\usepackage[a4paper,margin=0.1in]{geometry}`;
  const fragments = [
    ["the reported command", command],
    ["a partial subscript and percent comment", "x_1 % comment"],
    ["a custom command and math", String.raw`\myCustomCommand{a_b} $\alpha^2$`],
    ["control symbols", String.raw`\{x\} \% \\`],
    ["surrounding blank lines", `\n\n${command}\n\n`],
    ["Markdown-shaped source", "## Heading\n\n- one\n- two"],
  ];
  for (const [label, text] of fragments) {
    const data = payload(null, text);
    const choice = chooseSource(data, "latex");
    const result = await planPaste(data, "latex");
    check(choice.native, `${label}: native paste`, JSON.stringify(choice));
    check(result?.text === text && !result.converted, `${label}: exact source`, result?.text);
  }

  for (const [label, text, html] of [
    ["highlighted command", command, `<span style="color:blue">${command}</span>`],
    ["highlighted partial math", "x_1", '<div style="white-space: pre"><span>x_1</span></div>'],
    ["inline highlighted subscript", "x_1", '<span style="color:blue">x_1</span>'],
    ["inline highlighted braces", "{geometry}", "<span>{geometry}</span>"],
    ["inline highlighted comment", "% a comment", "<span>% a comment</span>"],
    ["code fragment", "a_b % note", "<pre><code>a_b % note</code></pre>"],
    ["inline math", "$x_1$", "<span>$x_1$</span>"],
  ]) {
    const data = payload(html, text);
    const choice = chooseSource(data, "latex");
    const result = await planPaste(data, "latex");
    check(choice.native && result?.text === text, `${label}: exact source`, JSON.stringify(choice));
  }

  for (const [label, input] of [
    ["saved", { saved: true, language: "latex", buffer: "" }],
    ["detected", { saved: false, language: "markdown", buffer: "\\documentclass{article}\n" }],
  ]) {
    const destination = resolvePasteDestination(input);
    const result = await planPaste(payload(null, command), destination.language);
    check(
      destination.language === "latex" && result?.text === command && !result.converted,
      `${label} LaTeX destination keeps the command`,
      JSON.stringify(destination),
    );
  }
}

console.log("\n=== LaTeX: rich text and Markdown are converted ===");
{
  // The `chooseSource` short-circuit. Before the fix these took the plain path
  // and arrived as raw markup.
  const rich = await planPaste(
    {
      text: "Title\n\nSome strong text",
      html: "<h1>Title</h1><p>Some <strong>strong</strong> text</p>",
      markdown: null,
    },
    "latex",
    {},
  );
  check(
    rich.text.includes("\\section{Title}"),
    "a rich heading becomes \\section",
    rich.text.slice(0, 80),
  );
  check(
    rich.text.includes("\\textbf{strong}"),
    "rich emphasis becomes \\textbf",
    rich.text.slice(0, 80),
  );
  const richSpecial = await planPaste(
    payload("<p>50% of a_b is <strong>important</strong></p>", "50% of a_b is important"),
    "latex",
  );
  check(
    richSpecial.text.includes("50\\%") &&
      richSpecial.text.includes("a\\_b") &&
      richSpecial.text.includes("\\textbf{important}"),
    "formatted prose still escapes its LaTeX special characters",
    richSpecial.text,
  );
  const richPre = await planPaste(
    payload('<p style="white-space: pre-wrap">Hello <strong>bold</strong></p>', "Hello bold"),
    "latex",
  );
  check(
    richPre.text.includes("\\textbf{bold}"),
    "rich formatting converts even with preformatted spacing",
    richPre.text,
  );

  const markdown = await planPaste(
    { text: "## Heading\n\n- one\n- two", html: null, markdown: "## Heading\n\n- one\n- two" },
    "latex",
    {},
  );
  check(
    markdown.text.includes("\\subsection{Heading}"),
    "a Markdown heading becomes \\subsection",
    markdown.text.slice(0, 80),
  );
  check(
    markdown.text.includes("\\begin{itemize}") && markdown.text.includes("\\item one"),
    "a Markdown list becomes itemize",
    markdown.text.slice(0, 120),
  );
}

console.log("\n=== LaTeX: real paste-handler routing ===");
{
  // Run the actual shell handler with the browser and image boundaries stubbed.
  // This checks whether CodeMirror receives the event, which the pure planner
  // cannot prove and the UI suite otherwise needs a running application for.
  const shell = ts.createSourceFile(
    "main.ts",
    readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const declaration = shell.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "installPasteHandlers",
  );
  if (!declaration) throw new Error("main.ts no longer declares installPasteHandlers");
  const code = ts.transpileModule(declaration.getText(shell), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;

  function handlerFor(doc, buffer) {
    let handler;
    const conversions = [];
    const target = { closest: () => null };
    const contentDOM = {
      contains: (node) => node === target,
      addEventListener: (name, listener) => {
        if (name === "paste") handler = listener;
      },
    };
    const context = {
      window: { addEventListener() {}, setTimeout() {} },
      editor: {
        view: { contentDOM },
        cursorInfo: () => ({ selectionLength: 0 }),
        getDoc: () => buffer,
        inCodeContext: () => false,
        prepareNativePaste() {},
      },
      previewPane: { contains: () => false, addEventListener() {} },
      api: { isWebSource: () => false },
      doc,
      settings: { richPaste: true },
      plainPastePending: false,
      handleImagePaste: () => false,
      imageContext: () => ({}),
      resolvePasteDestination,
      chooseSource,
      capturePasteOwner: () => ({}),
      applyRichPaste: (data, destination) => {
        conversions.push({ data, destination });
        return Promise.resolve();
      },
      escapeMarkdownCurrency,
      console,
    };
    runInNewContext(`${code}\ninstallPasteHandlers();`, context);
    if (!handler) throw new Error("paste handler was not installed");
    return {
      dispatch(data) {
        const event = {
          target,
          clipboardData: {
            getData: (type) =>
              ({ "text/plain": data.text, "text/html": data.html, "text/markdown": data.markdown })[
                type
              ] ?? "",
          },
          prevented: false,
          stopped: false,
          preventDefault() {
            this.prevented = true;
          },
          stopPropagation() {
            this.stopped = true;
          },
        };
        handler(event);
        return event;
      },
      conversions,
    };
  }

  const command = String.raw`\usepackage[a4paper,margin=0.1in]{geometry}`;
  for (const [label, doc, buffer] of [
    ["saved", { path: "C:/paper.tex", language: "latex" }, ""],
    ["detected", { path: null, language: "markdown" }, "\\documentclass{article}\n"],
    ["default", { path: null, language: "latex" }, ""],
  ]) {
    const h = handlerFor(doc, buffer);
    for (const data of [
      payload(null, command),
      payload("<pre><span>highlighted</span></pre>", command),
      payload(null, "\n\nx_1 % note\n\n"),
    ]) {
      const event = h.dispatch(data);
      check(
        !event.prevented && !event.stopped && h.conversions.length === 0,
        `${label} LaTeX source reaches native paste`,
        JSON.stringify(data),
      );
    }
  }

  const h = handlerFor({ path: "C:/paper.tex", language: "latex" }, "");
  const rich = h.dispatch(payload("<h1>Intro</h1><p><strong>bold</strong></p>", "Intro\nbold"));
  check(rich.prevented && h.conversions.length === 1, "rich HTML still reaches conversion");
  const markdown = h.dispatch(payload(null, "## Heading", "## Heading"));
  check(
    markdown.prevented && h.conversions.length === 2,
    "explicit Markdown still reaches conversion",
  );
}

console.log("\n=== LaTeX: the block constructs ===");
{
  const blocks = await readMarkdown(
    "| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```\ncode\n```\n\n> quoted\n",
  );
  const latex = renderLatex(blocks);
  check(latex.includes("\\begin{tabular}{ll}"), "a table becomes tabular", latex.slice(0, 90));
  check(latex.includes("A & B"), "table cells are separated with &");
  check(latex.includes("\\begin{verbatim}"), "code becomes verbatim");
  check(latex.includes("\\begin{quote}"), "a quote becomes the quote environment");
}

console.log("\n=== LaTeX: math is passed through, not escaped ===");
{
  // Escaping math would turn `\alpha` into `\textbackslash{}alpha`, which is the
  // single worst outcome for a reader pasting a formula.
  const blocks = await readMarkdown(
    "Inline $\\alpha + \\beta$ and display:\n\n$$\\int_0^1 x\\,dx$$\n",
  );
  const latex = renderLatex(blocks);
  check(latex.includes("\\alpha + \\beta"), "inline math keeps its commands", latex.slice(0, 90));
  check(!latex.includes("\\textbackslash{}alpha"), "math is not escaped");
  check(latex.includes("\\int_0^1"), "display math keeps its commands");
}

console.log("\n=== LaTeX: reading LaTeX source back ===");
{
  // The inverse direction, so `.tex` pastes into the other four.
  const blocks = readLatex(
    "\\section{Intro}\n\nSome \\textbf{bold} and \\emph{italic} text.\n\n\\begin{itemize}\n\\item one\n\\item two\n\\end{itemize}\n",
  );
  check(
    blocks.some((block) => block.kind === "heading"),
    "a section is read as a heading",
  );
  const markdown = renderMarkdown(blocks);
  check(markdown.includes("# Intro"), "a section becomes an H1", markdown.slice(0, 60));
  check(markdown.includes("**bold**"), "textbf becomes strong", markdown.slice(0, 120));
  check(markdown.includes("*italic*"), "emph becomes emphasis");
  check(markdown.includes("- one"), "itemize becomes a list");
}

console.log("\n=== LaTeX: a whole document reads only its body ===");
{
  const blocks = readLatex(
    "\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\nThe body text.\n\\end{document}\n",
  );
  const markdown = renderMarkdown(blocks);
  check(markdown.includes("The body text."), "the body is kept", markdown.slice(0, 60));
  check(!markdown.includes("documentclass"), "the preamble is dropped");
  check(!markdown.includes("usepackage"), "the packages are dropped");
}

console.log("\n=== LaTeX: unknown markup survives as text ===");
{
  // A paste that silently deletes half the reader's document is worse than one
  // that leaves it as source.
  const blocks = readLatex("The value is \\alpha and \\cite{knuth}.");
  const markdown = renderMarkdown(blocks);
  check(markdown.includes("\\alpha"), "an unknown command survives", markdown.slice(0, 80));
  check(markdown.includes("knuth"), "a citation key survives");
}

// Buffers shared by the document-type sections below.
const TYPE_SAMPLES = {
  json: '{\n  "name": "mdraft",\n  "version": "1.0.0",\n  "private": true\n}\n',
  jsonArray: '[{ "id": 1 }, { "id": 2 }]',
  jsonTyping: '{\n  "name": "mdr',
  css: "body {\n  margin: 0;\n  font-family: sans-serif;\n}\n",
  cssMinified: "a{color:red}b{margin:0;padding:0}",
  cssAtRules:
    "@media (max-width: 600px) {\n  .nav:not(.open) { display: none; }\n}\n:root {\n  --accent: #06c;\n}\n",
  javascript: "function hello(name) {\n  console.log(`hi ${name}`);\n}\n",
  module: 'import { a } from "./a.js";\n\nexport const b = () => a + 1;\n',
  // Calls with object arguments and `default:` labels look like CSS rules and
  // declarations; the selector check must leave them to JavaScript.
  callsAndSwitch:
    "const app = create({ debug: true });\n" +
    "function route(kind) {\n  switch (kind) {\n    case 1: return a();\n    default: return b();\n  }\n}\n" +
    "app.use({ port: 8080; host: x });\n",
  markdownWithCode:
    "# Notes\n\nSome **bold** text and a [link](https://example.com).\n\n" +
    "```js\nconst a = 1;\nfunction f() { return a; }\n```\n\n" +
    "```css\nbody { margin: 0; padding: 0; }\n```\n",
  typst: "= Title\n\n#let x = 5\n#show heading: it => { it }\n\nSome text.\n",
  latex: String.raw`\documentclass{article}
\usepackage{amsmath}
\begin{document}
\section{Intro}
Hello {\bf world: yes}.
\end{document}
`,
  html: "<!doctype html>\n<html><head><style>body { margin: 0; color: red; }</style><script>const a = 1;\nfunction f() { console.log(a); }</script></head><body><p>Hi</p></body></html>",
  asciidoc: "= Document\n:toc: left\n\nNOTE: a note.\n",
  prose: "This is a sentence; and another one;\nlet me explain: nothing here;\nok;\n",
  markdownReference: "[1]: https://example.com\n\nSee [the site][1].\n",
};

console.log("\n=== document type: JSON, CSS and JavaScript ===");
{
  const language = (text) => detectDocumentSyntax(text)?.language ?? null;
  check(language(TYPE_SAMPLES.json) === "json", "a JSON object is JSON");
  check(language(TYPE_SAMPLES.jsonArray) === "json", "a JSON array is JSON");
  check(
    language(TYPE_SAMPLES.jsonTyping) === "json",
    "an object still being typed is JSON from its first quoted key",
  );
  check(
    !isJsonDocument("42") && !isJsonDocument('"text"'),
    "a JSON scalar is not a JSON document: prose can be one too",
  );
  check(
    !isJsonDocument(TYPE_SAMPLES.markdownReference) && !isJsonDocument("[ ] buy milk\n"),
    "a Markdown reference or task list is not JSON",
  );
  check(
    language(TYPE_SAMPLES.css) === "css",
    "a stylesheet is CSS",
    String(scoreCss(TYPE_SAMPLES.css)),
  );
  check(language(TYPE_SAMPLES.cssMinified) === "css", "a minified stylesheet is CSS");
  check(language(TYPE_SAMPLES.cssAtRules) === "css", "at-rules, pseudo-classes and :root are CSS");
  check(
    language(TYPE_SAMPLES.javascript) === "javascript",
    "a function declaration with console output is JavaScript",
    String(scoreJavascript(TYPE_SAMPLES.javascript)),
  );
  check(language(TYPE_SAMPLES.module) === "javascript", "an ES module is JavaScript");
  check(
    language(TYPE_SAMPLES.callsAndSwitch) === "javascript" &&
      scoreCss(TYPE_SAMPLES.callsAndSwitch) === 0,
    "object arguments and switch labels are not CSS rules",
    `css ${scoreCss(TYPE_SAMPLES.callsAndSwitch)}`,
  );
  check(language("const x = 1;\n") === null, "one binding is too thin to name a script");
}

console.log("\n=== document type: markup is never reclassified ===");
{
  const expected = {
    markdownWithCode: "markdown",
    typst: "typst",
    latex: "latex",
    html: "html",
    asciidoc: "asciidoc",
    prose: null,
    markdownReference: null,
  };
  for (const [name, language] of Object.entries(expected)) {
    const found = detectDocumentSyntax(TYPE_SAMPLES[name]);
    check(
      (found?.language ?? null) === language,
      `${name} stays ${language ?? "undetected"}`,
      String(found?.language ?? null),
    );
  }
  // Every markup answer is the paste classifier's own, score and lead included.
  const corpus = [
    "# Title\n\nSome **bold** text.\n",
    "= Title\n\nPlain text.\n",
    "= Title\n:toc: left\n",
    "<div><p>Hi</p></div>",
    "\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n",
    "- first\n- second\n\n@ref <label>\n\n$ 5 $",
    "Just a sentence.",
  ];
  const same = corpus.every(
    (text) =>
      JSON.stringify(detectDocumentSyntax(text)) ===
      JSON.stringify(detectTextSyntax(text, "document")),
  );
  check(same, "a markup buffer gets exactly the document-mode markup answer");
  // A lazy comment pattern rescans to the end of the text for every opener
  // without a closer; glob-like prose is full of them.
  const globs = "Copy src/*.md and docs/*.txt here. ".repeat(Math.ceil(DETECTION_SAMPLE / 35));
  const started = performance.now();
  detectDocumentSyntax(globs.slice(0, DETECTION_SAMPLE));
  const elapsed = performance.now() - started;
  check(elapsed < 1000, "unclosed comment openers are scanned once", `${elapsed.toFixed(1)} ms`);
}

console.log("\n=== Save As offers the detected web source ===");
{
  const suggest = (buffer) =>
    suggestSave({
      path: null,
      language: "markdown",
      buffer,
      defaultExtension: "md",
      defaultLanguage: "markdown",
    });
  const json = suggest(TYPE_SAMPLES.json);
  check(json.language === "json" && json.extension === "json", "untitled JSON is saved as .json");
  const css = suggest(TYPE_SAMPLES.css);
  check(css.language === "css" && css.extension === "css", "untitled CSS is saved as .css");
  const js = suggest(TYPE_SAMPLES.module);
  check(
    js.language === "javascript" && js.extension === "js",
    "untitled JavaScript is saved as .js",
  );
  const saved = suggestSave({
    path: "C:/notes/today.md",
    language: "markdown",
    buffer: TYPE_SAMPLES.json,
    defaultExtension: "md",
    defaultLanguage: "markdown",
  });
  check(
    saved.language === "markdown" && saved.extension === null,
    "a saved file keeps its own language whatever it contains",
  );
}

console.log("\n=== status-bar document type ===");
{
  const base = { buffer: "", defaultExtension: "md", defaultLanguage: "markdown" };
  const saved = (path, language, buffer = "") => documentType({ ...base, path, language, buffer });
  const typ = saved("C:/books/orange-book.typ", "typst");
  check(
    typ.label === "Typst" && typ.origin === "extension" && typ.detail.includes(".typ"),
    "a .typ file is Typst, from its extension",
    JSON.stringify(typ),
  );
  const txt = saved("notes.txt", "plaintext");
  check(
    txt.label === "Plain Text" && txt.detail.includes(".txt") && !txt.detail.includes("Markdown"),
    "a .txt file is Plain Text, from its extension",
    JSON.stringify(txt),
  );
  check(saved("pkg.sty", "latex").label === "LaTeX", "a .sty package is LaTeX");
  const unknown = saved("script.py", "markdown");
  check(
    unknown.label === "Markdown" && unknown.detail.includes("not a recognised type"),
    "an unrecognised extension says it is edited as Markdown",
    unknown.detail,
  );
  check(
    saved("C:/dir.v2/README", "markdown").detail.startsWith("No extension"),
    "a dot in a folder name is not an extension",
  );
  check(
    saved("C:/notes/today.md", "markdown", TYPE_SAMPLES.json).label === "Markdown",
    "a saved file's contents are never scanned",
  );

  const untitled = (buffer, overrides = {}) =>
    documentType({ ...base, path: null, language: "markdown", buffer, ...overrides });
  const json = untitled(TYPE_SAMPLES.json);
  check(
    json.label === "JSON" && json.origin === "content" && json.detail.includes(".json"),
    "untitled JSON is named from its content, with the extension Save As offers",
    JSON.stringify(json),
  );
  const empty = untitled("");
  check(
    empty.label === "Markdown" && empty.origin === "default",
    "an empty buffer is the editor language",
  );
  const plain = untitled("hello", { defaultExtension: "txt" });
  check(
    plain.label === "Plain Text" && plain.origin === "default",
    "an undetected buffer under a .txt default is Plain Text",
  );
  const typst = untitled(TYPE_SAMPLES.typst, { language: "typst" });
  check(
    typst.label === "Typst" && typst.origin === "content" && !typst.detail.includes("until"),
    "detection that agrees with the editor says nothing about switching",
    typst.detail,
  );
  const agree = Object.values(TYPE_SAMPLES).every((buffer) => {
    const type = untitled(buffer);
    const offered = suggestSave({ ...base, path: null, language: "markdown", buffer });
    return type.origin !== "content" || type.label === LANGUAGE_LABEL[offered.language];
  });
  check(agree, "the status bar names the language Save As offers");
}

console.log(`\n${passed}/${total} checks passed`);
process.exit(passed === total ? 0 : 1);
