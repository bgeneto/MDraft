//! Render the paste IR as AsciiDoc.
//!
//! No Asciidoctor and no Tauri import: the Node conversion suite loads this
//! directly. A block image uses `image::`; an image inside a sentence uses
//! `image:`. Attribute values escape the two characters that would end or split
//! the attribute list.

import type { Block, Inline, PasteList, PasteTable } from "./ir.ts";
import { tableRows } from "./ir.ts";
import { imageSyntaxFor } from "../image-syntax.ts";
import { renderHtmlFragment } from "./render-html.ts";

function escapeText(value: string): string {
  return value.replace(/([\\*_`[\]])/g, "\\$1");
}

function escapeAttribute(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\]/g, "\\]").replace(/,/g, "\\,");
}

function inlineImage(src: string, alt: string): string {
  return `image:${src}[${escapeAttribute(alt)}]`;
}

function inline(nodes: readonly Inline[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        out += escapeText(node.value);
        break;
      case "strong":
        out += `*${inline(node.children)}*`;
        break;
      case "em":
        out += `_${inline(node.children)}_`;
        break;
      case "strike":
        out += `[.line-through]#${inline(node.children)}#`;
        break;
      case "code":
        out += `\`${node.value.replace(/`/g, "\\`")}\``;
        break;
      case "link": {
        const text = inline(node.children);
        if (node.href.startsWith("#")) out += `<<${node.href.slice(1)},${text}>>`;
        else if (/^(?:https?:\/\/|mailto:)/i.test(node.href)) out += `${node.href}[${text}]`;
        else out += `link:${node.href}[${text}]`;
        break;
      }
      case "image":
        out += inlineImage(node.src, node.alt);
        break;
      case "math":
        out += `latexmath:[${node.tex}]`;
        break;
      case "break":
        out += " +\n";
        break;
      case "sup":
        out += `^${inline(node.children)}^`;
        break;
      case "sub":
        out += `~${inline(node.children)}~`;
        break;
      default:
        break;
    }
  }
  return out;
}

function needsHtmlList(list: PasteList, nested = false): boolean {
  return (
    (list.ordered && (nested || (list.start ?? 1) < 1)) ||
    list.items.some(
      (item) =>
        item.value !== undefined ||
        (list.ordered && item.task) ||
        item.blocks[0]?.kind !== "paragraph" ||
        item.blocks.some((child, index) =>
          child.kind === "list"
            ? needsHtmlList(child, true)
            : child.kind !== "paragraph" || index !== 0,
        ),
    )
  );
}

function renderList(list: PasteList, bullets = 0): string {
  const marker = list.ordered ? "." : "*".repeat(bullets + 1);
  const attributes: string[] = [];
  if (list.ordered && (list.start ?? 1) !== 1) attributes.push(`start=${list.start}`);
  if (list.reversed) attributes.push("options=reversed");
  const lines = attributes.length ? [`[${attributes.join(",")}]`] : [];
  for (const item of list.items) {
    const task = item.task === "done" ? "[x] " : item.task === "todo" ? "[ ] " : "";
    const first = item.blocks[0];
    const lead = first?.kind === "paragraph" ? inline(first.children) : "";
    lines.push(`${marker} ${task}${lead}`);
    for (const child of item.blocks) {
      if (child.kind === "list") {
        lines.push(renderList(child, bullets + Number(!list.ordered)));
      }
    }
  }
  return lines.join("\n");
}

function renderTable(table: PasteTable): string {
  if (
    table.layout?.some(
      (row, index) =>
        row.section === "tfoot" ||
        (row.section === "thead" && index > 0) ||
        row.cells.some((cell) => cell.scope),
    )
  )
    return `++++\n${renderHtmlFragment([table])}\n++++`;

  const rows = tableRows(table);
  const columns = Math.max(1, ...rows.map((row) => row.length));
  const title = table.caption ? `.${inline(table.caption).replace(/ *\+\n/g, " ")}\n` : "";
  const cellText = (cell: readonly Inline[]) => inline(cell).replace(/\|/g, "\\|");
  const occupiedUntil: number[] = [];
  const renderedRows: string[] = [];
  let explicitColumns = rows[0]?.length !== columns;
  for (const [y, row] of rows.entries()) {
    const physical = table.layout?.[y]?.cells;
    const output: string[] = [];
    let next = 0;
    for (let x = 0; x < columns;) {
      if ((occupiedUntil[x] ?? 0) > y) {
        x += 1;
        continue;
      }
      const cell = physical?.[next]?.column === x ? physical[next++] : null;
      const colspan = cell?.colspan ?? 1;
      const rowspan = cell?.rowspan ?? 1;
      explicitColumns ||= colspan !== 1 || rowspan !== 1;
      const span =
        colspan > 1 || rowspan > 1
          ? `${colspan > 1 ? colspan : ""}${rowspan > 1 ? "." + rowspan : ""}+`
          : "";
      const heading = cell?.header && !(table.header && y === 0) ? "h" : "";
      output.push(`${span}${heading}| ${cellText(row[x] ?? [])}`);
      for (let slot = x; slot < x + colspan; slot += 1) occupiedUntil[slot] = y + rowspan;
      x += colspan;
    }
    // PSV has no cell delimiter that advances through a completely covered
    // row. Emitting the next cell at that point can drop or relabel it.
    if (!output.length) return `++++\n${renderHtmlFragment([table])}\n++++`;
    const multiline = output.some((cell) => cell.includes("\n"));
    explicitColumns ||= multiline;
    renderedRows.push(output.join(multiline ? "\n" : " "));
  }
  const attributes = [
    ...(explicitColumns ? [`cols="${columns}"`] : []),
    ...(table.header ? ['options="header"'] : []),
  ];
  const options = attributes.length ? `[${attributes.join(",")}]\n` : "";
  return `${title}${options}|===\n${renderedRows.join("\n")}\n|===`;
}

function block(node: Block): string {
  switch (node.kind) {
    case "paragraph": {
      if (node.children.length === 1 && node.children[0].kind === "image") {
        const image = node.children[0];
        return imageSyntaxFor("asciidoc", image.alt, image.src);
      }
      return inline(node.children);
    }
    case "heading":
      return `${"=".repeat(Math.min(6, Math.max(1, node.level + 1)))} ${inline(node.children)}`;
    case "list":
      // Keep explicit counters and compound items in semantic HTML when
      // AsciiDoc's list markers would change the hierarchy or numbering.
      return needsHtmlList(node) ? `++++\n${renderHtmlFragment([node])}\n++++` : renderList(node);
    case "quote":
      return `____\n${node.blocks.map(block).join("\n\n")}\n____`;
    case "code": {
      const fence = "----";
      const language = node.language ? `[source,${node.language}]\n` : "";
      return `${language}${fence}\n${node.text}\n${fence}`;
    }
    case "table":
      return renderTable(node);
    case "rule":
      return "'''";
    case "math":
      return `[latexmath]\n++++\n${node.tex}\n++++`;
    default:
      return "";
  }
}

/** Render an IR fragment as AsciiDoc source. */
export function renderAsciidoc(blocks: readonly Block[]): string {
  return blocks
    .map(block)
    .filter((part) => part.trim() !== "")
    .join("\n\n")
    .trim();
}
