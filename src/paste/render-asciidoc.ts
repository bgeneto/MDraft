//! Render the paste IR as AsciiDoc.
//!
//! No Asciidoctor and no Tauri import: the Node conversion suite loads this
//! directly. A block image uses `image::`; an image inside a sentence uses
//! `image:`. Attribute values escape the characters that would end or split
//! the attribute list.

import type { Block, Inline, PasteList, PasteTable } from "./ir.ts";
import { prepareEmphasisInline, tableRows } from "./ir.ts";
import { imageSyntaxFor } from "../image-syntax.ts";
import { renderHtmlFragment } from "./render-html.ts";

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

function escapePassthroughBody(value: string): string {
  return value.replace(/\]/g, "\\]");
}

function escapeText(value: string, inLinkLabel = false): string {
  // Attribute references (`{empty}`, `{name}`) expand in AsciiDoc prose unless
  // escaped with a leading backslash.
  let out = value.replace(/\{(?=[a-zA-Z0-9_][\w-]*\})/g, "\\{");
  // Protect inline formatting characters that would pair or collide with
  // adjacent markup without emitting literal backslashes Asciidoctor keeps.
  out = out.replace(/[*_`#^~+]+/g, (run) => `pass:[${run}]`);
  if (inLinkLabel) {
    out = out.replace(/\]/g, "\\]");
  }
  return out;
}

function escapeAttribute(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\]/g, "\\]").replace(/,/g, "\\,");
}

function inlineImage(src: string, alt: string): string {
  return `image:${src}[${escapeAttribute(alt)}]`;
}

function inlineCode(value: string, prevVisible: string, nextVisible: string): string {
  const needsPassthrough =
    /[`*_#^~+{}\\<>'"[\]&]/.test(value) ||
    /^\s|\s$/.test(value) ||
    /https?:\/\/|mailto:/i.test(value);
  const leftOk = !prevVisible || /[\s([{<"'.,;:!?]$/.test(lastCodePoint(prevVisible));
  const rightOk = !nextVisible || /^[\s)\]}>"'.,;:!?]/.test(firstCodePoint(nextVisible));
  if (!needsPassthrough && leftOk && rightOk) {
    return `\`${value}\``;
  }
  if (!value.includes("+") && !value.includes("`")) {
    return leftOk && rightOk ? `\`+${value}+\`` : `\`\`+${value}+\`\``;
  }
  return `\`\`pass:c[${escapePassthroughBody(value)}]\`\``;
}

function isConstrainedLeft(prevVisible: string): boolean {
  if (!prevVisible) return true;
  const ch = lastCodePoint(prevVisible);
  return /^[ \t\r\n\f([{<"']$/.test(ch);
}

function isConstrainedRight(nextVisible: string): boolean {
  if (!nextVisible) return true;
  const ch = firstCodePoint(nextVisible);
  return /^[ \t\r\n\f)\]}.,;:!?"']$/.test(ch);
}

function canUseConstrained(
  innerVisible: string,
  prevVisible: string,
  nextVisible: string,
  inParentEmphasis: boolean,
): boolean {
  if (inParentEmphasis) return false;
  if (!isConstrainedLeft(prevVisible) || !isConstrainedRight(nextVisible)) return false;
  const first = firstCodePoint(innerVisible);
  const last = lastCodePoint(innerVisible);
  if (!first || !last) return false;
  if (/^\p{White_Space}$/u.test(first) || /^\p{White_Space}$/u.test(last)) return false;
  // Constrained formatting in Asciidoctor requires ASCII-word or safe
  // punctuation edges; punctuation-only or non-ASCII edges use unconstrained.
  if (!/^[A-Za-z0-9]$/.test(first) && !/^[A-Za-z0-9.,;:!?()'"-]$/.test(first)) return false;
  if (!/^[A-Za-z0-9]$/.test(last) && !/^[A-Za-z0-9.,;:!?()'"-]$/.test(last)) return false;
  if (/^[.,;:!?()'"-]+$/.test(innerVisible)) return false;
  return true;
}

function renderInlineNodes(
  rawNodes: readonly Inline[],
  inLinkLabel = false,
  inParentEmphasis = false,
): string {
  const nodes = prepareEmphasisInline(rawNodes);
  let out = "";
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const prevVisible = index > 0 ? nodeVisibleText(nodes[index - 1]) : "";
    const nextVisible = index + 1 < nodes.length ? nodeVisibleText(nodes[index + 1]) : "";

    switch (node.kind) {
      case "text":
        out += escapeText(node.value, inLinkLabel);
        break;
      case "strong": {
        const innerVisible = node.children.map(nodeVisibleText).join("");
        const body = renderInlineNodes(node.children, inLinkLabel, true);
        if (!body) break;
        const constrained = canUseConstrained(
          innerVisible,
          prevVisible,
          nextVisible,
          inParentEmphasis,
        );
        out += constrained ? `*${body}*` : `**${body}**`;
        break;
      }
      case "em": {
        const innerVisible = node.children.map(nodeVisibleText).join("");
        const body = renderInlineNodes(node.children, inLinkLabel, true);
        if (!body) break;
        const constrained = canUseConstrained(
          innerVisible,
          prevVisible,
          nextVisible,
          inParentEmphasis,
        );
        out += constrained ? `_${body}_` : `__${body}__`;
        break;
      }
      case "strike": {
        const innerVisible = node.children.map(nodeVisibleText).join("");
        const body = renderInlineNodes(node.children, inLinkLabel, true);
        if (!body) break;
        const constrained = canUseConstrained(
          innerVisible,
          prevVisible,
          nextVisible,
          inParentEmphasis,
        );
        out += constrained ? `[.line-through]#${body}#` : `[.line-through]##${body}##`;
        break;
      }
      case "mark": {
        const innerVisible = node.children.map(nodeVisibleText).join("");
        const body = renderInlineNodes(node.children, inLinkLabel, true);
        if (!body) break;
        const constrained = canUseConstrained(
          innerVisible,
          prevVisible,
          nextVisible,
          inParentEmphasis,
        );
        out += constrained ? `#${body}#` : `##${body}##`;
        break;
      }
      case "code":
        out += inlineCode(node.value, prevVisible, nextVisible);
        break;
      case "link": {
        const text = renderInlineNodes(node.children, true, false);
        const safeLabel =
          text.includes(",") && (text.includes("=") || /\^$/.test(text))
            ? `"${text.replace(/"/g, '\\"')}"`
            : text;
        if (node.href.startsWith("#")) out += `<<${node.href.slice(1)},${safeLabel}>>`;
        else if (/^(?:https?:\/\/|mailto:)/i.test(node.href)) out += `${node.href}[${safeLabel}]`;
        else out += `link:${node.href}[${safeLabel}]`;
        break;
      }
      case "image":
        out += inlineImage(node.src, node.alt);
        break;
      case "math":
        out +=
          node.syntax === "typst"
            ? inlineCode(node.raw ?? node.tex, prevVisible, nextVisible)
            : `latexmath:[${node.tex.replace(/\]/g, "\\]")}]`;
        break;
      case "break":
        out += " +\n";
        break;
      case "sup":
        out += `^${renderInlineNodes(node.children, inLinkLabel, true)}^`;
        break;
      case "sub":
        out += `~${renderInlineNodes(node.children, inLinkLabel, true)}~`;
        break;
      default:
        break;
    }
  }
  return out;
}

function inline(nodes: readonly Inline[]): string {
  return renderInlineNodes(nodes, false, false);
}

function listingFence(text: string): string {
  let length = 4;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (/^-{4,}$/.test(trimmed)) length = Math.max(length, trimmed.length + 1);
  }
  return "-".repeat(length);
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
      const fence = listingFence(node.text);
      const language = node.language ? `[source,${node.language}]\n` : "";
      return `${language}${fence}\n${node.text}\n${fence}`;
    }
    case "table":
      return renderTable(node);
    case "rule":
      return "'''";
    case "math":
      if (node.syntax === "typst") {
        const raw = node.raw ?? node.tex;
        const fence = listingFence(raw);
        return `[source,typst]\n${fence}\n${raw}\n${fence}`;
      }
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
