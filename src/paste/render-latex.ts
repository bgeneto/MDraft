//! Intermediate representation → LaTeX.
//!
//! **Escaping is the whole game here.** LaTeX treats `# $ % & _ { } ~ ^ \` as
//! markup, so a pasted sentence containing `50%` or `a_b` is a compile error
//! rather than text. Every literal string goes through {@link escapeLatex}, and
//! the only characters that reach the output unescaped are the ones this module
//! writes itself.
//!
//! Commands that require optional packages (`\sout` from `ulem`, `\href` from
//! `hyperref`, `\checkmark`/`\square` from `amssymb`) are emitted only when
//! the destination document is known to load the package. Without that
//! evidence, the writer degrades to plain-LaTeX syntax that compiles in a bare
//! `article` preamble and reports the degradation.

import type { Block, Inline, PasteList, PasteTable } from "./ir.ts";
import { inlineText, listNumbers, normalizeInline, tableRows } from "./ir.ts";

export interface RenderLatexOptions {
  /** Packages known to be loaded by the destination document preamble. */
  packages?: ReadonlySet<string>;
  /** Called when a construct degrades to a package-free fallback. */
  report?: (notice: string) => void;
}

/**
 * Extract package names from `\usepackage` / `\RequirePackage` calls in a
 * LaTeX preamble (ignoring `%` comments and stopping at `\begin{document}`).
 */
export function detectLatexPackages(source: string): Set<string> {
  const packages = new Set<string>();
  const bodyIndex = source.indexOf("\\begin{document}");
  const preamble = bodyIndex >= 0 ? source.slice(0, bodyIndex) : source;
  const cleaned = preamble
    .split("\n")
    .map((line) => line.replace(/(?<!\\)%.*$/, ""))
    .join("\n");
  const pattern = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g;
  for (const match of cleaned.matchAll(pattern)) {
    for (const item of match[1].split(",")) {
      const name = item.trim();
      if (name) packages.add(name);
    }
  }
  return packages;
}

/**
 * Escape the ten characters LaTeX treats as markup.
 *
 * The backslash is handled first and its replacement is **protected**, because
 * every other replacement introduces a backslash and the brace-escaping pass
 * would otherwise turn `\textbackslash{}` into `\textbackslash\{\}`. A single
 * placeholder that cannot appear in input stands in for it during the passes.
 */
export function escapeLatex(value: string): string {
  // A NUL byte cannot survive a clipboard read into a JS string, so it is a safe
  // marker. It is restored to the real command at the end.
  const BACKSLASH = "\u0000";
  return value
    .replace(/\\/g, BACKSLASH)
    .replace(/([#$%&_{}])/g, "\\$1")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}")
    .split(BACKSLASH)
    .join("\\textbackslash{}");
}

/** Escape inline or literal code while preserving repeated and edge spaces. */
function escapeLatexCode(value: string): string {
  return escapeLatex(value).replace(/^ +| +$| {2,}/g, (run) => "~".repeat(run.length));
}

/** A URL for `\href` and `\includegraphics`: braces and backslashes break them. */
function escapeUrl(value: string): string {
  return value.replace(/\\/g, "/").replace(/([{}%#])/g, "\\$1");
}

/** The sectioning command for a heading level, matching `latexHeadingCommand`. */
function sectionCommand(level: number): string {
  // `\section` … `\subparagraph` is five levels; deeper headings use the last, so
  // a pasted `<h6>` still produces a compilable document rather than `\h6`.
  const commands = ["section", "subsection", "subsubsection", "paragraph", "subparagraph"];
  return commands[Math.min(commands.length - 1, Math.max(0, level - 1))];
}

function renderInline(rawNodes: readonly Inline[], options: RenderLatexOptions): string {
  const nodes = normalizeInline(rawNodes);
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        out += escapeLatex(node.value);
        break;
      case "strong": {
        const body = renderInline(node.children, options);
        out += body ? `\\textbf{${body}}` : "";
        break;
      }
      case "em": {
        const body = renderInline(node.children, options);
        out += body ? `\\emph{${body}}` : "";
        break;
      }
      case "strike": {
        const body = renderInline(node.children, options);
        if (!body) break;
        if (options.packages?.has("ulem")) {
          out += `\\sout{${body}}`;
        } else if (options.packages?.has("soul")) {
          out += `\\st{${body}}`;
        } else {
          options.report?.("LaTeX strikethrough requires the ulem package; pasted as plain text.");
          out += body;
        }
        break;
      }
      case "mark": {
        const body = renderInline(node.children, options);
        if (!body) break;
        if (options.packages?.has("soul")) {
          out += `\\hl{${body}}`;
        } else {
          out += body;
        }
        break;
      }
      case "code":
        out += `\\texttt{${escapeLatexCode(node.value)}}`;
        break;
      case "link": {
        const body = renderInline(node.children, options) || escapeLatex(node.href);
        if (options.packages?.has("hyperref")) {
          out += `\\href{${escapeUrl(node.href)}}{${body}}`;
        } else {
          options.report?.(
            "LaTeX links require the hyperref package; pasted with the URL in text.",
          );
          const escapedHref = escapeLatexCode(node.href);
          out +=
            body === escapeLatex(node.href)
              ? `\\texttt{${escapedHref}}`
              : `${body} (\\texttt{${escapedHref}})`;
        }
        break;
      }
      case "image": {
        // A width hint becomes a fraction of the line, which is what a pasted
        // image almost always wants; without one the image keeps its own size.
        const optionsText = node.width
          ? `[width=${Math.min(1, node.width / 800).toFixed(2)}\\linewidth]`
          : "";
        out += `\\includegraphics${optionsText}{${escapeUrl(node.src)}}`;
        break;
      }
      case "math":
        if (node.syntax === "typst") {
          options.report?.(
            "A Typst formula could not be translated cleanly to LaTeX; kept its original Typst source.",
          );
          out += `\\texttt{${escapeLatexCode(node.raw ?? node.tex)}}`;
          break;
        }
        // Math is LaTeX already: passing it through unchanged is the only correct
        // answer, and escaping it would turn `\alpha` into `\textbackslash{}alpha`.
        out += node.display ? `\\[\n${node.tex}\n\\]` : `$${node.tex}$`;
        break;
      case "break":
        out += "\\\\\n";
        break;
      case "sup":
        out += `\\textsuperscript{${renderInline(node.children, options)}}`;
        break;
      case "sub":
        out += `\\textsubscript{${renderInline(node.children, options)}}`;
        break;
    }
  }
  return out;
}

function renderList(block: PasteList, options: RenderLatexOptions): string {
  const environment = block.ordered ? "enumerate" : "itemize";
  const numbers = block.ordered ? listNumbers(block) : [];
  const hasAmsSymb = options.packages?.has("amssymb") ?? false;
  const explicit =
    block.ordered &&
    (block.reversed ||
      (block.start ?? 1) !== 1 ||
      block.items.some((item) => item.value !== undefined || item.task));
  const items = block.items
    .map((item, index) => {
      const doneSymbol = hasAmsSymb ? "$\\checkmark$" : "\\texttt{[x]}";
      const todoSymbol = hasAmsSymb ? "$\\square$" : "\\texttt{[ ]}";
      const body = renderBlocks(item.blocks, options).trim();
      if (explicit) {
        const task =
          item.task === "done" ? `${doneSymbol} ` : item.task === "todo" ? `${todoSymbol} ` : "";
        return `  \\item[${numbers[index]}.] ${task}${body}`;
      }
      if (item.task === "done") return `  \\item[${doneSymbol}] ${body}`;
      if (item.task === "todo") return `  \\item[${todoSymbol}] ${body}`;
      return `  \\item ${body}`;
    })
    .join("\n");
  return `\\begin{${environment}}\n${items}\n\\end{${environment}}`;
}

function tableCellLines(nodes: readonly Inline[]): Inline[][] {
  const lines: Inline[][] = [[]];
  for (const node of nodes) {
    if (node.kind === "break") {
      lines.push([]);
    } else if ("children" in node) {
      const inner = tableCellLines(node.children);
      for (const [index, children] of inner.entries()) {
        if (index > 0) lines.push([]);
        lines[lines.length - 1].push({ ...node, children });
      }
    } else {
      lines[lines.length - 1].push(node);
    }
  }
  return lines;
}

function renderTableCell(nodes: readonly Inline[], options: RenderLatexOptions): string {
  const lines = tableCellLines(nodes).map((line) => renderInline(line, options));
  return lines.length > 1 ? `\\shortstack[l]{${lines.join(" \\\\ ")}}` : lines[0];
}

function renderTable(block: PasteTable, options: RenderLatexOptions): string {
  const columns = Math.max(block.header?.length ?? 0, ...block.rows.map((row) => row.length), 1);
  const alignment = (value: string | null | undefined) =>
    value === "right" ? "r" : value === "center" ? "c" : "l";
  const spec = Array.from({ length: columns }, (_, index) => alignment(block.align[index])).join(
    "",
  );
  const lines: string[] = [
    "\\begin{table}[htbp]",
    "  \\centering",
    ...(block.caption ? [`  \\caption{${renderInline(block.caption, options)}}`] : []),
    `  \\begin{tabular}{${spec}}`,
    "    \\hline",
  ];
  for (const [index, row] of tableRows(block).entries()) {
    const placements = new Map(block.layout?.[index]?.cells.map((cell) => [cell.column, cell]));
    const cells: string[] = [];
    for (let column = 0; column < columns;) {
      const placement = placements.get(column);
      const span = placement?.colspan ?? 1;
      const value = renderTableCell(row[column] ?? [], options);
      cells.push(
        span > 1 ? `\\multicolumn{${span}}{${alignment(placement?.align)}}{${value}}` : value,
      );
      column += span;
    }
    lines.push(`    ${cells.join(" & ")} \\\\`);
    if (index === 0 && block.header) lines.push("    \\hline");
  }
  lines.push("    \\hline", "  \\end{tabular}", "\\end{table}");
  return lines.join("\n");
}

function renderCodeBlock(text: string): string {
  if (!text.includes("\\end{verbatim}")) {
    return `\\begin{verbatim}\n${text}\n\\end{verbatim}`;
  }
  // A literal `\end{verbatim}` closes the verbatim environment prematurely.
  // Fall back to a package-free monospace block with escaped lines.
  const lines = text.split("\n").map((line) => (line ? escapeLatexCode(line) : "\\mbox{}"));
  return `\\begin{quote}\\ttfamily\n${lines.join("\\\\\n")}\n\\end{quote}`;
}

function renderBlocks(blocks: readonly Block[], options: RenderLatexOptions): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "paragraph":
          return renderInline(block.children, options);
        case "heading":
          return `\\${sectionCommand(block.level)}{${renderInline(block.children, options)}}`;
        case "list":
          return renderList(block, options);
        case "quote":
          return `\\begin{quote}\n${renderBlocks(block.blocks, options)}\n\\end{quote}`;
        case "code":
          return renderCodeBlock(block.text);
        case "table":
          return renderTable(block, options);
        case "rule":
          return "\\noindent\\rule{\\linewidth}{0.4pt}";
        case "math":
          if (block.syntax === "typst") {
            options.report?.(
              "A Typst formula could not be translated cleanly to LaTeX; kept its original Typst source.",
            );
            return renderCodeBlock(block.raw ?? block.tex);
          }
          return `\\[\n${block.tex}\n\\]`;
      }
    })
    .filter((value) => value.trim() !== "")
    .join("\n\n");
}

/**
 * Render a clipboard fragment as LaTeX.
 *
 * The result is a fragment, not a document: it has no preamble and no
 * `\begin{document}`, because it is pasted into one that already exists.
 */
export function renderLatex(blocks: readonly Block[], options: RenderLatexOptions = {}): string {
  return renderBlocks(blocks, options).trim();
}

/** Exposed for the Node matrix, which folds rendered text back to compare it. */
export { inlineText };
