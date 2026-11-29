//! Intermediate representation → Typst markup.

import type { Align, Block, Inline, PasteList, PasteTable } from "./ir.ts";
import { listNumbers, prepareEmphasisInline, tableRows } from "./ir.ts";
import { translateTexToTypst } from "./math.ts";
import { typstString } from "../image-syntax.ts";

export interface RenderTypstOptions {
  /** Called when a formula cannot be proven equivalent and keeps its TeX source. */
  report?: (notice: string) => void;
}

function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/([#*_$@<>~`[\]])/g, "\\$1")
    .replace(/^(\s*)([-+/=])/gm, "$1\\$2")
    .replace(/^(\s*\d+)\./gm, "$1\\.");
}

function rawSpan(value: string): string {
  if (!value.includes("`")) return `\`${value}\``;
  return `#raw("${typstString(value)}")`;
}

function codeFence(value: string): string {
  let ticks = 3;
  for (const match of value.matchAll(/`+/g)) ticks = Math.max(ticks, match[0].length + 1);
  return "`".repeat(ticks);
}

function firstCodePoint(value: string): string {
  if (!value) return "";
  const cp = value.codePointAt(0);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function lastCodePoint(value: string): string {
  if (!value) return "";
  const chars = Array.from(value);
  return chars[chars.length - 1] ?? "";
}

function nodeVisibleText(node: Inline): string {
  switch (node.kind) {
    case "text":
    case "code":
      return node.value;
    case "math":
      return node.tex;
    case "break":
      return "\n";
    case "image":
      return node.alt || "image";
    default:
      return node.children.map(nodeVisibleText).join("");
  }
}

function canUseDelimiter(
  delimiter: "*" | "_",
  innerVisible: string,
  prevVisible: string,
  nextVisible: string,
  prevDelimiter: string | null,
  nextDelimiter: string | null,
): boolean {
  if (prevDelimiter === delimiter || nextDelimiter === delimiter) return false;
  const first = firstCodePoint(innerVisible);
  const last = lastCodePoint(innerVisible);
  if (!first || !last) return false;
  if (/^\p{White_Space}$/u.test(first) || /^\p{White_Space}$/u.test(last)) return false;
  if (first === delimiter || last === delimiter) return false;
  // Typst's `*...*` and `_..._` syntax fails intraword and next to many
  // punctuation neighbors. Fall back to `#strong[...]` / `#emph[...]` unless
  // both sides are clean boundaries.
  const leftOk = !prevVisible || /^[\p{White_Space}([{<"']$/u.test(lastCodePoint(prevVisible));
  const rightOk =
    !nextVisible || /^[\p{White_Space})\]}.,;:!?"']$/u.test(firstCodePoint(nextVisible));
  return leftOk && rightOk;
}

function renderInline(
  rawNodes: readonly Inline[],
  inTable = false,
  options: RenderTypstOptions = {},
): string {
  const nodes = prepareEmphasisInline(rawNodes);
  let out = "";
  let prevDelimiter: string | null = null;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const prevVisible = index > 0 ? nodeVisibleText(nodes[index - 1]) : "";
    const nextNode = index + 1 < nodes.length ? nodes[index + 1] : null;
    const nextVisible = nextNode ? nodeVisibleText(nextNode) : "";
    const nextDelimiter = nextNode?.kind === "strong" ? "*" : nextNode?.kind === "em" ? "_" : null;
    let endedDelimiter: string | null = null;

    switch (node.kind) {
      case "text":
        out += escapeText(node.value);
        break;
      case "strong": {
        const innerVisible = node.children.map(nodeVisibleText).join("");
        const body = renderInline(node.children, inTable, options);
        if (!body) break;
        if (
          canUseDelimiter("*", innerVisible, prevVisible, nextVisible, prevDelimiter, nextDelimiter)
        ) {
          out += `*${body}*`;
          endedDelimiter = "*";
        } else {
          out += `#strong[${body}]`;
        }
        break;
      }
      case "em": {
        const innerVisible = node.children.map(nodeVisibleText).join("");
        const body = renderInline(node.children, inTable, options);
        if (!body) break;
        if (
          canUseDelimiter("_", innerVisible, prevVisible, nextVisible, prevDelimiter, nextDelimiter)
        ) {
          out += `_${body}_`;
          endedDelimiter = "_";
        } else {
          out += `#emph[${body}]`;
        }
        break;
      }
      case "strike": {
        const body = renderInline(node.children, inTable, options);
        out += body ? `#strike[${body}]` : "";
        break;
      }
      case "mark": {
        const body = renderInline(node.children, inTable, options);
        out += body ? `#highlight[${body}]` : "";
        break;
      }
      case "code":
        out += rawSpan(node.value);
        break;
      case "link": {
        const body = renderInline(node.children, inTable, options) || escapeText(node.href);
        out += `#link("${typstString(node.href)}")[${body}]`;
        break;
      }
      case "image": {
        const remote = /^(?:https?:|data:)/i.test(node.src);
        if (remote) {
          const label = escapeText(node.alt || node.src);
          out += `#link("${typstString(node.src)}")[${label}]`;
        } else {
          const alt = node.alt.trim() ? `, alt: "${typstString(node.alt)}"` : "";
          out += `#image("${typstString(node.src)}"${alt})`;
        }
        break;
      }
      case "math": {
        if (node.syntax === "typst") {
          out += `$${node.raw ?? node.tex}$`;
          break;
        }
        const translated = translateTexToTypst(node.tex);
        if (translated.exact) {
          out += `$${translated.text}$`;
        } else {
          options.report?.(
            "A formula could not be translated cleanly to Typst; kept its original TeX source.",
          );
          out += `#raw("${typstString(node.tex)}")`;
        }
        break;
      }
      case "break":
        out += " \\\n";
        break;
      case "sup": {
        const body = renderInline(node.children, inTable, options);
        out += body ? `#super[${body}]` : "";
        break;
      }
      case "sub": {
        const body = renderInline(node.children, inTable, options);
        out += body ? `#sub[${body}]` : "";
        break;
      }
    }
    prevDelimiter = endedDelimiter;
  }
  return out;
}

function renderListItemBlocks(blocks: readonly Block[], options: RenderTypstOptions): string {
  const pieces: { kind: Block["kind"]; text: string }[] = [];
  for (const block of blocks) {
    const text = renderBlocks([block], options).trim();
    if (text) pieces.push({ kind: block.kind, text });
  }
  let out = "";
  for (let index = 0; index < pieces.length; index += 1) {
    if (index > 0) {
      const prev = pieces[index - 1].kind;
      const curr = pieces[index].kind;
      out += curr === "list" && (prev === "paragraph" || prev === "list") ? "\n" : "\n\n";
    }
    out += pieces[index].text;
  }
  return out;
}

function renderList(block: PasteList, options: RenderTypstOptions): string {
  const numbers = block.ordered ? listNumbers(block) : [];
  const explicit =
    block.ordered &&
    (block.reversed ||
      (block.start ?? 1) !== 1 ||
      block.items.some((item) => item.value !== undefined));
  const bodies = block.items.map((item) => {
    const task = item.task === "done" ? "☑ " : item.task === "todo" ? "☐ " : "";
    return task + renderListItemBlocks(item.blocks, options);
  });
  if (numbers.some((number) => number < 0)) {
    // Typst rejects negative enum counters. Keep the labels visible in both
    // the paged and HTML renderers.
    return bodies.map((body, index) => `#block[#text("${numbers[index]}.") ${body}]`).join("\n");
  }
  if (
    block.ordered &&
    !block.reversed &&
    (block.start ?? 1) > 1 &&
    !block.items.some((item) => item.value !== undefined) &&
    bodies.every((body) => body !== "")
  ) {
    // Typst's `#enum(start: n, ...)` sets the HTML `<ol start="n">` attribute
    // as well as the paged start counter, whereas `9. Nine` drops `start` in HTML.
    return `#enum(start: ${block.start}, ${bodies.map((body) => `[${body}]`).join(", ")})`;
  }
  if (bodies.some((body) => !body)) {
    const items = bodies.map((body, index) =>
      block.ordered ? `enum.item(${numbers[index]}, [${body}])` : `[${body}]`,
    );
    return `#${block.ordered ? "enum" : "list"}(${items.join(", ")})`;
  }
  const lines: string[] = [];
  for (const [index, body] of bodies.entries()) {
    const marker = explicit ? `${numbers[index]}. ` : block.ordered ? "+ " : "- ";
    const bodyLines = body.split("\n");
    lines.push(marker + bodyLines[0]);
    const indent = " ".repeat(marker.length);
    for (const line of bodyLines.slice(1)) lines.push(line ? `${indent}${line}` : "");
  }
  return lines.join("\n");
}

function alignment(align: Align): string {
  return align ?? "left";
}

function renderTable(block: PasteTable, options: RenderTypstOptions): string {
  const columns = Math.max(block.header?.length ?? 0, ...block.rows.map((row) => row.length), 1);
  const parts: string[] = [`columns: ${columns}`];
  if (block.align.some((value) => value !== null)) {
    parts.push(
      `align: (${Array.from({ length: columns }, (_unused, index) => alignment(block.align[index] ?? null)).join(", ")})`,
    );
  }
  const cell = (nodes: readonly Inline[]) => `[${renderInline(nodes, true, options)}]`;
  if (block.layout) {
    const rows = tableRows(block);
    const header: string[] = [];
    const body: string[] = [];
    const footer: string[] = [];
    for (const [y, row] of block.layout.entries()) {
      const group =
        row.section === "thead" || (y === 0 && block.header)
          ? header
          : row.section === "tfoot"
            ? footer
            : body;
      for (const placement of row.cells) {
        const { column: x, colspan, rowspan, align } = placement;
        const position = [`x: ${x}`, `y: ${y}`];
        if (colspan > 1) position.push(`colspan: ${colspan}`);
        if (rowspan > 1) position.push(`rowspan: ${rowspan}`);
        if (align) position.push(`align: ${align}`);
        const contents = cell(rows[y][x]);
        // Typst has column headers. Emphasize a row header within the body.
        const body = placement.header && group !== header ? `[#strong${contents}]` : contents;
        group.push(`table.cell(${position.join(", ")})${body}`);
      }
    }
    if (header.length) parts.push(`table.header(${header.join(", ")})`);
    if (footer.length) parts.push(`table.footer(${footer.join(", ")})`);
    parts.push(...body);
  } else {
    if (block.header) parts.push(`table.header(${block.header.map(cell).join(", ")})`);
    for (const row of block.rows) {
      const cells = Array.from({ length: columns }, (_unused, index) => cell(row[index] ?? []));
      parts.push(cells.join(", "));
    }
  }
  const table = `table(${parts.join(", ")})`;
  return block.caption ? `#figure(${table}, caption: ${cell(block.caption)})` : `#${table}`;
}

function renderBlocks(blocks: readonly Block[], options: RenderTypstOptions): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "paragraph":
          return renderInline(block.children, false, options);
        case "heading":
          return `${"=".repeat(Math.min(6, Math.max(1, block.level)))} ${renderInline(block.children, false, options)}`;
        case "list":
          return renderList(block, options);
        case "quote":
          return `#quote(block: true)[\n${renderBlocks(block.blocks, options)}\n]`;
        case "code": {
          const fence = codeFence(block.text);
          const language = (block.language ?? "").replace(/[^\w+-]/g, "");
          return `${fence}${language}\n${block.text}\n${fence}`;
        }
        case "table":
          return renderTable(block, options);
        case "rule":
          return "#line(length: 100%)";
        case "math": {
          if (block.syntax === "typst") {
            return `$ ${block.raw ?? block.tex} $`;
          }
          const translated = translateTexToTypst(block.tex);
          if (translated.exact) return `$ ${translated.text} $`;
          options.report?.(
            "A formula could not be translated cleanly to Typst; kept its original TeX source.",
          );
          const fence = codeFence(block.tex);
          return `${fence}tex\n${block.tex}\n${fence}`;
        }
      }
    })
    .filter((value) => value.trim() !== "")
    .join("\n\n");
}

export function renderTypst(blocks: readonly Block[], options: RenderTypstOptions = {}): string {
  return renderBlocks(blocks, options).trim();
}
