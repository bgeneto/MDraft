//! Whole-document formatting for Markdown, HTML, Typst, LaTeX, JavaScript, CSS,
//! JSON and YAML.
//!
//! Every formatter is fetched on first use: Prettier's standalone build plus one
//! language plugin, or Typstyle's WebAssembly module. Nothing here is imported by
//! the entry chunk, so a reader who never formats pays nothing at launch.
//!
//! The module also owns the snapshot rule. A formatter runs asynchronously, and
//! the reader can keep typing — or switch tabs — while it does. The result is
//! applied only to the exact `Text` it was computed from, in one transaction, so
//! one undo restores the original bytes and a stale result can never overwrite a
//! newer edit.

import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Options, Plugin } from "prettier";
import type { TypstyleConfig } from "@typstyle/typstyle-wasm-bundler/typstyle_wasm_bg.js";
import { texFmtWasm, type DocumentLanguage } from "../api.ts";
import { analyzeMath } from "../math-delimiters.ts";

export type FormatOutcome = "changed" | "unchanged" | "stale";

/**
 * Prettier settings for this repository, not Prettier's defaults: width 100 and
 * LF come from `.prettierrc.json`, and `proseWrap: "preserve"` keeps the reader's
 * own line breaks instead of reflowing every paragraph.
 */
const PRETTIER_OPTIONS: Options = {
  printWidth: 100,
  endOfLine: "lf",
};

/** Typstyle: two-space indentation, width 100, no reflow of prose. */
const TYPSTYLE_OPTIONS: Partial<TypstyleConfig> = {
  tab_spaces: 2,
  max_width: 100,
  blank_lines_upper_bound: 2,
  collapse_markup_spaces: false,
  reorder_import_items: true,
  wrap_mode: "none",
};

let prettierModule: Promise<typeof import("prettier/standalone")> | null = null;
let markdownPlugin: Promise<typeof import("prettier/plugins/markdown")> | null = null;
let htmlPlugin: Promise<typeof import("prettier/plugins/html")> | null = null;
let babelPlugin: Promise<typeof import("prettier/plugins/babel")> | null = null;
let estreePlugin: Promise<typeof import("prettier/plugins/estree")> | null = null;
let postcssPlugin: Promise<typeof import("prettier/plugins/postcss")> | null = null;
let yamlPlugin: Promise<typeof import("prettier/plugins/yaml")> | null = null;

type TypstyleModule = typeof import("@typstyle/typstyle-wasm-bundler/typstyle_wasm_bg.js");
let typstyleModule: Promise<TypstyleModule> | null = null;

/**
 * tex-fmt, the LaTeX formatter.
 *
 * Its npm entry imports the 1.66 MiB `.wasm` module, so importing the package
 * would embed the formatter in every executable — including the sessions that
 * never format a `.tex` file. The wasm-bindgen glue is 8 KiB and exposes
 * `__wbg_set_wasm`, so the bytes are fetched from the backend on the first
 * Format Document and instantiated here: the same shape as Typstyle, with the
 * module arriving over IPC instead of from the bundle.
 *
 * The glue import is aliased in `vite.config.ts`; the package's exports map
 * hides that subpath and the entry point would pull the wasm back in.
 */
type TexFmtGlue = {
  main(text: string, config: string): { output?: string; logs?: string } | null;
  __wbg_set_wasm(exports: WebAssembly.Exports): void;
};

type TexFmtModule = {
  main(text: string, config: string): { output?: string; logs?: string } | null;
  version(): string;
};
let texFmtModule: Promise<TexFmtModule> | null = null;
let texFmtLoaderOverride: (() => Promise<TexFmtModule>) | null = null;

/**
 * Test seam for the app-free LaTeX formatting layer.
 *
 * `scripts/latex-format-unit.mjs` runs the formatter under Node, where there is
 * no Tauri IPC to fetch the module from; it supplies a loader that reads the
 * glue and the bytes from `node_modules` and instantiates them itself. The
 * shipped application never calls this.
 */
export function setTexFmtLoaderForTests(loader: (() => Promise<TexFmtModule>) | null): void {
  texFmtLoaderOverride = loader;
  texFmtModule = null;
}

function loadTexFmt(): Promise<TexFmtModule> {
  texFmtModule ??= (async () => {
    if (texFmtLoaderOverride) return texFmtLoaderOverride();
    // @ts-expect-error the subpath is not in the package's exports map; Vite aliases it.
    const glue = (await import("tex-fmt/tex_fmt_bg.js")) as unknown as TexFmtGlue;
    const bytes = await texFmtWasm();
    const { instance } = await WebAssembly.instantiate(bytes, {
      "./tex_fmt_bg.js": glue,
    } as unknown as WebAssembly.Imports);
    const exports = instance.exports as WebAssembly.Exports & { __wbindgen_start?: () => void };
    glue.__wbg_set_wasm(exports);
    exports.__wbindgen_start?.();
    return { main: glue.main, version: () => "v0.5.7" };
  })();
  return texFmtModule;
}

function loadPrettier(): Promise<typeof import("prettier/standalone")> {
  return (prettierModule ??= import("prettier/standalone"));
}

function loadMarkdownPlugin(): Promise<typeof import("prettier/plugins/markdown")> {
  return (markdownPlugin ??= import("prettier/plugins/markdown"));
}

function loadHtmlPlugin(): Promise<typeof import("prettier/plugins/html")> {
  return (htmlPlugin ??= import("prettier/plugins/html"));
}

/**
 * Instantiate Typstyle.
 *
 * The package entry point imports its `.wasm` file as an ES module, which Vite
 * treats as an asset URL, so the module would arrive as a string. Loading the
 * wasm-bindgen glue and the `?init` loader separately gives the bytes through
 * `WebAssembly.instantiate`, with Vite's array-buffer fallback for a webview that
 * will not stream a `.wasm` response. The import object's module name is what the
 * glue was compiled against, not the path it is loaded from.
 */
function loadTypstyle(): Promise<TypstyleModule> {
  typstyleModule ??= (async () => {
    const [glue, initWasm] = await Promise.all([
      import("@typstyle/typstyle-wasm-bundler/typstyle_wasm_bg.js"),
      import("@typstyle/typstyle-wasm-bundler/typstyle_wasm_bg.wasm?init"),
    ]);
    // TypeScript adds a synthetic `default` member to a dynamic import of a JS
    // module; it is not a WebAssembly import and the glue does not export one.
    const instance = await initWasm.default({
      "./typstyle_wasm_bg.js": glue,
    } as unknown as WebAssembly.Imports);
    const exports = instance.exports as WebAssembly.Exports & { __wbindgen_start?: () => void };
    glue.__wbg_set_wasm(exports);
    exports.__wbindgen_start?.();
    return glue;
  })();
  return typstyleModule;
}

/**
 * The Prettier plugins and parser for a source file. JavaScript and JSON share
 * one pair: Babel parses both, and the estree plugin holds both printers.
 */
function webSourcePlugins(language: WebSourceLanguage): {
  parser: string;
  plugins: Promise<unknown>[];
} {
  if (language === "yaml") {
    // Prettier's YAML printer keeps comments and does not reflow prose.
    return { parser: "yaml", plugins: [(yamlPlugin ??= import("prettier/plugins/yaml"))] };
  }
  if (language === "css") {
    return { parser: "css", plugins: [(postcssPlugin ??= import("prettier/plugins/postcss"))] };
  }
  return {
    // "babel" also parses JSX and Flow annotations, which `.js` files can hold.
    // "json" accepts comments, so a JSONC-style config keeps them.
    parser: language === "json" ? "json" : "babel",
    plugins: [
      (babelPlugin ??= import("prettier/plugins/babel")),
      (estreePlugin ??= import("prettier/plugins/estree")),
    ],
  };
}

type WebSourceLanguage = "javascript" | "css" | "json" | "yaml";

async function formatWebSource(text: string, language: WebSourceLanguage): Promise<string> {
  const { parser, plugins } = webSourcePlugins(language);
  const [prettier, ...loaded] = await Promise.all([loadPrettier(), ...plugins]);
  return prettier.format(text, { ...PRETTIER_OPTIONS, parser, plugins: loaded as Plugin[] });
}

async function formatWithPrettier(text: string, language: "markdown" | "html"): Promise<string> {
  const [prettier, plugin] = await Promise.all([
    loadPrettier(),
    language === "markdown" ? loadMarkdownPlugin() : loadHtmlPlugin(),
  ]);
  const options: Options = {
    ...PRETTIER_OPTIONS,
    parser: language,
    plugins: [plugin as Plugin],
  };
  if (language === "html") return prettier.format(text, options);

  options.proseWrap = "preserve";
  const analysis = analyzeMath(text);
  // Prettier can pair TeX's asterisks across separate $...$ expressions and
  // rewrite them as Markdown emphasis. Its opaque $$...$$ nodes avoid that
  // parsing, but only our shared scanner decides which source is mathematics.
  let prefix = "MDRAFTMATH";
  while (text.includes(prefix)) prefix += "X";
  const originals = new Map<string, string>();
  const ranges = [...analysis.math, ...analysis.unfinished].sort((a, b) => a.from - b.from);
  const parts: string[] = [];
  let from = 0;
  for (const range of ranges) {
    if (range.from < from) continue;
    // An unfinished display range reaches EOF, including its final newline.
    // Keep that newline outside the node so Prettier does not add another one
    // after the restored source on every Format Document invocation.
    let to = range.to;
    while (to > range.from && /[\r\n]/.test(text[to - 1])) to--;
    const token = `${prefix}${originals.size}END`;
    originals.set(token, text.slice(range.from, to));
    parts.push(text.slice(from, range.from), `$$${token}$$`);
    from = to;
  }
  parts.push(text.slice(from));

  const markdown = plugin as typeof import("prettier/plugins/markdown");
  const printer = markdown.printers.mdast;
  options.plugins = [
    {
      ...markdown,
      printers: {
        ...markdown.printers,
        mdast: {
          ...printer,
          print(path, ...args) {
            const node = path.node as { type: string; value?: string };
            const raw = node.type === "inlineMath" ? originals.get(node.value ?? "") : undefined;
            // Print the real source while Prettier measures the document, so
            // table columns align to the equation, not the placeholder width.
            return raw ?? printer.print(path, ...args);
          },
        },
      },
    } satisfies Plugin,
  ];
  let formatted = await prettier.format(parts.join(""), options);
  // prettier-ignore bypasses the printer. Restore its opaque nodes as well;
  // a replacement callback keeps literal TeX dollars/backslashes untouched.
  formatted = formatted.replace(
    new RegExp(`\\$\\$(${prefix}\\d+END)\\$\\$`, "g"),
    (match, token) => originals.get(token) ?? match,
  );
  const after = analyzeMath(formatted).math;
  if (
    formatted.includes(prefix) ||
    after.length !== analysis.math.length ||
    after.some(
      (range, index) =>
        range.display !== analysis.math[index].display ||
        formatted.slice(range.from, range.to) !==
          text.slice(analysis.math[index].from, analysis.math[index].to),
    )
  ) {
    // Fail before the editor transaction: a changed delimiter/context is as
    // unsafe as changed TeX, even when the resulting equation happens to parse.
    throw new Error("Formatting would change mathematical notation; document left unchanged");
  }
  return formatted;
}

/**
 * Whether `language` has a formatter. AsciiDoc is deliberately excluded, and
 * plain text has no structure to format.
 */
export function hasFormatter(language: DocumentLanguage): boolean {
  return language !== "asciidoc" && language !== "plaintext";
}

/**
 * Format `text` as `language`. `null` means the language has no formatter, which
 * is how AsciiDoc is deliberately excluded.
 */
export async function formatDocument(
  text: string,
  language: DocumentLanguage,
): Promise<string | null> {
  // A blank buffer has nothing to format, and returning it untouched keeps an
  // empty document from being rewritten into a single newline.
  if (text.trim().length === 0) return text;
  if (language === "markdown" || language === "html") {
    return formatWithPrettier(text, language);
  }
  if (language === "typst") {
    const typstyle = await loadTypstyle();
    return typstyle.format(text, TYPSTYLE_OPTIONS);
  }
  if (language === "latex") {
    const texfmt = await loadTexFmt();
    // `wrap = false` is deliberate: tex-fmt's default reflows paragraphs, and
    // reformatting a reader's prose is not what "Format Document" should do to a
    // `.tex` file. Indentation and alignment are the whole job here.
    //
    // The literal regions are swapped out first. tex-fmt 0.5.7 rewrites tabs to
    // spaces and collapses runs of blank lines **inside `verbatim`**, which
    // changes what the document prints — measured, not assumed. Restoring them
    // afterwards is the only way to keep "Format Document" safe on a document
    // that contains code listings.
    const { masked, restore } = maskLatexLiterals(text);
    const result = texfmt.main(masked, "wrap = false\n");
    const output = typeof result?.output === "string" ? result.output : null;
    if (output === null) return null;
    return restore(output);
  }
  if (
    language === "javascript" ||
    language === "css" ||
    language === "json" ||
    language === "yaml"
  ) {
    return formatWebSource(text, language);
  }
  return null;
}

/**
 * Replace the literal regions of a LaTeX document with placeholders.
 *
 * The placeholders are single tokens on their own lines, so tex-fmt indents them
 * like any other line and the restore puts the original bytes back. A `verbatim`
 * body, a `\verb` argument and a `lstlisting` body are all literal by definition:
 * reindenting them changes the output of the document, not just its layout.
 *
 * This is the same masking idea `latex-references.ts` uses for the reference
 * validator, for the same reason — a scanner that decides what a document *means*
 * has to know which regions are text.
 */
function maskLatexLiterals(text: string): { masked: string; restore: (output: string) => string } {
  const saved: string[] = [];
  const token = (index: number) => `\\mdraftliteral{${index}}`;
  let masked = text;

  // The literal environments, bodies included. Longest name first so `verbatim*`
  // is not matched as `verbatim`.
  for (const name of ["verbatim*", "verbatim", "lstlisting", "minted", "alltt"]) {
    const pattern = new RegExp(
      `\\\\begin\\{${name.replace("*", "\\*")}\\}[\\s\\S]*?\\\\end\\{${name.replace("*", "\\*")}\\}`,
      "g",
    );
    masked = masked.replace(pattern, (block) => {
      saved.push(block);
      return token(saved.length - 1);
    });
  }

  // `\verb|…|` and `\verb*|…|`: the delimiter is the character after the name.
  masked = masked.replace(/\\verb\*?([^a-zA-Z\s*])[\s\S]*?\1/g, (block) => {
    saved.push(block);
    return token(saved.length - 1);
  });

  return {
    masked,
    restore: (output) =>
      output.replace(/\\mdraftliteral\{(\d+)\}/g, (_match, index) => saved[Number(index)] ?? ""),
  };
}

/**
 * The one transaction that replaces `state`'s document with `formatted`.
 *
 * The caret keeps its line and column, clamped to the formatted text. This is
 * deliberately not a position map: formatting moves text between lines, and a
 * map would land the caret somewhere plausible but arbitrary. The transaction is
 * shared by the live editor and a background tab's stored `EditorState`.
 */
export function formattedTransaction(state: EditorState, formatted: string): TransactionSpec {
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  const column = head - line.from;
  const lines = formatted.split("\n");
  const target = Math.min(line.number - 1, lines.length - 1);
  let anchor = Math.min(column, lines[target].length);
  for (let index = 0; index < target; index++) anchor += lines[index].length + 1;

  return {
    changes: { from: 0, to: state.doc.length, insert: formatted },
    selection: { anchor },
    scrollIntoView: false,
    userEvent: "format",
  };
}

/**
 * Format the document shown in `view` in one undoable transaction.
 *
 * `stale` means the buffer changed while the formatter ran; nothing was applied.
 */
export async function formatEditor(
  view: EditorView,
  language: DocumentLanguage,
): Promise<FormatOutcome> {
  const state = view.state;
  const before = state.doc;
  const source = before.toString();

  const formatted = await formatDocument(source, language);
  if (formatted === null) return "unchanged";

  // Every edit — a keystroke, a reload, another tab installed by `setDoc` —
  // produces a new `Text` object. Identity is therefore the snapshot check.
  if (view.state.doc !== before) return "stale";
  if (formatted === source) return "unchanged";

  view.dispatch(formattedTransaction(state, formatted));
  return "changed";
}

/** The one line of a formatter error a toast can show. */
export function formatErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const first = raw.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "unknown error";
  const trimmed = first.trim();
  return trimmed.length > 180 ? `${trimmed.slice(0, 177)}…` : trimmed;
}
