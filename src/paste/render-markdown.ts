//! Intermediate representation → GitHub-flavoured Markdown.

import type { Align, Block, Inline, PasteList, PasteTable } from "./ir.ts";
import {
  inlineText,
  isBlockFragment,
  listNumbers,
  prepareEmphasisInline,
  tableRows,
} from "./ir.ts";
import { renderHtmlFragment } from "./render-html.ts";
import { escapeMarkdownImagePath } from "../image-syntax.ts";

export interface RenderMarkdownOptions {
  /** Characters immediately surrounding an inline paste in the editor. */
  context?: { before?: string; after?: string };
}

function escapeEntities(value: string): string {
  return value.replace(/&(?=(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);)/gi, "\\&");
}

function escapeImageAlt(value: string, inTableCell = false): string {
  let out = value
    .replace(/\\/g, "\\\\")
    .replace(/([`*_~[\]<>$])/g, "\\$1")
    .replace(/&(?=(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);)/gi, "&amp;");
  if (inTableCell) out = out.replace(/\|/g, "\\|");
  return out;
}

function escapeText(value: string, inTableCell = false): string {
  let out = value.replace(/\\/g, "\\\\").replace(/([`*_~[\]<>$])/g, "\\$1");
  out = escapeEntities(out);
  if (inTableCell) out = out.replace(/\|/g, "\\|");
  return out;
}

function escapeLineStarts(value: string): string {
  return value
    .split("\n")
    .map((line) => {
      if (/^\s{0,3}(?:(?:-\s*){3,}|(?:_\s*){3,}|(?:\*\s*){3,}|-+|=+)\s*$/.test(line)) {
        return line.replace(/^(\s{0,3})([-_*=])/, "$1\\$2");
      }
      if (/^\s{0,3}\d{1,9}[.)](?:\s|$)/.test(line)) {
        return line.replace(/^(\s{0,3}\d{1,9})([.)])/, "$1\\$2");
      }
      if (/^\s{0,3}(?:#{1,6}(?:\s|$)|[-+*](?:\s|$)|>)/.test(line)) {
        return line.replace(/^(\s{0,3})([#\-+*>])/, "$1\\$2");
      }
      return line;
    })
    .join("\n");
}

function codeFence(value: string): string {
  let ticks = 3;
  for (const match of value.matchAll(/`+/g)) ticks = Math.max(ticks, match[0].length + 1);
  return "`".repeat(ticks);
}

function codeSpan(value: string): string {
  let ticks = 1;
  for (const match of value.matchAll(/`+/g)) ticks = Math.max(ticks, match[0].length + 1);
  const fence = "`".repeat(ticks);
  const pad = value.startsWith("`") || value.endsWith("`") || /^\s|\s$/.test(value) ? " " : "";
  return `${fence}${pad}${value}${pad}${fence}`;
}

function linkDestination(href: string): string {
  if (/[\s()]/.test(href)) return `<${href.replace(/[<>]/g, encodeURIComponent)}>`;
  return href;
}

type EmphasisKind = "strong" | "em" | "strike";
const emphasisMarkers: Record<EmphasisKind, string> = { strong: "**", em: "*", strike: "~~" };
const emphasisTags: Record<EmphasisKind, string> = { strong: "strong", em: "em", strike: "del" };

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

type CharKind = "empty" | "space" | "ascii-punct" | "punct" | "word";

function classifyChar(ch: string): CharKind {
  if (!ch) return "empty";
  if (/^\p{White_Space}$/u.test(ch)) return "space";
  if (/^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/.test(ch)) return "ascii-punct";
  if (/^[\p{P}\p{S}]$/u.test(ch)) return "punct";
  return "word";
}

function nodeVisibleText(node: Inline): string {
  switch (node.kind) {
    case "text":
      return node.value;
    case "code":
      // Code spans are delimited by backticks in Markdown, so internal edge
      // spaces never touch surrounding emphasis delimiters.
      return `\`${node.value}\``;
    case "math":
      return `$${node.tex}$`;
    case "break":
      return "\n";
    case "image":
      return node.alt || "!";
    default:
      return node.children.map(nodeVisibleText).join("");
  }
}

interface InlineContext {
  inTableCell: boolean;
  leftBoundary: string | null;
  rightBoundary: string | null;
  outerDelimiterChar: string | null;
}

function canUseEmphasisDelimiter(
  kind: EmphasisKind,
  innerVisible: string,
  prevVisible: string,
  nextVisible: string,
  prevEndedWithDelimiter: string | null,
  nextStartsWithDelimiter: string | null,
  exposedLeft: boolean,
  exposedRight: boolean,
  ctx: InlineContext,
): boolean {
  const delimiterChar = emphasisMarkers[kind][0];
  if (prevEndedWithDelimiter === delimiterChar || nextStartsWithDelimiter === delimiterChar) {
    return false;
  }
  const firstInner = classifyChar(firstCodePoint(innerVisible));
  const lastInner = classifyChar(lastCodePoint(innerVisible));
  if (firstInner === "empty" || firstInner === "space" || lastInner === "space") return false;

  const leftKind: CharKind = prevVisible
    ? classifyChar(lastCodePoint(prevVisible))
    : exposedLeft
      ? ctx.leftBoundary !== null
        ? classifyChar(lastCodePoint(ctx.leftBoundary))
        : "word"
      : "empty";
  const rightKind: CharKind = nextVisible
    ? classifyChar(firstCodePoint(nextVisible))
    : exposedRight
      ? ctx.rightBoundary !== null
        ? classifyChar(firstCodePoint(ctx.rightBoundary))
        : "word"
      : "empty";

  const openOk =
    firstInner === "word" ||
    leftKind === "empty" ||
    leftKind === "space" ||
    leftKind === "ascii-punct";
  const closeOk =
    lastInner === "word" ||
    rightKind === "empty" ||
    rightKind === "space" ||
    rightKind === "ascii-punct";
  return openOk && closeOk;
}

function renderInlineNodes(
  rawNodes: readonly Inline[],
  ctx: InlineContext,
  allowExposedBoundary: boolean,
): { text: string; startedWithDelimiter: string | null; endedWithDelimiter: string | null } {
  const nodes = prepareEmphasisInline(rawNodes);
  let out = "";
  let firstDelimiter: string | null = null;
  let prevDelimiter: string | null = null;

  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const prevNode = index > 0 ? nodes[index - 1] : null;
    const nextNode = index + 1 < nodes.length ? nodes[index + 1] : null;
    const prevVisible = prevNode ? nodeVisibleText(prevNode) : "";
    const nextVisible = nextNode ? nodeVisibleText(nextNode) : "";
    const nextDelimiterHint =
      nextNode &&
      (nextNode.kind === "strong" || nextNode.kind === "em" || nextNode.kind === "strike")
        ? emphasisMarkers[nextNode.kind][0]
        : null;

    let piece = "";
    let startedDelim: string | null = null;
    let endedDelim: string | null = null;

    switch (node.kind) {
      case "text":
        piece = escapeText(node.value, ctx.inTableCell);
        break;
      case "strong":
      case "em":
      case "strike": {
        const innerVisible = node.children.map(nodeVisibleText).join("");
        const marker = emphasisMarkers[node.kind];
        const delimiterChar = marker[0];
        const exposedLeft = allowExposedBoundary && index === 0;
        const exposedRight = allowExposedBoundary && index === nodes.length - 1;
        const useDelimiter = canUseEmphasisDelimiter(
          node.kind,
          innerVisible,
          prevVisible,
          nextVisible,
          prevDelimiter,
          nextDelimiterHint,
          exposedLeft,
          exposedRight,
          ctx,
        );
        if (useDelimiter) {
          // If an inner emphasis uses the same delimiter (e.g. strong > em → ***word***),
          // keep native nesting when the inner node also occupies the whole span.
          const inner = renderInlineNodes(
            node.children,
            {
              inTableCell: ctx.inTableCell,
              leftBoundary: prevVisible || (exposedLeft ? ctx.leftBoundary : ""),
              rightBoundary: nextVisible || (exposedRight ? ctx.rightBoundary : ""),
              outerDelimiterChar: delimiterChar,
            },
            exposedLeft || exposedRight,
          );
          const sameEdge =
            node.children.length === 1 &&
            (node.children[0].kind === "strong" ||
              node.children[0].kind === "em" ||
              node.children[0].kind === "strike");
          const innerSafe =
            !inner.text ||
            sameEdge ||
            (inner.startedWithDelimiter !== delimiterChar &&
              inner.endedWithDelimiter !== delimiterChar);
          if (innerSafe) {
            piece = `${marker}${inner.text}${marker}`;
            startedDelim = delimiterChar;
            endedDelim = delimiterChar;
            break;
          }
        }
        const tag = emphasisTags[node.kind];
        const inner = renderInlineNodes(
          node.children,
          {
            inTableCell: ctx.inTableCell,
            leftBoundary: ">",
            rightBoundary: "<",
            outerDelimiterChar: null,
          },
          false,
        );
        piece = `<${tag}>${inner.text}</${tag}>`;
        break;
      }
      case "code":
        piece = codeSpan(node.value);
        break;
      case "link": {
        const body =
          renderInlineNodes(
            node.children,
            { ...ctx, leftBoundary: "[", rightBoundary: "]", outerDelimiterChar: null },
            false,
          ).text || escapeText(node.href, ctx.inTableCell);
        const title = node.title ? ` "${node.title.replace(/"/g, '\\"')}"` : "";
        piece = `[${body}](${linkDestination(node.href)}${title})`;
        break;
      }
      case "image": {
        const title = node.title ? ` "${node.title.replace(/"/g, '\\"')}"` : "";
        piece = `![${escapeImageAlt(node.alt, ctx.inTableCell)}](${linkDestination(escapeMarkdownImagePath(node.src))}${title})`;
        break;
      }
      case "math":
        if (node.syntax === "typst") {
          piece = codeSpan(node.raw ?? node.tex);
        } else {
          piece = node.display ? `\n\n$$\n${node.tex}\n$$\n\n` : `$${node.tex}$`;
        }
        break;
      case "mark": {
        const inner = renderInlineNodes(
          node.children,
          { ...ctx, leftBoundary: ">", rightBoundary: "<", outerDelimiterChar: null },
          false,
        );
        piece = `<mark>${inner.text}</mark>`;
        break;
      }
      case "break":
        piece = "\\\n";
        break;
      case "sup": {
        const inner = renderInlineNodes(
          node.children,
          { ...ctx, leftBoundary: ">", rightBoundary: "<", outerDelimiterChar: null },
          false,
        );
        piece = `<sup>${inner.text}</sup>`;
        break;
      }
      case "sub": {
        const inner = renderInlineNodes(
          node.children,
          { ...ctx, leftBoundary: ">", rightBoundary: "<", outerDelimiterChar: null },
          false,
        );
        piece = `<sub>${inner.text}</sub>`;
        break;
      }
    }

    if (index === 0) firstDelimiter = startedDelim;
    prevDelimiter = endedDelim;
    out += piece;
  }

  return { text: out, startedWithDelimiter: firstDelimiter, endedWithDelimiter: prevDelimiter };
}

function renderInline(
  nodes: readonly Inline[],
  options: {
    inTableCell?: boolean;
    leftBoundary?: string | null;
    rightBoundary?: string | null;
    allowExposedBoundary?: boolean;
  } = {},
): string {
  return renderInlineNodes(
    nodes,
    {
      inTableCell: options.inTableCell ?? false,
      leftBoundary: options.leftBoundary ?? null,
      rightBoundary: options.rightBoundary ?? null,
      outerDelimiterChar: null,
    },
    options.allowExposedBoundary ?? false,
  ).text;
}

function renderListItemBlocks(blocks: readonly Block[]): string {
  const pieces: { kind: Block["kind"]; text: string }[] = [];
  for (const block of blocks) {
    const text = renderBlock(block, {}, false).trim();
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

function renderList(block: PasteList): string {
  const numbers = block.ordered ? listNumbers(block) : [];
  if (
    block.items.some((item) => item.blocks.length === 0 && !item.task) ||
    (block.ordered &&
      (block.reversed ||
        block.items.some((item) => item.value !== undefined) ||
        numbers.some((number) => number < 0 || number > 999_999_999)))
  ) {
    return renderHtmlFragment([block]);
  }
  const lines: string[] = [];
  block.items.forEach((item, index) => {
    const marker = block.ordered ? `${numbers[index]}. ` : "- ";
    const task = item.task === "done" ? "[x] " : item.task === "todo" ? "[ ] " : "";
    const body = renderListItemBlocks(item.blocks);
    const bodyLines = body.split("\n");
    const indent = " ".repeat(marker.length);
    lines.push(`${marker}${task}${bodyLines[0] ?? ""}`);
    for (const line of bodyLines.slice(1)) lines.push(line ? `${indent}${line}` : "");
  });
  return lines.join("\n");
}

function renderTableCell(nodes: readonly Inline[]): string {
  return renderInline(nodes, { inTableCell: true }).replace(/\n/g, "<br>");
}

function alignment(align: Align): string {
  if (align === "left") return ":---";
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  return "---";
}

function needsHtmlCell(nodes: readonly Inline[]): boolean {
  return nodes.some(
    (node) =>
      node.kind === "break" ||
      (node.kind === "code" && node.value.includes("|")) ||
      (node.kind === "math" && node.display === true) ||
      ("children" in node && needsHtmlCell(node.children)),
  );
}

function renderTable(block: PasteTable): string {
  // GFM only describes rectangular tables with one header row. HTML also
  // keeps cell breaks and code pipes intact in Markdown preview.
  const complexLayout =
    block.layout &&
    (!block.header ||
      block.layout.some(
        (row, index) =>
          row.section === "tfoot" ||
          (row.section === "thead" && index !== 0) ||
          row.cells.some(
            (cell) =>
              cell.colspan > 1 || cell.rowspan > 1 || cell.scope || cell.header !== (index === 0),
          ),
      ));
  if (block.caption || complexLayout || tableRows(block).some((row) => row.some(needsHtmlCell))) {
    return renderHtmlFragment([block]);
  }
  const columns = Math.max(block.header?.length ?? 0, ...block.rows.map((row) => row.length), 1);
  const header = block.header ?? Array.from({ length: columns }, () => [] as Inline[]);
  const headerLine = `| ${header.map(renderTableCell).join(" | ")} |`;
  const delimiter = `| ${Array.from({ length: columns }, (_unused, index) => alignment(block.align[index] ?? null)).join(" | ")} |`;
  const rows = block.rows.map(
    (row) =>
      `| ${Array.from({ length: columns }, (_unused, index) => renderTableCell(row[index] ?? [])).join(" | ")} |`,
  );
  return [headerLine, delimiter, ...rows].join("\n");
}

function indent(value: string, prefix: string): string {
  return value
    .split("\n")
    .map((line) => (line ? `${prefix}${line}` : prefix.trimEnd()))
    .join("\n");
}

function renderBlock(
  block: Block,
  options: RenderMarkdownOptions,
  inlineFragment: boolean,
): string {
  switch (block.kind) {
    case "paragraph":
      return escapeLineStarts(
        renderInline(block.children, {
          leftBoundary: options.context?.before ?? null,
          rightBoundary: options.context?.after ?? null,
          allowExposedBoundary: inlineFragment,
        }),
      );
    case "heading":
      return `${"#".repeat(Math.min(6, Math.max(1, block.level)))} ${renderInline(block.children)}`;
    case "list":
      return renderList(block);
    case "quote":
      return indent(
        block.blocks
          .map((child) => renderBlock(child, {}, false))
          .filter((value) => value.trim() !== "")
          .join("\n\n"),
        "> ",
      );
    case "code": {
      const fence = codeFence(block.text);
      const language = (block.language ?? "").replace(/[^\w+#.-]/g, "");
      return `${fence}${language}\n${block.text}\n${fence}`;
    }
    case "table":
      return renderTable(block);
    case "rule":
      return "---";
    case "math":
      if (block.syntax === "typst") {
        const raw = block.raw ?? block.tex;
        const fence = codeFence(raw);
        return `${fence}typst\n${raw}\n${fence}`;
      }
      return `$$\n${block.tex}\n$$`;
  }
}

export function renderBlocks(
  blocks: readonly Block[],
  options: RenderMarkdownOptions = {},
): string {
  const inlineFragment = !isBlockFragment(blocks);
  return blocks
    .map((block) => renderBlock(block, options, inlineFragment))
    .filter((value) => value.trim() !== "")
    .join("\n\n");
}

export function renderMarkdown(
  blocks: readonly Block[],
  options: RenderMarkdownOptions = {},
): string {
  return renderBlocks(blocks, options).trim();
}

/** Exposed for the Node matrix, which folds rendered text back to compare it. */
export { inlineText };
