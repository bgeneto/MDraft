//! The plain-text preview: the file's own lines, unchanged.
//!
//! A `.txt` promises no markup, so nothing here parses the text. Every block
//! is built with `textContent`, which is also why nothing in the file can
//! become an element or a script. The blocks carry `data-line`/`data-line-end`
//! and `data-b`, the same contract the Markdown and AsciiDoc previews give the
//! scroll sync, click-to-source and word map.

import type { BlockRange } from "./source-map.ts";

/**
 * The most lines one block holds. A block is a paragraph and the blank lines
 * after it; a long run without blank lines is cut here so a 100 000-line file
 * still becomes about 2 000 elements, and scroll sync keeps a fine grain.
 */
export const PLAINTEXT_BLOCK_LINES = 64;

export interface PlaintextBlock {
  /** 1-based first line. */
  line: number;
  /** 1-based last line. */
  lineEnd: number;
  /** Source offsets, the second exclusive and past the block's last newline. */
  src0: number;
  src1: number;
  /** The text shown: the block's lines, without its final newline. */
  text: string;
}

/** Split `source` into preview blocks. Pure, so the app-free suite can test it. */
export function plaintextBlocks(source: string): PlaintextBlock[] {
  if (source.length === 0) return [];
  const starts: number[] = [0];
  for (let index = 0; index < source.length; index++) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  // A final newline ends the last line; it does not start an empty one.
  if (starts[starts.length - 1] === source.length) starts.pop();
  const lineCount = starts.length;
  const lineText = (index: number): string =>
    source.slice(starts[index], index + 1 < lineCount ? starts[index + 1] - 1 : source.length);
  const blank = (index: number): boolean => lineText(index).trim().length === 0;

  const blocks: PlaintextBlock[] = [];
  let first = 0;
  for (let index = 0; index < lineCount; index++) {
    const size = index - first + 1;
    const last = index === lineCount - 1;
    // Close after the blank lines that follow a paragraph, or at the cap.
    const paragraphEnds = blank(index) && !last && !blank(index + 1);
    if (!last && !paragraphEnds && size < PLAINTEXT_BLOCK_LINES) continue;
    const src0 = starts[first];
    const src1 = last ? source.length : starts[index + 1];
    let text = source.slice(src0, src1);
    if (text.endsWith("\n")) text = text.slice(0, -1);
    blocks.push({ line: first + 1, lineEnd: index + 1, src0, src1, text });
    first = index + 1;
  }
  return blocks;
}

/** The preview's plain-text rule, for a printed article outside the app stylesheet. */
export const PLAINTEXT_PRINT_CSS =
  ".plaintext-preview .plaintext-block { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }";

/** Render `source` into `host`, replacing what it held. */
export function renderPlaintextInto(
  host: HTMLElement,
  source: string,
): { linesMapped: boolean; blocks: BlockRange[] } {
  const document = host.ownerDocument;
  const root = document.createElement("div");
  root.className = "plaintext-preview";
  const ranges: BlockRange[] = [];
  for (const block of plaintextBlocks(source)) {
    const element = document.createElement("div");
    element.className = "plaintext-block";
    element.dataset.line = String(block.line);
    element.dataset.lineEnd = String(block.lineEnd);
    element.dataset.b = String(ranges.length);
    // A block's final newline draws no line under `pre-wrap`, so a block that
    // ends in a blank line (or is one) gets one more: the blank line shows.
    element.textContent =
      block.text.length === 0 || block.text.endsWith("\n") ? `${block.text}\n` : block.text;
    root.append(element);
    ranges.push({ src0: block.src0, src1: block.src1 });
  }
  host.replaceChildren(root);
  return { linesMapped: ranges.length >= 2, blocks: ranges };
}
