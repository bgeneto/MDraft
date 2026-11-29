//! Markdown into the intermediate representation.
//!
//! `marked` already owns the GFM dialect the preview uses, together with
//! MDraft's inline extensions (`==mark==`, `H~2~O`, `x^2^`) and footnotes.
//! Reusing those extensions here keeps paste aligned with the preview. Raw HTML
//! blocks and paired inline tags are parsed with the HTML reader's rules.

import { Marked } from "marked";
import { parseFragment } from "parse5";
import type { Align, Block, Inline, ListItem } from "./ir.ts";
import { inlineText, trimBlocks } from "./ir.ts";
import { analyzeMath } from "../math-delimiters.ts";
import {
  footnoteExtension,
  inlineSyntaxExtension,
  newFootnoteState,
  type InlineSyntaxOptions,
} from "../markdown-extensions.ts";
import { readHtml, readHtmlInline, htmlToText } from "./read-html.ts";

type AnyToken = any;

export interface ReadMarkdownOptions {
  /** Enable MDraft's inline syntax extensions (`==mark==`, `~sub~`, `^sup^`). */
  extensions?: InlineSyntaxOptions;
}

const DEFAULT_EXTENSIONS: InlineSyntaxOptions = {
  highlight: true,
  subscript: true,
  superscript: true,
};

function safeUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const url = value.trim();
  if (!url || /^(?:javascript|vbscript|data):/i.test(url)) return null;
  return url;
}

/** Decode HTML character references (`&copy;`, `&#xE9;`) via HTML5 rules. */
function decodeHtmlEntities(value: string): string {
  if (!value.includes("&")) return value;
  const fragment = parseFragment(value);
  const extract = (node: AnyToken): string =>
    node.nodeName === "#text"
      ? String(node.value ?? "")
      : (node.childNodes ?? []).map(extract).join("");
  return extract(fragment);
}

function textNode(value: string): Inline[] {
  const decoded = decodeHtmlEntities(value);
  return decoded ? [{ kind: "text", value: decoded }] : [];
}

const PAIRED_INLINE_TAGS: Record<
  string,
  "strong" | "em" | "strike" | "mark" | "sup" | "sub" | "code"
> = {
  b: "strong",
  strong: "strong",
  i: "em",
  em: "em",
  s: "strike",
  del: "strike",
  strike: "strike",
  mark: "mark",
  sup: "sup",
  sub: "sub",
  code: "code",
  kbd: "code",
  samp: "code",
  tt: "code",
};

function findClosingHtmlToken(tokens: AnyToken[], start: number, tag: string): number {
  const openRe = new RegExp(`^<${tag}(?:\\s[^>]*)?>$`, "i");
  const closeRe = new RegExp(`^<\\/${tag}\\s*>$`, "i");
  let depth = 1;
  for (let index = start + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "html") continue;
    const raw = String(token.text ?? "").trim();
    if (openRe.test(raw)) depth += 1;
    else if (closeRe.test(raw)) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

async function inlineFromTokens(
  tokens: AnyToken[] | undefined,
  footnoteNumbers: ReadonlyMap<string, number>,
): Promise<Inline[]> {
  if (!tokens || tokens.length === 0) return [];
  const out: Inline[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    switch (token.type) {
      case "text":
        out.push(
          ...(token.tokens
            ? await inlineFromTokens(token.tokens, footnoteNumbers)
            : textNode(String(token.text ?? ""))),
        );
        break;
      case "escape":
        out.push({ kind: "text", value: String(token.text ?? "") });
        break;
      case "strong":
        out.push({
          kind: "strong",
          children: await inlineFromTokens(token.tokens, footnoteNumbers),
        });
        break;
      case "em":
        out.push({ kind: "em", children: await inlineFromTokens(token.tokens, footnoteNumbers) });
        break;
      case "del":
        out.push({
          kind: "strike",
          children: await inlineFromTokens(token.tokens, footnoteNumbers),
        });
        break;
      case "mark":
        out.push({ kind: "mark", children: await inlineFromTokens(token.tokens, footnoteNumbers) });
        break;
      case "sub":
        out.push({ kind: "sub", children: await inlineFromTokens(token.tokens, footnoteNumbers) });
        break;
      case "sup":
        out.push({ kind: "sup", children: await inlineFromTokens(token.tokens, footnoteNumbers) });
        break;
      case "footnoteRef": {
        const number = footnoteNumbers.get(String(token.label ?? ""));
        const label = number !== undefined ? `[${number}]` : String(token.raw ?? "");
        out.push({ kind: "sup", children: [{ kind: "text", value: label }] });
        break;
      }
      case "codespan":
        out.push({ kind: "code", value: decodeHtmlEntities(String(token.text ?? "")) });
        break;
      case "br":
        out.push({ kind: "break" });
        break;
      case "link": {
        const href = safeUrl(token.href);
        const body = await inlineFromTokens(token.tokens, footnoteNumbers);
        if (href) out.push({ kind: "link", href, title: token.title ?? undefined, children: body });
        else out.push(...body);
        break;
      }
      case "image": {
        const src = safeUrl(token.href);
        const alt = decodeHtmlEntities(String(token.text ?? ""));
        if (src) {
          out.push({
            kind: "image",
            src,
            alt,
            title: token.title ?? undefined,
          });
        } else {
          out.push({ kind: "text", value: alt });
        }
        break;
      }
      case "html": {
        const raw = String(token.text ?? "").trim();
        if (/^<br\s*\/?>$/i.test(raw)) {
          out.push({ kind: "break" });
          break;
        }
        const openTag = /^<([a-z][a-z0-9-]*)(?:\s[^>]*)?>$/i.exec(raw);
        if (openTag) {
          const tag = openTag[1].toLowerCase();
          const closeIndex = findClosingHtmlToken(tokens, index, tag);
          if (closeIndex > index) {
            const inner = await inlineFromTokens(
              tokens.slice(index + 1, closeIndex),
              footnoteNumbers,
            );
            const mapped = PAIRED_INLINE_TAGS[tag];
            if (mapped === "code") {
              const value = inlineText(inner);
              if (value) out.push({ kind: "code", value });
            } else if (mapped) {
              if (inner.length > 0) out.push({ kind: mapped, children: inner });
            } else if (tag === "a") {
              const parsed = await readHtmlInline(`${raw}x</a>`);
              const anchor = parsed.find((node) => node.kind === "link");
              if (anchor && anchor.kind === "link") {
                out.push({ ...anchor, children: inner });
              } else {
                out.push(...inner);
              }
            } else {
              out.push(...inner);
            }
            index = closeIndex;
            break;
          }
        }
        if (/^<\/[a-z][a-z0-9-]*\s*>$/i.test(raw)) break;
        const parsed = await readHtmlInline(raw);
        if (parsed.length > 0) out.push(...parsed);
        else {
          const text = htmlToText(raw);
          if (text) out.push({ kind: "text", value: text });
        }
        break;
      }
      case "checkbox":
        break;
      default:
        if (Array.isArray(token.tokens)) {
          out.push(...(await inlineFromTokens(token.tokens, footnoteNumbers)));
        } else if (typeof token.text === "string") {
          out.push(...textNode(token.text));
        }
    }
  }
  return out;
}

async function listBlock(
  token: AnyToken,
  footnoteNumbers: ReadonlyMap<string, number>,
): Promise<Block> {
  const ordered = Boolean(token.ordered);
  const start = Number.parseInt(String(token.start ?? "1"), 10);
  const items: ListItem[] = [];
  for (const item of token.items ?? []) {
    const blocks: Block[] = [];
    for (const child of item.tokens ?? []) {
      if (child.type === "list") {
        blocks.push(...(await blockFromToken(child, footnoteNumbers)));
      } else if (child.type === "text" || child.type === "paragraph") {
        const inline = await inlineFromTokens(child.tokens ?? [child], footnoteNumbers);
        if (inline.length > 0) blocks.push({ kind: "paragraph", children: inline });
      } else if (child.type !== "checkbox" && child.type !== "space") {
        blocks.push(...(await blockFromToken(child, footnoteNumbers)));
      }
    }
    const task = item.task ? (item.checked ? "done" : "todo") : undefined;
    items.push({ blocks, task });
  }
  return { kind: "list", ordered, start: Number.isFinite(start) ? start : undefined, items };
}

async function tableBlock(
  token: AnyToken,
  footnoteNumbers: ReadonlyMap<string, number>,
): Promise<Block> {
  const header = await Promise.all(
    (token.header ?? []).map((cell: AnyToken) => inlineFromTokens(cell.tokens, footnoteNumbers)),
  );
  const rows = await Promise.all(
    (token.rows ?? []).map((row: AnyToken[]) =>
      Promise.all(row.map((cell: AnyToken) => inlineFromTokens(cell.tokens, footnoteNumbers))),
    ),
  );
  const align: Align[] = (token.header ?? []).map(
    (cell: AnyToken) => (cell.align ?? null) as Align,
  );
  return { kind: "table", align, header, rows };
}

async function blockFromToken(
  token: AnyToken,
  footnoteNumbers: ReadonlyMap<string, number>,
): Promise<Block[]> {
  switch (token.type) {
    case "space":
    case "def":
    case "footnoteDef":
      return [];
    case "heading":
      return [
        {
          kind: "heading",
          level: Number(token.depth ?? 1),
          children: await inlineFromTokens(token.tokens, footnoteNumbers),
        },
      ];
    case "paragraph": {
      const children = await inlineFromTokens(token.tokens, footnoteNumbers);
      if (children.length === 1 && children[0].kind === "math" && children[0].display) {
        return [{ kind: "math", tex: children[0].tex, syntax: "tex" }];
      }
      return [{ kind: "paragraph", children }];
    }
    case "text": {
      const children = await inlineFromTokens(token.tokens ?? [token], footnoteNumbers);
      return children.length > 0 ? [{ kind: "paragraph", children }] : [];
    }
    case "list":
      return [await listBlock(token, footnoteNumbers)];
    case "blockquote": {
      const blocks: Block[] = [];
      for (const child of token.tokens ?? []) {
        blocks.push(...(await blockFromToken(child, footnoteNumbers)));
      }
      return blocks.length > 0 ? [{ kind: "quote", blocks }] : [];
    }
    case "code": {
      const language =
        String(token.lang ?? "")
          .trim()
          .split(/\s+/)[0] || null;
      return [{ kind: "code", language, text: String(token.text ?? "") }];
    }
    case "table":
      return [await tableBlock(token, footnoteNumbers)];
    case "hr":
      return [{ kind: "rule" }];
    case "html":
      return readHtml(String(token.text ?? ""));
    default:
      return [];
  }
}

export async function readMarkdown(
  source: string,
  options: ReadMarkdownOptions = {},
): Promise<Block[]> {
  // Protect TeX before Markdown interprets its escapes and emphasis. The
  // namespace and restoration table belong to this read, including awaits.
  const occupiedNames = new Set(
    [...source.matchAll(/\ue000PASTEMATH(\d+):/g)].map((match) => match[1]),
  );
  let namespace = 0;
  while (occupiedNames.has(String(namespace))) namespace++;
  const marker = "\ue000PASTEMATH" + namespace + ":";
  const formulas = analyzeMath(source).math;
  let prepared = "",
    last = 0;
  for (let index = 0; index < formulas.length; index++) {
    const range = formulas[index];
    prepared += source.slice(last, range.from) + marker + index + "\ue001";
    last = range.to;
  }
  prepared += source.slice(last);

  const footnotes = newFootnoteState();
  const parser = new Marked({ gfm: true, breaks: false });
  parser.use(footnoteExtension(footnotes));
  const inlineExt = inlineSyntaxExtension(options.extensions ?? DEFAULT_EXTENSIONS);
  if (inlineExt) parser.use(inlineExt);

  const tokens = parser.lexer(prepared) as AnyToken[];
  const blocks: Block[] = [];
  for (const token of tokens) {
    blocks.push(...(await blockFromToken(token, footnotes.numbers)));
  }

  // Append cited footnote definitions so converting Markdown to another format
  // preserves their content instead of dropping it silently.
  if (footnotes.order.length > 0) {
    const items: ListItem[] = [];
    for (const label of footnotes.order) {
      const def = footnotes.defs.get(label);
      if (!def) continue;
      const bodyBlocks: Block[] = [];
      for (const child of def.tokens ?? []) {
        bodyBlocks.push(...(await blockFromToken(child, footnotes.numbers)));
      }
      if (bodyBlocks.length > 0) items.push({ blocks: bodyBlocks });
    }
    if (items.length > 0) {
      blocks.push({ kind: "list", ordered: true, start: 1, items });
    }
  }

  const pattern = new RegExp(marker + "(\\d+)\\ue001", "g");
  const restoreInline = (nodes: Inline[]): Inline[] =>
    nodes.flatMap((node): Inline[] => {
      if ("children" in node) return [{ ...node, children: restoreInline(node.children) }];
      if (node.kind !== "text") return [node];
      const restored: Inline[] = [];
      let start = 0;
      for (const match of node.value.matchAll(pattern)) {
        if (match.index > start)
          restored.push({ kind: "text", value: node.value.slice(start, match.index) });
        const range = formulas[Number(match[1])];
        restored.push({ kind: "math", tex: range.body, display: range.display, syntax: "tex" });
        start = match.index + match[0].length;
      }
      if (start < node.value.length)
        restored.push({ kind: "text", value: node.value.slice(start) });
      return restored;
    });
  const restoreBlocks = (items: Block[]): Block[] =>
    items.map((block): Block => {
      if (block.kind === "paragraph" || block.kind === "heading") {
        const children = restoreInline(block.children);
        if (
          block.kind === "paragraph" &&
          children.length === 1 &&
          children[0].kind === "math" &&
          children[0].display
        )
          return { kind: "math", tex: children[0].tex, syntax: "tex" };
        return { ...block, children };
      }
      if (block.kind === "quote") return { ...block, blocks: restoreBlocks(block.blocks) };
      if (block.kind === "list")
        return {
          ...block,
          items: block.items.map((item) => ({ ...item, blocks: restoreBlocks(item.blocks) })),
        };
      if (block.kind === "table")
        return {
          ...block,
          header: block.header?.map(restoreInline) ?? null,
          rows: block.rows.map((row) => row.map(restoreInline)),
        };
      return block;
    });
  return trimBlocks(restoreBlocks(blocks));
}
