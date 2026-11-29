//! Clipboard HTML into the intermediate representation.
//!
//! `parse5` is loaded lazily: the paste core is small, and the browser preview
//! already pays for the same parser when an HTML document is opened. The tree is
//! inert — nothing here creates a DOM or executes markup.

import type { Align, Block, Inline, ListItem, TableRowLayout } from "./ir.ts";
import { MAX_PASTE_NODES, PasteComplexityError, trimBlocks } from "./ir.ts";
import {
  clipboardAttribute as attr,
  clipboardHidden as hidden,
  clipboardHtmlTextSource,
  clipboardUrl,
  clipboardVisibility,
  parseClipboardHtml,
} from "./html-fragment.ts";
import { analyzeMath } from "../math-delimiters.ts";

type AnyNode = any;

const BLOCK_NAMES = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "center",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

const DROP_NAMES = new Set([
  "script",
  "style",
  "meta",
  "link",
  "base",
  "title",
  "template",
  "noscript",
  "iframe",
  "object",
  "embed",
  "canvas",
  "svg",
]);

interface Context {
  base: string | null;
  mathNodes: WeakMap<object, Inline[]>;
}

function name(node: AnyNode): string {
  return typeof node?.nodeName === "string" ? node.nodeName.toLowerCase() : "";
}

function children(node: AnyNode): AnyNode[] {
  return Array.isArray(node?.childNodes) ? node.childNodes : [];
}

function hasAttr(node: AnyNode, key: string): boolean {
  return attr(node, key) !== null;
}

function descend(node: AnyNode, wanted: string): AnyNode | null {
  for (const child of children(node)) {
    if (name(child) === wanted) return child;
    const found = descend(child, wanted);
    if (found) return found;
  }
  return null;
}

function textContent(node: AnyNode): string {
  if (hidden(node)) return "";
  if (name(node) === "#text") return String(node.value ?? "");
  let out = "";
  for (const child of children(node)) out += textContent(child);
  return out;
}

function cleanText(value: string): string {
  return value.replace(/[ \t\r\n\f]+/g, " ");
}

/** Preserve formatting while classifying math and currency across neighboring spans. */
function decodedMathNodes(nodes: AnyNode[]): WeakMap<object, Inline[]> {
  const map = new WeakMap<object, Inline[]>();
  let run: { node: AnyNode; value: string; from: number }[] = [];
  let length = 0;
  const flush = () => {
    if (!run.length) return;
    const formulas = analyzeMath(run.map((part) => part.value).join(""), false).math;
    if (formulas.length === 0) {
      run = [];
      length = 0;
      return;
    }
    let formula = 0;
    for (const part of run) {
      const partStart = part.from;
      const partEnd = part.from + part.value.length;
      const out: Inline[] = [];
      let cursor = partStart;
      while (formula < formulas.length && formulas[formula].to <= partStart) formula++;
      for (
        let index = formula;
        index < formulas.length && formulas[index].from < partEnd;
        index++
      ) {
        const range = formulas[index];
        if (range.from > cursor) {
          out.push({
            kind: "text",
            value: part.value.slice(cursor - partStart, range.from - partStart),
          });
        }
        // Emit the formula once, at the text node where it starts; subsequent
        // text nodes overlapped by the same formula skip their covered slice.
        if (range.from >= partStart && range.from < partEnd) {
          out.push({ kind: "math", tex: range.body, display: range.display, syntax: "tex" });
        }
        cursor = Math.min(partEnd, range.to);
      }
      if (cursor < partEnd) {
        out.push({ kind: "text", value: part.value.slice(cursor - partStart) });
      }
      map.set(part.node, out);
    }
    run = [];
    length = 0;
  };
  const visit = (node: AnyNode) => {
    const tag = name(node);
    if (tag === "#text") {
      const value = cleanText(String(node.value ?? ""));
      run.push({ node, value, from: length });
      length += value.length;
      return;
    }
    if (tag === "#comment") return;
    if (
      DROP_NAMES.has(tag) ||
      hidden(node) ||
      /^(?:code|kbd|samp|tt|math|mjx-container|br|img)$/.test(tag) ||
      /katex/.test(attr(node, "class") ?? "")
    ) {
      flush();
      return;
    }
    const block = BLOCK_NAMES.has(tag);
    if (block) flush();
    for (const child of children(node)) visit(child);
    if (block) flush();
  };
  nodes.forEach(visit);
  flush();
  return map;
}

/**
 * Merge adjacent text nodes and collapse the whitespace runs a merge can
 * create. Whitespace at the edges is kept: between inline elements it is
 * significant (`como <strong>x</strong> a` must not become `como**x**a`).
 */
function joinText(nodes: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const node of nodes) {
    if (node.kind !== "text") {
      out.push(node);
      continue;
    }
    if (!node.value) continue;
    const previous = out[out.length - 1];
    if (previous?.kind === "text") {
      previous.value = `${previous.value}${node.value}`.replace(/[ \t\r\n\f]+/g, " ");
    } else {
      out.push({ ...node });
    }
  }
  return out;
}

/**
 * Drop the whitespace at the start of an inline flow, descending into wrappers:
 * `<p> <strong> Hello</strong>` loses the space before `Hello`, which is the
 * <p>'s edge and not the <strong>'s.
 */
function trimStart(nodes: Inline[]): Inline[] {
  const out: Inline[] = [];
  let trimming = true;
  for (const node of nodes) {
    if (!trimming) {
      out.push(node);
      continue;
    }
    if (node.kind === "text") {
      const value = node.value.replace(/^\s+/, "");
      if (value === "") continue;
      out.push({ ...node, value });
      trimming = false;
      continue;
    }
    if ("children" in node) {
      const children = trimStart(node.children);
      if (children.length === 0) continue;
      out.push({ ...node, children });
      trimming = false;
      continue;
    }
    // A break at the flow's edge breaks nothing; its renderer's `\` would be a
    // stray line of its own in the pasted Markdown.
    if (node.kind === "break") continue;
    // code, image and math are visible atoms.
    out.push(node);
    trimming = false;
  }
  return out;
}

/** The mirror of `trimStart`: the whitespace at the end of a flow. */
function trimEnd(nodes: Inline[]): Inline[] {
  const out: Inline[] = [];
  let trimming = true;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (!trimming) {
      out.push(node);
      continue;
    }
    if (node.kind === "text") {
      const value = node.value.replace(/\s+$/, "");
      if (value === "") continue;
      out.push({ ...node, value });
      trimming = false;
      continue;
    }
    if ("children" in node) {
      const children = trimEnd(node.children);
      if (children.length === 0) continue;
      out.push({ ...node, children });
      trimming = false;
      continue;
    }
    if (node.kind === "break") continue;
    out.push(node);
    trimming = false;
  }
  return out.reverse();
}

/**
 * The inline flow of a block: adjacent text merged, the block's outer edges
 * trimmed through wrappers. Only the block's edges, never an element's own —
 * trimming inside every wrapper is what swallowed the spaces around bold text
 * and links copied from a rendered page.
 */
function trimFlow(nodes: Inline[]): Inline[] {
  return trimEnd(trimStart(joinText(nodes)));
}

/**
 * Split an inline flow at runs of two or more hard breaks, descending through
 * inline emphasis/formatting wrappers so `<p><strong>One<br><br>Two</strong></p>`
 * produces two bold paragraphs instead of collapsing into one.
 */
function splitParagraphs(nodes: Inline[]): Inline[][] {
  const paragraphs: Inline[][] = [];
  let flow: Inline[] = [];
  let breaks = 0;
  const flushBreaks = () => {
    if (breaks >= 2) {
      paragraphs.push(flow);
      flow = [];
    } else if (breaks === 1) {
      flow.push({ kind: "break" });
    }
    breaks = 0;
  };
  for (const node of nodes) {
    if (node.kind === "break") {
      breaks += 1;
      continue;
    }
    // Whitespace between two `<br>` tags must not stop them being one run; at
    // the start of a line HTML collapses it away anyway.
    if (breaks > 0 && node.kind === "text" && node.value.trim() === "") continue;
    if (
      node.kind === "strong" ||
      node.kind === "em" ||
      node.kind === "strike" ||
      node.kind === "sup" ||
      node.kind === "sub"
    ) {
      const parts = splitParagraphs(node.children);
      if (parts.length > 1) {
        flushBreaks();
        for (let index = 0; index < parts.length; index += 1) {
          if (index > 0) {
            paragraphs.push(flow);
            flow = [];
          }
          if (parts[index].length > 0) {
            flow.push(...wrap(node.kind, parts[index]));
          }
        }
        continue;
      }
    }
    flushBreaks();
    flow.push(node);
  }
  flushBreaks();
  paragraphs.push(flow);
  return paragraphs;
}

/** The paragraph blocks of a converted inline flow, blank lines included. */
function paragraphBlocks(nodes: Inline[]): Block[] {
  const out: Block[] = [];
  for (const flow of splitParagraphs(nodes)) {
    const body = trimFlow(flow);
    if (hasVisible(body)) out.push({ kind: "paragraph", children: body });
  }
  return out;
}

function hasVisible(nodes: Inline[]): boolean {
  return nodes.some((node) => node.kind !== "text" || node.value.trim() !== "");
}

function wrap(
  kind: "strong" | "em" | "strike" | "mark" | "sup" | "sub",
  nodes: Inline[],
): Inline[] {
  const body = joinText(nodes);
  // Whitespace-only emphasis has no emphasis, but its space still separates the
  // words around it.
  return hasVisible(body) ? [{ kind, children: body }] : body;
}

interface StyleFlags {
  strong: boolean;
  em: boolean;
  strike: boolean;
  sup: boolean;
  sub: boolean;
}

function styleFlags(node: AnyNode): StyleFlags {
  const style = (attr(node, "style") ?? "").toLowerCase();
  return {
    strong: /font-weight\s*:\s*(?:bold|bolder|[6-9]\d{2})/.test(style),
    em: /font-style\s*:\s*(?:italic|oblique)/.test(style),
    strike: /text-decoration[^;]*line-through/.test(style),
    sup: /vertical-align\s*:\s*super/.test(style),
    sub: /vertical-align\s*:\s*sub/.test(style),
  };
}

function hasStyleFlags(flags: StyleFlags): boolean {
  return flags.strong || flags.em || flags.strike || flags.sup || flags.sub;
}

function wrapStyleFlags(nodes: Inline[], flags: StyleFlags): Inline[] {
  let out = nodes;
  if (flags.sub) out = wrap("sub", out);
  if (flags.sup) out = wrap("sup", out);
  if (flags.strike) out = wrap("strike", out);
  if (flags.em) out = wrap("em", out);
  if (flags.strong) out = wrap("strong", out);
  return out;
}

function applyBlockStyle(blocks: Block[], flags: StyleFlags): Block[] {
  if (!hasStyleFlags(flags)) return blocks;
  return blocks.map((block) =>
    block.kind === "paragraph"
      ? { ...block, children: wrapStyleFlags(block.children, flags) }
      : block,
  );
}

function isPreformattedStyle(node: AnyNode): boolean {
  const style = (attr(node, "style") ?? "").toLowerCase();
  return /\bwhite-space\s*:\s*(?:pre|pre-wrap|break-spaces)\b/.test(style);
}

function hasInlineFormatting(node: AnyNode): boolean {
  for (const child of children(node)) {
    const tag = name(child);
    if (tag === "#text" || tag === "#comment") continue;
    if (DROP_NAMES.has(tag) || hidden(child)) continue;
    if (tag !== "span" && tag !== "div" && tag !== "br") return true;
    if (hasStyleFlags(styleFlags(child))) return true;
    if (hasInlineFormatting(child)) return true;
  }
  return false;
}

function preformattedText(node: AnyNode): string {
  if (hidden(node)) return "";
  const tag = name(node);
  if (tag === "#text") return String(node.value ?? "");
  if (tag === "br") return "\n";
  if (DROP_NAMES.has(tag)) return "";
  let out = "";
  for (const child of children(node)) out += preformattedText(child);
  return out;
}

function annotateMath(node: AnyNode): { tex: string | null; display: boolean } {
  const annotation = descend(node, "annotation");
  const encoding = annotation ? (attr(annotation, "encoding") ?? "") : "";
  const tex = annotation && /x-tex|tex/i.test(encoding) ? textContent(annotation).trim() : null;
  const display =
    /katex-display/.test(attr(node, "class") ?? "") ||
    (name(node.parentNode) === "span" &&
      /katex-display/.test(attr(node.parentNode, "class") ?? "")) ||
    /display/.test(attr(node, "mode") ?? "");
  return { tex, display };
}

function mathInline(node: AnyNode): Inline[] {
  const { tex, display } = annotateMath(node);
  if (tex) return [{ kind: "math", tex, display }];
  if (name(node) === "script") {
    const body = textContent(node).trim();
    return body
      ? [{ kind: "math", tex: body, display: /display/.test(attr(node, "mode") ?? "") }]
      : [];
  }
  const text = textContent(node).trim();
  return text ? [{ kind: "text", value: text }] : [];
}

function largestSrcset(value: string | null): string | null {
  if (!value) return null;
  let best: { url: string; width: number } | null = null;
  for (const part of value.split(",")) {
    const [url, descriptor] = part.trim().split(/\s+/);
    if (!url) continue;
    const width = descriptor?.endsWith("w") ? Number.parseFloat(descriptor) : 0;
    if (!best || width > best.width) best = { url, width };
  }
  return best?.url ?? null;
}

function imageNode(node: AnyNode, ctx: Context): Inline[] {
  const raw =
    attr(node, "src") ??
    attr(node, "data-src") ??
    attr(node, "data-original") ??
    largestSrcset(attr(node, "srcset"));
  const src = clipboardUrl(raw, ctx.base, true);
  if (!src || /^cid:/i.test(src)) return [];
  if (/^data:/i.test(src) && src.length > 4_000_000) return [];
  const width = Number.parseFloat(attr(node, "width") ?? "");
  const height = Number.parseFloat(attr(node, "height") ?? "");
  if (
    (Number.isFinite(width) && width > 0 && width <= 2) ||
    (Number.isFinite(height) && height > 0 && height <= 2)
  ) {
    return [];
  }
  return [
    {
      kind: "image",
      src,
      alt: attr(node, "alt") ?? "",
      title: attr(node, "title") ?? undefined,
      width: Number.isFinite(width) && width > 0 ? width : undefined,
      height: Number.isFinite(height) && height > 0 ? height : undefined,
    },
  ];
}

function convertInline(node: AnyNode, ctx: Context): Inline[] {
  const tag = name(node);
  if (tag === "#text") {
    const value = cleanText(String(node.value ?? ""));
    return ctx.mathNodes.get(node) ?? (value ? [{ kind: "text", value }] : []);
  }
  if (tag === "#comment") return [];
  if (DROP_NAMES.has(tag) || hidden(node)) return [];
  if (tag === "br") return [{ kind: "break" }];
  if (tag === "img") return imageNode(node, ctx);
  if (
    tag === "math" ||
    tag === "mjx-container" ||
    (tag === "span" && /katex/.test(attr(node, "class") ?? ""))
  ) {
    return mathInline(node);
  }
  if (tag === "script") {
    const type = (attr(node, "type") ?? "").toLowerCase();
    if (/math\/tex/.test(type)) return mathInline(node);
    return [];
  }
  if (tag === "code" || tag === "kbd" || tag === "samp" || tag === "tt") {
    const value = textContent(node).replace(/\u00a0/g, " ");
    return value ? [{ kind: "code", value }] : [];
  }
  const kids = joinText(children(node).flatMap((child) => convertInline(child, ctx)));
  const flags = styleFlags(node);
  if (tag === "a") {
    const href = clipboardUrl(attr(node, "href"), ctx.base);
    if (href && hasVisible(kids)) {
      const styled = wrapStyleFlags(kids, flags);
      return [{ kind: "link", href, title: attr(node, "title") ?? undefined, children: styled }];
    }
    return wrapStyleFlags(kids, flags);
  }
  // Google Docs wraps the whole fragment in a bold element whose own style is
  // normal; treating it as bold would embolden the entire paste.
  const docsWrapper =
    /^(b|strong)$/.test(tag) && /^docs-internal-guid/.test(attr(node, "id") ?? "");
  if (docsWrapper) return kids;
  if (tag === "mark") {
    return wrapStyleFlags(wrap("mark", kids), flags);
  }
  const combined: StyleFlags = {
    strong: tag === "strong" || tag === "b" || flags.strong,
    em: tag === "em" || tag === "i" || flags.em,
    strike: tag === "s" || tag === "strike" || tag === "del" || flags.strike,
    sup: tag === "sup" || flags.sup,
    sub: tag === "sub" || flags.sub,
  };
  return wrapStyleFlags(kids, combined);
}

function inlineFrom(node: AnyNode, ctx: Context): Inline[] {
  const tag = name(node);
  if (BLOCK_NAMES.has(tag)) return [];
  // No edge trim here: this node is one piece of the block's inline flow, and
  // the space between it and its sibling text belongs to that flow.
  return joinText(convertInline(node, ctx));
}

function codeLanguage(pre: AnyNode): string | null {
  const candidates = [pre, descend(pre, "code")].filter(Boolean);
  for (const node of candidates) {
    const cls = attr(node as AnyNode, "class") ?? "";
    const match = /(?:language|lang)-([\w+#.-]+)/i.exec(cls);
    if (match) return match[1];
  }
  return null;
}

function alignOf(node: AnyNode): Align {
  const direct = (attr(node, "align") ?? "").toLowerCase();
  if (direct === "left" || direct === "center" || direct === "right") return direct;
  const match = /text-align\s*:\s*(left|center|right)/i.exec(attr(node, "style") ?? "");
  if (match) return match[1].toLowerCase() as Align;
  return null;
}

function tableCellContent(nodes: AnyNode[], ctx: Context): Inline[] {
  const result: Inline[] = [];
  let afterBlock = false;
  for (const node of nodes) {
    if (hidden(node)) continue;
    const block = BLOCK_NAMES.has(name(node));
    const content = block ? tableCellContent(children(node), ctx) : convertInline(node, ctx);
    if (!hasVisible(content) && (block || afterBlock)) continue;
    if (result.length > 0 && (block || afterBlock)) result.push({ kind: "break" });
    result.push(...content);
    afterBlock = block;
  }
  return trimFlow(result);
}

function tableBlock(node: AnyNode, ctx: Context): Block[] {
  const sections = children(node).filter(
    (child) =>
      /^(?:thead|tbody|tfoot)$/.test(name(child)) && clipboardVisibility(child) !== "collapsed",
  );
  const groups = [
    ...sections.filter((child) => name(child) !== "tfoot"),
    ...sections.filter((child) => name(child) === "tfoot"),
  ].map((section) => ({
    section: name(section) as TableRowLayout["section"],
    blank: hidden(section),
    rows: children(section).filter(
      (child) => name(child) === "tr" && clipboardVisibility(child) !== "collapsed",
    ),
  }));
  const rowCount = groups.reduce((count, group) => count + group.rows.length, 0);
  const caption = children(node).find((child) => name(child) === "caption" && !hidden(child));
  const title = caption ? tableCellContent(children(caption), ctx) : [];
  if (rowCount === 0) return title.length ? [{ kind: "paragraph", children: title }] : [];
  if (rowCount > MAX_PASTE_NODES) throw new PasteComplexityError();

  let columns = 0;
  const aligns: Align[] = [];
  const converted: Inline[][][] = [];
  const layout: TableRowLayout[] = [];

  for (const [group, { section, rows, blank }] of groups.entries()) {
    const occupiedUntil: number[] = [];
    for (const [rowIndex, row] of rows.entries()) {
      const cells = children(row).filter(
        (cell) => /^(?:td|th)$/.test(name(cell)) && clipboardVisibility(cell) !== "collapsed",
      );
      const emptyRow = blank || hidden(row);
      const line: Inline[][] = [];
      const physical: TableRowLayout["cells"] = [];
      let column = 0;
      for (const cell of cells) {
        while ((occupiedUntil[column] ?? 0) > rowIndex) column += 1;
        const colspan = Math.max(
          1,
          Math.min(1_000, Number.parseInt(attr(cell, "colspan") ?? "", 10) || 1),
        );
        const requestedRows = Number.parseInt(attr(cell, "rowspan") ?? "", 10);
        const rowspan =
          requestedRows === 0
            ? rows.length - rowIndex
            : Math.max(1, Math.min(65_534, requestedRows || 1, rows.length - rowIndex));
        const end = column + colspan;
        columns = Math.max(columns, end);
        // Writers can need a rectangular grid even when the source has few
        // physical cells. Limit the expansion before materializing the slots.
        if (columns * rowCount > MAX_PASTE_NODES) throw new PasteComplexityError();
        for (let slot = column; slot < end; slot += 1) {
          if ((occupiedUntil[slot] ?? 0) > rowIndex) {
            throw new Error("Overlapping spans in a clipboard table");
          }
          occupiedUntil[slot] = rowIndex + rowspan;
        }
        const align = alignOf(cell);
        aligns[column] ??= align;
        const scope = attr(cell, "scope")?.toLowerCase();
        physical.push({
          column,
          colspan,
          rowspan,
          align,
          header: name(cell) === "th",
          scope:
            scope === "col" || scope === "row" || scope === "colgroup" || scope === "rowgroup"
              ? scope
              : undefined,
        });
        line[column] = emptyRow || hidden(cell) ? [] : tableCellContent(children(cell), ctx);
        column = end;
      }
      converted.push(line);
      layout.push({ section, group, cells: physical });
    }
  }

  const grid = converted.map((row) =>
    Array.from({ length: columns }, (_, column) => row[column] ?? []),
  );
  const first = layout[0];
  const hasHeader =
    first.section === "thead" ||
    (first.cells.length > 0 &&
      first.cells.every(
        (cell) => cell.header && cell.scope !== "row" && cell.scope !== "rowgroup",
      ));
  return [
    {
      kind: "table",
      align: Array.from({ length: columns }, (_, column) => aligns[column] ?? null),
      header: hasHeader ? grid[0] : null,
      rows: hasHeader ? grid.slice(1) : grid,
      caption: title.length ? title : undefined,
      layout,
    },
  ];
}

function listInteger(value: string | null): number | undefined {
  const number = Number.parseInt(value ?? "", 10);
  return Number.isSafeInteger(number) ? number : undefined;
}

function ownTask(node: AnyNode): ListItem["task"] {
  for (const child of children(node)) {
    const tag = name(child);
    if (hidden(child) || DROP_NAMES.has(tag) || /^(?:ol|ul|li|table)$/.test(tag)) continue;
    if (tag === "input" && /^checkbox$/i.test(attr(child, "type") ?? "")) {
      return hasAttr(child, "checked") ? "done" : "todo";
    }
    const nested = ownTask(child);
    if (nested) return nested;
  }
}

function listBlock(node: AnyNode, ctx: Context): Block[] {
  const ordered = name(node) === "ol";
  const reversed = ordered && hasAttr(node, "reversed");
  const entries = children(node).filter((child) => name(child) === "li" && !hidden(child));
  const start = ordered
    ? (listInteger(attr(node, "start")) ?? (reversed ? entries.length : 1))
    : undefined;
  const items: ListItem[] = [];
  for (const li of entries) {
    const blocks = convertBlocks(children(li), ctx);
    if (blocks.length === 0) {
      const inline = children(li).flatMap((child) => convertInline(child, ctx));
      blocks.push(...paragraphBlocks(inline));
    }
    items.push({
      blocks,
      task: ownTask(li),
      value: ordered ? listInteger(attr(li, "value")) : undefined,
    });
  }
  return items.length ? [{ kind: "list", ordered, start, reversed, items }] : [];
}

function blockNode(node: AnyNode, ctx: Context): Block[] {
  const tag = name(node);
  if (tag === "#text" || tag === "#comment") return [];
  if (DROP_NAMES.has(tag) || hidden(node)) return [];
  if (/^h[1-6]$/.test(tag)) {
    const body = trimFlow(children(node).flatMap((child) => convertInline(child, ctx)));
    return body.length > 0 ? [{ kind: "heading", level: Number(tag[1]), children: body }] : [];
  }
  if (tag === "p") {
    if (isPreformattedStyle(node) && !hasInlineFormatting(node)) {
      const text = preformattedText(node).replace(/\u00a0/g, " ");
      if (/[ \t]{2,}|\n/.test(text) && text.trim() !== "") {
        return [{ kind: "code", language: null, text }];
      }
    }
    const body = children(node).flatMap((child) => convertInline(child, ctx));
    return applyBlockStyle(paragraphBlocks(body), styleFlags(node));
  }
  if (tag === "ul" || tag === "ol") return listBlock(node, ctx);
  if (tag === "blockquote") {
    const blocks = convertBlocks(children(node), ctx);
    return blocks.length > 0 ? [{ kind: "quote", blocks }] : [];
  }
  if (tag === "pre") {
    const text = textContent(node)
      .replace(/\r\n?/g, "\n")
      .replace(/\u00a0/g, " ");
    return text.trim() !== "" ? [{ kind: "code", language: codeLanguage(node), text }] : [];
  }
  if (tag === "table") return tableBlock(node, ctx);
  if (tag === "hr") return [{ kind: "rule" }];
  if (tag === "figure") {
    const out = convertBlocks(children(node), ctx);
    return out;
  }
  if (tag === "dl") {
    const out: Block[] = [];
    for (const child of children(node)) {
      if (name(child) === "dt") {
        const body = trimFlow(children(child).flatMap((entry) => convertInline(entry, ctx)));
        if (body.length)
          out.push({ kind: "paragraph", children: [{ kind: "strong", children: body }] });
      } else if (name(child) === "dd") {
        out.push(...convertBlocks(children(child), ctx));
      }
    }
    return out;
  }
  if ((tag === "span" || tag === "div") && /katex-display/.test(attr(node, "class") ?? "")) {
    const { tex } = annotateMath(node);
    return tex ? [{ kind: "math", tex }] : [];
  }
  if (tag === "math" && /display/.test(attr(node, "display") ?? "")) {
    const { tex } = annotateMath(node);
    return tex ? [{ kind: "math", tex }] : [];
  }
  if (isPreformattedStyle(node) && !hasInlineFormatting(node)) {
    const text = preformattedText(node).replace(/\u00a0/g, " ");
    if (/[ \t]{2,}|\n/.test(text) && text.trim() !== "") {
      return [{ kind: "code", language: null, text }];
    }
  }
  // A generic block wrapper: recurse so its paragraphs and lists survive.
  return applyBlockStyle(convertBlocks(children(node), ctx), styleFlags(node));
}

function convertBlocks(nodes: AnyNode[], ctx: Context): Block[] {
  const out: Block[] = [];
  let inline: Inline[] = [];
  const flush = () => {
    const body = inline;
    inline = [];
    out.push(...paragraphBlocks(body));
  };
  for (const node of nodes) {
    const tag = name(node);
    if (tag === "#text" || tag === "#comment" || !BLOCK_NAMES.has(tag)) {
      inline.push(...inlineFrom(node, ctx));
      continue;
    }
    flush();
    out.push(...blockNode(node, ctx));
  }
  flush();
  return out;
}

export async function readHtml(raw: string): Promise<Block[]> {
  const { root, base } = await parseClipboardHtml(raw);
  const nodes = children(root);
  return trimBlocks(convertBlocks(nodes, { base, mathNodes: decodedMathNodes(nodes) }));
}

/** Inline HTML from a Markdown token, parsed with the same rules. */
export async function readHtmlInline(raw: string): Promise<Inline[]> {
  const { root, base } = await parseClipboardHtml(raw);
  const nodes = children(root);
  const ctx = { base, mathNodes: decodedMathNodes(nodes) };
  return joinText(nodes.flatMap((child) => convertInline(child, ctx)));
}

/** Plain text extraction for the last-resort fallback. */
export function htmlToText(raw: string): string {
  return clipboardHtmlTextSource(raw)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|tr|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
