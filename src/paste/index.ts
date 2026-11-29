//! Paste orchestration.
//!
//! The caller resolves the destination and reads the clipboard synchronously;
//! this module chooses a representation, parses it, resolves images, renders the
//! destination's syntax and reports what it did. A conversion failure returns the
//! plain text, never nothing.

import type { DocumentLanguage } from "../api.ts";
import { chooseSource, type ClipboardPayload, type SourceFormat } from "./detect.ts";
import type { Block, Inline } from "./ir.ts";
import {
  inlineText,
  isBlockFragment,
  MAX_PASTE_NODES,
  PasteComplexityError,
  tableRows,
  trimBlocks,
} from "./ir.ts";
import { readHtml } from "./read-html.ts";
import { readMarkdown } from "./read-markdown.ts";
import { readTypst } from "./read-typst.ts";
import { readAsciidoc } from "./read-asciidoc.ts";
import { readLatex } from "./read-latex.ts";
import { renderMarkdown } from "./render-markdown.ts";
import { renderTypst } from "./render-typst.ts";
import { renderAsciidoc } from "./render-asciidoc.ts";
import { detectLatexPackages, renderLatex } from "./render-latex.ts";
import { escapeHtml, renderHtmlFragment } from "./render-html.ts";
import { clipboardPlainText, sanitizeHtmlFragment } from "./html-fragment.ts";
import { escapeMarkdownCurrency } from "../math-delimiters.ts";

export interface ImageRequest {
  src: string;
  alt: string;
}

export interface ResolvedImage {
  src: string;
  alt: string;
}

export type ImageResolver = (
  image: ImageRequest,
  /** Add a notice the reader should see, e.g. why an address was kept. */
  report: (note: string) => void,
) => Promise<ResolvedImage | null>;

export interface PasteOptions {
  /** Resolve a data/local/remote image to a document-relative path. */
  resolveImage?: ImageResolver;
  /** Remote images resolved per paste. */
  maxRemote?: number;
  /** Total images resolved per paste. */
  maxImages?: number;
  /** Characters immediately surrounding an inline insertion in the editor. */
  context?: { before?: string; after?: string };
  /** Destination document text, used e.g. to inspect loaded LaTeX packages. */
  documentText?: string;
}

export interface PasteResult {
  text: string;
  /** True when the fragment must be separated from the surrounding paragraph. */
  block: boolean;
  source: SourceFormat;
  converted: boolean;
  notices: string[];
}

const MAX_HTML = 2_000_000;
const MAX_TEXT = 1_000_000;
const TOO_COMPLEX = "The pasted fragment was too complex to convert; pasted it as plain text.";

function isRemote(src: string): boolean {
  return /^https?:/i.test(src);
}

function collectImages(blocks: readonly Block[], out: Inline[] = []): Inline[] {
  const inline = (nodes: readonly Inline[]) => {
    for (const node of nodes) {
      if (node.kind === "image") out.push(node);
      else if ("children" in node) inline(node.children);
    }
  };
  for (const block of blocks) {
    switch (block.kind) {
      case "paragraph":
      case "heading":
        inline(block.children);
        break;
      case "list":
        for (const item of block.items) collectImages(item.blocks, out);
        break;
      case "quote":
        collectImages(block.blocks, out);
        break;
      case "table":
        if (block.caption) inline(block.caption);
        if (block.header) for (const cell of block.header) inline(cell);
        for (const row of block.rows) for (const cell of row) inline(cell);
        break;
      default:
        break;
    }
  }
  return out;
}

function exceedsNodeLimit(blocks: readonly Block[]): boolean {
  let remaining = MAX_PASTE_NODES;
  const pending: Array<Block | Inline> = [];
  const enqueue = (nodes: readonly (Block | Inline)[], containers = 0): boolean => {
    remaining -= nodes.length + containers;
    if (remaining < 0) return false;
    pending.push(...nodes);
    return true;
  };
  const enqueueRow = (row: readonly Inline[][]): boolean => {
    // Count rows and cells even when the cells contain no inline nodes.
    remaining -= 1 + row.length;
    return remaining >= 0 && row.every((cell) => enqueue(cell));
  };

  if (!enqueue(blocks)) return true;
  for (let node = pending.pop(); node; node = pending.pop()) {
    if ("children" in node && !enqueue(node.children)) return true;
    if (node.kind === "quote" && !enqueue(node.blocks)) return true;
    if (node.kind === "list" && !node.items.every((item) => enqueue(item.blocks, 1))) return true;
    if (node.kind === "table") {
      if (node.caption && !enqueue(node.caption)) return true;
      if (node.header && !enqueueRow(node.header)) return true;
      if (!node.rows.every(enqueueRow)) return true;
    }
  }
  return false;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function resolveImages(
  blocks: Block[],
  options: PasteOptions,
  notices: string[],
): Promise<void> {
  if (!options.resolveImage) return;
  const images = collectImages(blocks);
  if (images.length === 0) return;
  const resolver = options.resolveImage;
  const maxImages = options.maxImages ?? 20;
  const maxRemote = options.maxRemote ?? 8;
  let remote = 0;
  let skipped = 0;
  const candidates: Inline[] = [];
  for (const image of images) {
    if (image.kind !== "image") continue;
    if (isRemote(image.src)) {
      remote += 1;
      if (remote > maxRemote) {
        skipped += 1;
        continue;
      }
    }
    if (candidates.length >= maxImages) {
      skipped += 1;
      continue;
    }
    candidates.push(image);
  }
  if (skipped > 0)
    notices.push(`${skipped} image${skipped === 1 ? "" : "s"} kept the original address.`);
  const failures: string[] = [];
  await mapLimit(candidates, 4, async (image) => {
    if (image.kind !== "image") return;
    try {
      const resolved = await resolver({ src: image.src, alt: image.alt }, (note) =>
        notices.push(note),
      );
      if (resolved) {
        image.src = resolved.src;
        image.alt = resolved.alt;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[paste] image ${image.src} could not be saved: ${message}`);
      failures.push(message);
    }
  });
  if (failures.length === 1) {
    notices.push(`An image could not be saved: ${failures[0]}`);
  } else if (failures.length > 1) {
    notices.push(`${failures.length} images could not be saved. The first: ${failures[0]}`);
  }
}

function plainBlock(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    trimmed.includes("\n\n") ||
    /^(?:#{1,6}\s|={1,6}\s|```|~~~|>\s|[-+]\s|\d+[.)]\s|\|)/m.test(trimmed) ||
    /^(?:image::|include::|:[\w-]+:|\[.*\]$|\|===)/m.test(trimmed)
  );
}

function usableText(text: string | null): string {
  return text?.trim() ? text : "";
}

async function fallbackText(
  payload: ClipboardPayload,
  destination: DocumentLanguage,
): Promise<string> {
  let text = usableText(payload.text);
  if (!text && payload.html) {
    try {
      text = await clipboardPlainText(payload.html);
    } catch {
      // A malformed or excessively nested fragment can still have a text flavour.
    }
  }
  text ||= usableText(payload.markdown);
  return destination === "html" ? escapeHtml(text) : text;
}

function sourceText(payload: ClipboardPayload, source: SourceFormat): string {
  if (source === "html") return payload.html ?? "";
  if (source === "markdown") return payload.markdown ?? payload.text ?? "";
  return payload.text ?? "";
}
/** Text pasted as literal characters, escaped the way `destination` needs. */
function literalFor(destination: DocumentLanguage, text: string): string {
  const blocks: Block[] = [{ kind: "paragraph", children: [{ kind: "text", value: text }] }];
  if (destination === "markdown") return renderMarkdown(blocks);
  if (destination === "typst") return renderTypst(blocks);
  if (destination === "asciidoc") return renderAsciidoc(blocks);
  // A converted fragment's literal fallback still needs LaTeX syntax instead
  // of falling through to `renderHtmlFragment`.
  if (destination === "latex") return renderLatex(blocks);
  return renderHtmlFragment(blocks);
}

/**
 * Convert a clipboard payload for `destination`.
 *
 * A failed conversion can fall back to usable text from the clipboard.
 */
export async function planPaste(
  payload: ClipboardPayload,
  destination: DocumentLanguage,
  options: PasteOptions = {},
): Promise<PasteResult | null> {
  const choice = chooseSource(payload, destination);
  const source = choice.source;
  const notices: string[] = [];
  // A source read from the text is the text; an HTML representation (from a
  // rendered copy) is the other flavour. Converting the wrong one is how a
  // snippet's spaces and structure get lost.
  const original = choice.fromText ? (payload.text ?? "") : sourceText(payload, source);
  if (!payload.html && !payload.markdown && !payload.text) return null;

  if (destination === "markdown" && (source === "markdown" || source === "plain")) {
    const raw = choice.native ? (payload.text ?? "") : original;
    if (raw.length > MAX_TEXT) {
      return {
        text: raw,
        block: false,
        source,
        converted: false,
        notices: ["The clipboard was too large to convert; pasted it as plain text."],
      };
    }
    const text = escapeMarkdownCurrency(raw);
    return { text, block: false, source, converted: text !== raw, notices };
  }

  // CodeMirror will insert the text flavour, untouched: the clipboard is
  // already written in the destination's syntax, or it is plain text.
  if (choice.native) {
    const text = payload.text ?? "";
    return {
      text,
      block: plainBlock(text),
      source,
      converted: false,
      notices,
    };
  }

  // The clipboard already carries the destination syntax. Do not round-trip it.
  if (source === destination && source !== "html") {
    return {
      text: original,
      block: plainBlock(original),
      source,
      converted: false,
      notices,
    };
  }

  const raw = original;
  const tooLarge = source === "html" ? raw.length > MAX_HTML : raw.length > MAX_TEXT;
  if (tooLarge) {
    notices.push("The clipboard was too large to convert; pasted it as plain text.");
    return {
      text: await fallbackText(payload, destination),
      block: false,
      source,
      converted: false,
      notices,
    };
  }

  try {
    if (source === "html" && destination === "html") {
      const html = await sanitizeHtmlFragment(raw);
      if (!html) {
        // Use a separate clipboard flavour. Extracting text from the original
        // HTML here could restore content the sanitizer deliberately discarded.
        const alternate = usableText(payload.text) || usableText(payload.markdown);
        if (alternate) notices.push("The clipboard had no usable HTML; pasted it as plain text.");
        return { text: escapeHtml(alternate), block: false, source, converted: false, notices };
      }
      return {
        text: html,
        block: /<(?:p|div|h[1-6]|ul|ol|li|table|thead|tbody|tr|blockquote|pre|hr|figure)\b/i.test(
          html,
        ),
        source,
        converted: true,
        notices,
      };
    }

    let blocks: Block[];
    if (source === "html") blocks = await readHtml(raw);
    else if (source === "markdown") blocks = await readMarkdown(raw);
    else if (source === "asciidoc") blocks = await readAsciidoc(raw);
    else if (source === "latex") blocks = readLatex(raw);
    else blocks = await readTypst(raw);

    if (exceedsNodeLimit(blocks)) {
      notices.push(TOO_COMPLEX);
      return {
        text: await fallbackText(payload, destination),
        block: false,
        source,
        converted: false,
        notices,
      };
    }

    await resolveImages(blocks, options, notices);
    blocks = trimBlocks(blocks);

    const reported = new Set<string>();
    const reportOnce = (note: string) => {
      if (!reported.has(note)) {
        reported.add(note);
        notices.push(note);
      }
    };

    let text: string;
    if (destination === "markdown") {
      text = renderMarkdown(blocks, { context: options.context });
    } else if (destination === "typst") {
      text = renderTypst(blocks, { report: reportOnce });
    } else if (destination === "asciidoc") {
      text = renderAsciidoc(blocks);
    } else if (destination === "latex") {
      const packages = options.documentText ? detectLatexPackages(options.documentText) : undefined;
      text = renderLatex(blocks, {
        packages,
        report: reportOnce,
      });
    } else {
      text = renderHtmlFragment(blocks);
    }

    if (!text.trim()) {
      // The reader keeps nothing of `<link>`, `<meta>` or a `<style>` block.
      // The characters are still what the user copied, so paste them as
      // literal text for this destination: a bare `<link>` is a label in
      // Typst and would vanish unescaped.
      const fallback =
        choice.fromText && payload.text
          ? literalFor(destination, payload.text)
          : await fallbackText(payload, destination);
      if (!fallback.trim()) return null;
      return { text: fallback, block: plainBlock(fallback), source, converted: false, notices };
    }
    return {
      text,
      block: isBlockFragment(blocks),
      source,
      converted: true,
      notices,
    };
  } catch (error) {
    if (error instanceof PasteComplexityError) {
      notices.push(TOO_COMPLEX);
    } else {
      console.warn(`[paste] conversion failed: ${String(error)}`);
      notices.push("The clipboard could not be converted; pasted it as plain text.");
    }
    return {
      text: await fallbackText(payload, destination),
      block: false,
      source,
      converted: false,
      notices,
    };
  }
}

/** Used by the fallback path and by tests that need the visible text. */
export function visibleText(blocks: readonly Block[]): string {
  return blocks
    .map((block) => {
      if (block.kind === "paragraph" || block.kind === "heading") return inlineText(block.children);
      if (block.kind === "quote") return visibleText(block.blocks);
      if (block.kind === "list")
        return block.items.map((item) => visibleText(item.blocks)).join("\n");
      if (block.kind === "code") return block.text;
      if (block.kind === "table") {
        const title = block.caption ? [inlineText(block.caption)] : [];
        return [
          ...title,
          ...tableRows(block).map((row) => row.map((cell) => inlineText(cell)).join(" ")),
        ].join("\n");
      }
      return "";
    })
    .join("\n");
}
