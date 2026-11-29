//! Clipboard HTML into the intermediate representation.
//!
//! `parse5` is loaded lazily: the paste core is small, and the browser preview
//! already pays for the same parser when an HTML document is opened. The tree is
//! inert — nothing here creates a DOM or executes markup.

import type { Align, Block, Inline, ListItem, PasteList, TableRowLayout } from "./ir.ts";
import { MAX_PASTE_NODES, PasteComplexityError, trimBlocks } from "./ir.ts";
import {
  clipboardAttribute as attr,
  clipboardHidden as hidden,
  clipboardHtmlTextSource,
  clipboardStyleProperties,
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
  preformatted?: boolean;
  skipMsoListIgnore?: boolean;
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
      isPreformattedStyle(node) ||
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

interface StyleState {
  strong: boolean | null;
  em: boolean | null;
  strike: boolean | null;
  sup: boolean;
  sub: boolean;
}

const NO_STYLE_FLAGS: StyleFlags = {
  strong: false,
  em: false,
  strike: false,
  sup: false,
  sub: false,
};

function styleState(node: AnyNode): StyleState {
  const props = clipboardStyleProperties(node);
  const weight = props.get("font-weight") ?? "";
  let strong: boolean | null = null;
  if (/^(?:bold|bolder|[6-9]\d{2})$/.test(weight)) strong = true;
  else if (/^(?:normal|lighter|[1-5]\d{2})$/.test(weight)) strong = false;

  const fontStyle = props.get("font-style") ?? "";
  let em: boolean | null = null;
  if (/^(?:italic|oblique)\b/.test(fontStyle)) em = true;
  else if (fontStyle === "normal") em = false;

  const decoration = props.get("text-decoration-line") ?? props.get("text-decoration") ?? "";
  let strike: boolean | null = null;
  if (/\bline-through\b/.test(decoration)) strike = true;
  else if (/^none\b/.test(decoration)) strike = false;

  const align = props.get("vertical-align") ?? "";
  return {
    strong,
    em,
    strike,
    sup: align === "super",
    sub: align === "sub",
  };
}

function styleFlags(node: AnyNode): StyleFlags {
  const state = styleState(node);
  return {
    strong: state.strong === true,
    em: state.em === true,
    strike: state.strike === true,
    sup: state.sup,
    sub: state.sub,
  };
}

function isDocsWrapper(node: AnyNode): boolean {
  const tag = name(node);
  return /^(?:b|strong)$/.test(tag) && /^docs-internal-guid/.test(attr(node, "id") ?? "");
}

function combinedElementStyle(node: AnyNode): StyleFlags {
  if (isDocsWrapper(node)) return NO_STYLE_FLAGS;
  const tag = name(node);
  const state = styleState(node);
  return {
    strong: state.strong ?? (tag === "strong" || tag === "b"),
    em: state.em ?? (tag === "em" || tag === "i"),
    strike: state.strike ?? (tag === "s" || tag === "strike" || tag === "del"),
    sup: tag === "sup" || state.sup,
    sub: tag === "sub" || state.sub,
  };
}

function mergeStyleFlags(a: StyleFlags, b: StyleFlags): StyleFlags {
  return {
    strong: a.strong || b.strong,
    em: a.em || b.em,
    strike: a.strike || b.strike,
    sup: a.sup || b.sup,
    sub: a.sub || b.sub,
  };
}

function hasStyleFlags(flags: StyleFlags): boolean {
  return flags.strong || flags.em || flags.strike || flags.sup || flags.sub;
}

function wrapStyleFlags(nodes: Inline[], flags: StyleFlags, mark = false): Inline[] {
  let out = nodes;
  if (mark) out = wrap("mark", out);
  if (flags.sub) out = wrap("sub", out);
  if (flags.sup) out = wrap("sup", out);
  if (flags.strike) out = wrap("strike", out);
  if (flags.em) out = wrap("em", out);
  if (flags.strong) out = wrap("strong", out);
  return out;
}

function applyBlockStyle(blocks: Block[], flags: StyleFlags, mark = false): Block[] {
  if (!mark && !hasStyleFlags(flags)) return blocks;
  return blocks.map((block) =>
    block.kind === "paragraph"
      ? { ...block, children: wrapStyleFlags(block.children, flags, mark) }
      : block,
  );
}

function hasLinkInline(nodes: readonly Inline[]): boolean {
  return nodes.some(
    (node) => node.kind === "link" || ("children" in node && hasLinkInline(node.children)),
  );
}

function applyBlockLink(blocks: Block[], href: string, title?: string): Block[] {
  const wrapChildren = (nodes: Inline[]): Inline[] => {
    if (!hasVisible(nodes) || hasLinkInline(nodes)) return nodes;
    return [{ kind: "link", href, title, children: nodes }];
  };
  return blocks.map((block) => {
    if (block.kind === "paragraph" || block.kind === "heading") {
      return { ...block, children: wrapChildren(block.children) };
    }
    if (block.kind === "quote") {
      return { ...block, blocks: applyBlockLink(block.blocks, href, title) };
    }
    if (block.kind === "list") {
      return {
        ...block,
        items: block.items.map((item) => ({
          ...item,
          blocks: applyBlockLink(item.blocks, href, title),
        })),
      };
    }
    return block;
  });
}

function isPreformattedStyle(node: AnyNode): boolean {
  const whiteSpace = clipboardStyleProperties(node).get("white-space") ?? "";
  return /^(?:pre|pre-wrap|break-spaces)$/.test(whiteSpace);
}

function isMsoListIgnore(node: AnyNode): boolean {
  return clipboardStyleProperties(node).get("mso-list") === "ignore";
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
    /display/.test(attr(node, "mode") ?? "") ||
    /^(?:block|display)$/i.test(attr(node, "display") ?? "");
  return { tex, display };
}

function isDisplayMathNode(node: AnyNode): boolean {
  const tag = name(node);
  if ((tag === "span" || tag === "div") && /katex-display/.test(attr(node, "class") ?? "")) {
    return annotateMath(node).tex !== null;
  }
  if (tag === "math" && /^(?:block|display)$/i.test(attr(node, "display") ?? "")) {
    return annotateMath(node).tex !== null;
  }
  return false;
}

function isOpaqueInlineElement(node: AnyNode): boolean {
  const tag = name(node);
  return (
    tag === "code" ||
    tag === "kbd" ||
    tag === "samp" ||
    tag === "tt" ||
    tag === "math" ||
    tag === "mjx-container" ||
    (tag === "span" && /katex/.test(attr(node, "class") ?? ""))
  );
}

function isBlockElement(node: AnyNode): boolean {
  return BLOCK_NAMES.has(name(node)) || isDisplayMathNode(node);
}

function containsBlock(node: AnyNode): boolean {
  for (const child of children(node)) {
    const tag = name(child);
    if (tag === "#text" || tag === "#comment") continue;
    if (DROP_NAMES.has(tag) || hidden(child)) continue;
    if (isBlockElement(child)) return true;
    if (!isOpaqueInlineElement(child) && containsBlock(child)) return true;
  }
  return false;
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

function preformattedInlineText(raw: string): Inline[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: Inline[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) out.push({ kind: "break" });
    const segment = lines[index].replace(/\u00a0/g, " ");
    if (segment) out.push({ kind: "text", value: segment });
  }
  return out;
}

function convertInline(node: AnyNode, ctx: Context): Inline[] {
  const tag = name(node);
  if (tag === "#text") {
    if (ctx.preformatted) return preformattedInlineText(String(node.value ?? ""));
    const value = cleanText(String(node.value ?? ""));
    return ctx.mathNodes.get(node) ?? (value ? [{ kind: "text", value }] : []);
  }
  if (tag === "#comment") return [];
  if (DROP_NAMES.has(tag) || hidden(node)) return [];
  if (ctx.skipMsoListIgnore && isMsoListIgnore(node)) return [];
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
  const childCtx = isPreformattedStyle(node) ? { ...ctx, preformatted: true } : ctx;
  const kids = joinText(children(node).flatMap((child) => convertInline(child, childCtx)));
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
  if (isDocsWrapper(node)) return kids;
  if (tag === "mark") {
    return wrapStyleFlags(wrap("mark", kids), flags);
  }
  return wrapStyleFlags(kids, combinedElementStyle(node));
}

function inlineFrom(node: AnyNode, ctx: Context): Inline[] {
  if (isBlockElement(node)) return [];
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
  const textAlign = clipboardStyleProperties(node).get("text-align");
  if (textAlign === "left" || textAlign === "center" || textAlign === "right") return textAlign;
  return null;
}

function tableCellContent(nodes: AnyNode[], ctx: Context): Inline[] {
  const result: Inline[] = [];
  let afterBlock = false;
  for (const node of nodes) {
    const tag = name(node);
    if (DROP_NAMES.has(tag) || hidden(node)) continue;
    const block = isBlockElement(node) || (!isOpaqueInlineElement(node) && containsBlock(node));
    let content: Inline[];
    if (block) {
      const childCtx = isPreformattedStyle(node) ? { ...ctx, preformatted: true } : ctx;
      content = wrapStyleFlags(
        tableCellContent(children(node), childCtx),
        combinedElementStyle(node),
        tag === "mark",
      );
      if (tag === "a") {
        const href = clipboardUrl(attr(node, "href"), ctx.base);
        if (href && hasVisible(content) && !hasLinkInline(content)) {
          content = [
            { kind: "link", href, title: attr(node, "title") ?? undefined, children: content },
          ];
        }
      }
    } else {
      content = convertInline(node, ctx);
    }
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
        if (emptyRow || hidden(cell)) {
          line[column] = [];
        } else {
          const cellFlags = styleFlags(cell);
          const applied = name(cell) === "th" ? { ...cellFlags, strong: false } : cellFlags;
          line[column] = wrapStyleFlags(tableCellContent(children(cell), ctx), applied);
        }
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

type ListEntry =
  | {
      kind: "item";
      item: ListItem;
      indentKind: "aria" | "quill" | null;
      indentLevel: number | null;
      quillList: string | null;
    }
  | { kind: "sublist"; blocks: Block[] }
  | { kind: "extra"; blocks: Block[] };

function liIndent(node: AnyNode): { kind: "aria" | "quill" | null; level: number | null } {
  const cls = attr(node, "class") ?? "";
  const quill = /\bql-indent-(\d+)\b/i.exec(cls);
  if (quill) {
    const level = Number.parseInt(quill[1], 10);
    if (Number.isSafeInteger(level) && level >= 0) return { kind: "quill", level };
  }
  const dataIndent = listInteger(attr(node, "data-stringify-indent") ?? attr(node, "data-indent"));
  if (dataIndent !== undefined && dataIndent >= 0) return { kind: "quill", level: dataIndent };
  const aria = listInteger(attr(node, "aria-level"));
  if (aria !== undefined && aria >= 1) return { kind: "aria", level: aria };
  return { kind: null, level: null };
}

function containsListEntry(node: AnyNode): boolean {
  for (const child of children(node)) {
    const tag = name(child);
    if (tag === "#text" || tag === "#comment") continue;
    if (DROP_NAMES.has(tag) || hidden(child)) continue;
    if (tag === "li" || tag === "ul" || tag === "ol") return true;
    if (tag === "table" || tag === "blockquote") continue;
    if (!isOpaqueInlineElement(child) && containsListEntry(child)) return true;
  }
  return false;
}

function convertListItem(
  li: AnyNode,
  ctx: Context,
  ordered: boolean,
  inheritedFlags: StyleFlags,
): ListEntry {
  const flags = mergeStyleFlags(inheritedFlags, styleFlags(li));
  let blocks = convertBlocks(children(li), ctx);
  if (blocks.length === 0) {
    const inline = children(li).flatMap((child) => convertInline(child, ctx));
    blocks = paragraphBlocks(inline);
  }
  blocks = applyBlockStyle(blocks, flags);
  const quillList = (attr(li, "data-list") ?? "").toLowerCase() || null;
  const task =
    ownTask(li) ??
    (quillList === "checked" ? "done" : quillList === "unchecked" ? "todo" : undefined);
  const { kind: indentKind, level: indentLevel } = liIndent(li);
  return {
    kind: "item",
    item: {
      blocks,
      task,
      value: ordered ? listInteger(attr(li, "value")) : undefined,
    },
    indentKind,
    indentLevel,
    quillList,
  };
}

function buildListBlocks(
  rawNodes: AnyNode[],
  ctx: Context,
  options: { ordered: boolean; startAttr: number | undefined; reversed: boolean },
): Block[] {
  const entries: ListEntry[] = [];
  let strayInline: Inline[] = [];
  const flushStray = () => {
    if (!strayInline.length) return;
    const blocks = paragraphBlocks(strayInline);
    strayInline = [];
    if (blocks.length) entries.push({ kind: "extra", blocks });
  };
  const collect = (nodes: AnyNode[], inheritedFlags: StyleFlags) => {
    for (const child of nodes) {
      const tag = name(child);
      if (tag === "#comment") continue;
      if (tag === "#text") {
        if (String(child.value ?? "").trim() !== "") {
          strayInline.push(...inlineFrom(child, ctx));
        }
        continue;
      }
      if (DROP_NAMES.has(tag) || hidden(child)) continue;
      if (tag === "li") {
        flushStray();
        entries.push(convertListItem(child, ctx, options.ordered, inheritedFlags));
        continue;
      }
      if (tag === "ul" || tag === "ol") {
        flushStray();
        const nested = listBlock(child, ctx);
        if (nested.length) entries.push({ kind: "sublist", blocks: nested });
        continue;
      }
      if (!isOpaqueInlineElement(child) && containsListEntry(child)) {
        flushStray();
        const nextFlags = mergeStyleFlags(inheritedFlags, combinedElementStyle(child));
        collect(children(child), nextFlags);
        continue;
      }
      if (isBlockElement(child) || (!isOpaqueInlineElement(child) && containsBlock(child))) {
        flushStray();
        const blocks = convertBlocks([child], ctx);
        if (blocks.length) entries.push({ kind: "extra", blocks });
        continue;
      }
      strayInline.push(...inlineFrom(child, ctx));
    }
  };
  collect(rawNodes, NO_STYLE_FLAGS);
  flushStray();

  const itemEntries = entries.filter((entry) => entry.kind === "item");
  const hasQuillIndent = itemEntries.some((entry) => entry.indentKind === "quill");
  const hasAriaLevel = !hasQuillIndent && itemEntries.some((entry) => entry.indentKind === "aria");
  const levelOf = (entry: Extract<ListEntry, { kind: "item" }>): number => {
    if (hasQuillIndent) return entry.indentKind === "quill" ? (entry.indentLevel ?? 0) : 0;
    if (hasAriaLevel) return entry.indentKind === "aria" ? (entry.indentLevel ?? 1) : 1;
    return 0;
  };
  const baseLevel =
    itemEntries.length > 0 && (hasQuillIndent || hasAriaLevel)
      ? Math.min(...itemEntries.map(levelOf))
      : 0;
  const topItems = itemEntries.filter((entry) => Math.max(0, levelOf(entry) - baseLevel) === 0);
  const quillBulletOverride =
    options.ordered &&
    options.startAttr === undefined &&
    !options.reversed &&
    topItems.length > 0 &&
    topItems.every(
      (entry) =>
        entry.quillList === "bullet" ||
        entry.quillList === "checked" ||
        entry.quillList === "unchecked",
    );
  const rootOrdered = quillBulletOverride ? false : options.ordered;

  const leading: Block[] = [];
  const stack: PasteList[] = [];
  const lastItem = (): ListItem | undefined => {
    const current = stack[stack.length - 1];
    return current?.items[current.items.length - 1];
  };

  for (const entry of entries) {
    if (entry.kind === "item") {
      const relDepth = Math.max(0, levelOf(entry) - baseLevel);
      if (stack.length === 0) {
        stack.push({
          kind: "list",
          ordered: rootOrdered,
          start: undefined,
          reversed: rootOrdered && options.reversed,
          items: [],
        });
      }
      const target = Math.min(relDepth, stack.length);
      while (stack.length - 1 > target) stack.pop();
      if (target > stack.length - 1) {
        const parentItem = lastItem();
        if (parentItem) {
          const childOrdered =
            entry.quillList === "bullet" ||
            entry.quillList === "checked" ||
            entry.quillList === "unchecked"
              ? false
              : entry.quillList === "ordered"
                ? true
                : rootOrdered;
          const childList: PasteList = {
            kind: "list",
            ordered: childOrdered,
            start: childOrdered ? 1 : undefined,
            reversed: false,
            items: [],
          };
          parentItem.blocks.push(childList);
          stack.push(childList);
        }
      }
      stack[stack.length - 1].items.push(entry.item);
      continue;
    }
    const parentItem = lastItem();
    if (parentItem) {
      parentItem.blocks.push(...entry.blocks);
    } else {
      leading.push(...entry.blocks);
    }
  }

  if (stack.length > 0) {
    const rootList = stack[0];
    if (rootList.ordered) {
      rootList.start = options.startAttr ?? (rootList.reversed ? rootList.items.length : 1);
    }
    leading.push(rootList);
  }
  return leading;
}

function listBlock(node: AnyNode, ctx: Context): Block[] {
  const ordered = name(node) === "ol";
  const reversed = ordered && hasAttr(node, "reversed");
  const startAttr = ordered ? listInteger(attr(node, "start")) : undefined;
  return buildListBlocks(children(node), ctx, { ordered, startAttr, reversed });
}

interface MsoListMeta {
  listId: string;
  level: number;
  ordered: boolean;
  startNumber?: number;
}

function findMsoListMarker(node: AnyNode): string {
  for (const child of children(node)) {
    const tag = name(child);
    if (tag === "#text" || tag === "#comment") continue;
    if (DROP_NAMES.has(tag) || hidden(child)) continue;
    if (isMsoListIgnore(child))
      return textContent(child)
        .replace(/\u00a0/g, " ")
        .trim();
    const nested = findMsoListMarker(child);
    if (nested) return nested;
  }
  return "";
}

function msoListMeta(node: AnyNode): MsoListMeta | null {
  const tag = name(node);
  if (tag !== "p" && tag !== "div") return null;
  if (hidden(node)) return null;
  const raw = clipboardStyleProperties(node).get("mso-list") ?? "";
  const match = /^(l\d+)\s+level(\d+)/i.exec(raw);
  if (!match) return null;
  const level = Math.max(1, Number.parseInt(match[2], 10) || 1);
  const marker = findMsoListMarker(node);
  const numeric = /^(\d+)[.)]$/.exec(marker);
  if (numeric) {
    const startNumber = Number.parseInt(numeric[1], 10);
    return {
      listId: match[1].toLowerCase(),
      level,
      ordered: true,
      startNumber: Number.isSafeInteger(startNumber) ? startNumber : undefined,
    };
  }
  const orderedAlpha = /^(?:[a-z]|[ivxlcdm]+)[.)]$/i.test(marker);
  return { listId: match[1].toLowerCase(), level, ordered: orderedAlpha };
}

function buildMsoListBlocks(nodes: AnyNode[], ctx: Context): Block[] {
  const parsed = nodes
    .map((node) => ({ node, meta: msoListMeta(node) }))
    .filter((entry): entry is { node: AnyNode; meta: MsoListMeta } => entry.meta !== null);
  if (parsed.length === 0) return [];
  const baseLevel = Math.min(...parsed.map((entry) => entry.meta.level));
  const out: Block[] = [];
  let currentRootId: string | null = null;
  let stack: PasteList[] = [];
  const flushRoot = () => {
    if (stack.length > 0) {
      out.push(stack[0]);
      stack = [];
      currentRootId = null;
    }
  };
  const itemCtx: Context = { ...ctx, skipMsoListIgnore: true };
  for (const { node, meta } of parsed) {
    const relDepth = Math.max(0, meta.level - baseLevel);
    const rawBlocks =
      name(node) === "p"
        ? paragraphBlocks(children(node).flatMap((child) => convertInline(child, itemCtx)))
        : convertBlocks(children(node), itemCtx);
    const blocks = applyBlockStyle(rawBlocks, styleFlags(node));
    const item: ListItem = { blocks };
    if (
      relDepth === 0 &&
      stack.length > 0 &&
      (meta.listId !== currentRootId || meta.ordered !== stack[0].ordered)
    ) {
      flushRoot();
    }
    if (stack.length === 0) {
      currentRootId = meta.listId;
      stack.push({
        kind: "list",
        ordered: meta.ordered,
        start: meta.ordered ? (meta.startNumber ?? 1) : undefined,
        reversed: false,
        items: [],
      });
    }
    const target = Math.min(relDepth, stack.length);
    while (stack.length - 1 > target) stack.pop();
    if (target > stack.length - 1) {
      const parentList = stack[stack.length - 1];
      const parentItem = parentList.items[parentList.items.length - 1];
      if (parentItem) {
        const childList: PasteList = {
          kind: "list",
          ordered: meta.ordered,
          start: meta.ordered ? (meta.startNumber ?? 1) : undefined,
          reversed: false,
          items: [],
        };
        parentItem.blocks.push(childList);
        stack.push(childList);
      }
    }
    stack[stack.length - 1].items.push(item);
  }
  flushRoot();
  return out;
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
    const childCtx = isPreformattedStyle(node) ? { ...ctx, preformatted: true } : ctx;
    const body = children(node).flatMap((child) => convertInline(child, childCtx));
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
    return convertBlocks(children(node), ctx);
  }
  if (tag === "dl") {
    const out: Block[] = [];
    const visitDl = (parent: AnyNode) => {
      for (const child of children(parent)) {
        const childTag = name(child);
        if (DROP_NAMES.has(childTag) || hidden(child)) continue;
        if (childTag === "div") {
          visitDl(child);
        } else if (childTag === "dt") {
          const body = trimFlow(children(child).flatMap((entry) => convertInline(entry, ctx)));
          if (body.length) {
            out.push({ kind: "paragraph", children: [{ kind: "strong", children: body }] });
          }
        } else if (childTag === "dd") {
          out.push(...convertBlocks(children(child), ctx));
        }
      }
    };
    visitDl(node);
    return out;
  }
  if ((tag === "span" || tag === "div") && /katex-display/.test(attr(node, "class") ?? "")) {
    const { tex } = annotateMath(node);
    return tex ? [{ kind: "math", tex }] : [];
  }
  if (tag === "math" && /^(?:block|display)$/i.test(attr(node, "display") ?? "")) {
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
  const childCtx = isPreformattedStyle(node) ? { ...ctx, preformatted: true } : ctx;
  return applyBlockStyle(convertBlocks(children(node), childCtx), styleFlags(node));
}

function listDataIndent(node: AnyNode): number | null {
  const tag = name(node);
  if (tag !== "ul" && tag !== "ol") return null;
  const value = listInteger(attr(node, "data-indent"));
  return value !== undefined && value >= 0 ? value : null;
}

function buildIndentedSiblingLists(nodes: AnyNode[], ctx: Context): Block[] {
  const converted = nodes
    .map((node) => ({
      indent: listDataIndent(node) ?? 0,
      blocks: listBlock(node, ctx),
    }))
    .filter((entry) => entry.blocks.length > 0);
  if (converted.length === 0) return [];
  const baseIndent = Math.min(...converted.map((entry) => entry.indent));
  const out: Block[] = [];
  const stack: PasteList[] = [];
  const flushRoot = () => {
    if (stack.length > 0) {
      out.push(stack[0]);
      stack.length = 0;
    }
  };
  for (const { indent, blocks } of converted) {
    const relDepth = Math.max(0, indent - baseIndent);
    for (const block of blocks) {
      if (block.kind !== "list") {
        flushRoot();
        out.push(block);
        continue;
      }
      if (relDepth === 0) {
        const root = stack[0];
        if (
          root &&
          root.ordered === block.ordered &&
          !root.reversed &&
          !block.reversed &&
          (block.start ?? 1) === 1
        ) {
          stack.length = 1;
          root.items.push(...block.items);
        } else {
          flushRoot();
          stack.push(block);
        }
        continue;
      }
      if (stack.length === 0) {
        stack.push(block);
        continue;
      }
      const target = Math.min(relDepth, stack.length);
      while (stack.length - 1 > target) stack.pop();
      if (target === stack.length - 1) {
        const current = stack[stack.length - 1];
        if (
          current.ordered === block.ordered &&
          !current.reversed &&
          !block.reversed &&
          (block.start ?? 1) === 1
        ) {
          current.items.push(...block.items);
        } else {
          const parentList = stack[stack.length - 2];
          const parentItem = parentList?.items[parentList.items.length - 1];
          if (parentItem) {
            parentItem.blocks.push(block);
            stack[stack.length - 1] = block;
          } else {
            flushRoot();
            stack.push(block);
          }
        }
      } else {
        const parentList = stack[stack.length - 1];
        const parentItem = parentList.items[parentList.items.length - 1];
        if (parentItem) {
          parentItem.blocks.push(block);
          stack.push(block);
        } else {
          flushRoot();
          stack.push(block);
        }
      }
    }
  }
  flushRoot();
  return out;
}

function isSkippableGap(node: AnyNode): boolean {
  const tag = name(node);
  return tag === "#comment" || (tag === "#text" && String(node.value ?? "").trim() === "");
}

function convertBlocks(nodes: AnyNode[], ctx: Context): Block[] {
  const out: Block[] = [];
  let inline: Inline[] = [];
  const flush = () => {
    const body = inline;
    inline = [];
    out.push(...paragraphBlocks(body));
  };
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const tag = name(node);
    if (tag === "#text" || tag === "#comment") {
      inline.push(...inlineFrom(node, ctx));
      continue;
    }
    if (DROP_NAMES.has(tag) || hidden(node)) continue;
    // Orphan `<li>` elements outside `<ul>`/`<ol>` (for example a partial
    // selection from a list) still form a list, along with adjacent sublists.
    if (tag === "li") {
      flush();
      const group: AnyNode[] = [node];
      let next = index + 1;
      while (next < nodes.length) {
        let probe = next;
        while (probe < nodes.length && isSkippableGap(nodes[probe])) probe += 1;
        if (probe >= nodes.length) break;
        const probeTag = name(nodes[probe]);
        if (probeTag === "li" || probeTag === "ul" || probeTag === "ol") {
          group.push(nodes[probe]);
          index = probe;
          next = probe + 1;
        } else {
          break;
        }
      }
      out.push(
        ...buildListBlocks(group, ctx, { ordered: false, startAttr: undefined, reversed: false }),
      );
      continue;
    }
    // Word and Outlook emit lists as consecutive `<p style="mso-list:...">`
    // paragraphs rather than `<ul>`/`<ol>`.
    if (msoListMeta(node) !== null) {
      flush();
      const group: AnyNode[] = [node];
      let next = index + 1;
      while (next < nodes.length) {
        let probe = next;
        while (probe < nodes.length && isSkippableGap(nodes[probe])) probe += 1;
        if (probe >= nodes.length) break;
        if (msoListMeta(nodes[probe]) !== null) {
          group.push(nodes[probe]);
          index = probe;
          next = probe + 1;
        } else {
          break;
        }
      }
      out.push(...buildMsoListBlocks(group, ctx));
      continue;
    }
    // Slack and similar editors emit nested lists as adjacent `<ul>`/`<ol>`
    // siblings carrying `data-indent="0"`, `"1"`, ...
    if (listDataIndent(node) !== null) {
      flush();
      const group: AnyNode[] = [node];
      let next = index + 1;
      while (next < nodes.length) {
        let probe = next;
        while (probe < nodes.length && isSkippableGap(nodes[probe])) probe += 1;
        if (probe >= nodes.length) break;
        if (listDataIndent(nodes[probe]) !== null) {
          group.push(nodes[probe]);
          index = probe;
          next = probe + 1;
        } else {
          break;
        }
      }
      out.push(...buildIndentedSiblingLists(group, ctx));
      continue;
    }
    if (!isBlockElement(node)) {
      if (!isOpaqueInlineElement(node) && containsBlock(node)) {
        flush();
        const childCtx = isPreformattedStyle(node) ? { ...ctx, preformatted: true } : ctx;
        let inner = applyBlockStyle(
          convertBlocks(children(node), childCtx),
          combinedElementStyle(node),
          tag === "mark",
        );
        if (tag === "a") {
          const href = clipboardUrl(attr(node, "href"), ctx.base);
          if (href) inner = applyBlockLink(inner, href, attr(node, "title") ?? undefined);
        }
        out.push(...inner);
        continue;
      }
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
