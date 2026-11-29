//! The intermediate representation shared by every paste source and destination.
//!
//! A clipboard fragment is parsed once into these plain objects, then rendered
//! into Markdown, Typst or HTML. Nothing here knows about the DOM, CodeMirror or
//! Tauri, which is what lets the whole conversion matrix run under Node.

export type Align = "left" | "center" | "right" | null;

export const MAX_PASTE_NODES = 20_000;
export class PasteComplexityError extends Error {}

export type MathSyntax = "tex" | "typst";

export type Inline =
  | { kind: "text"; value: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "strike"; children: Inline[] }
  | { kind: "mark"; children: Inline[] }
  | { kind: "code"; value: string }
  | { kind: "link"; href: string; title?: string; children: Inline[] }
  | {
      kind: "image";
      src: string;
      alt: string;
      title?: string;
      width?: number;
      height?: number;
    }
  | { kind: "math"; tex: string; display?: boolean; syntax?: MathSyntax; raw?: string }
  | { kind: "break" }
  | { kind: "sup"; children: Inline[] }
  | { kind: "sub"; children: Inline[] };

export interface ListItem {
  blocks: Block[];
  /** An explicit HTML list counter, including jumps and zero. */
  value?: number;
  /** GFM task state, when the source carried one. */
  task?: "done" | "todo";
}

export interface TableCellPlacement {
  column: number;
  colspan: number;
  rowspan: number;
  header: boolean;
  scope?: "row" | "col" | "rowgroup" | "colgroup";
  align: Align;
}

export interface TableRowLayout {
  section: "thead" | "tbody" | "tfoot";
  group: number;
  cells: TableCellPlacement[];
}

export type Block =
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "list"; ordered: boolean; start?: number; reversed?: boolean; items: ListItem[] }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "code"; language: string | null; text: string }
  | {
      kind: "table";
      align: Align[];
      header: Inline[][] | null;
      rows: Inline[][][];
      caption?: Inline[];
      /** Physical HTML cells for writers that support spans and row groups. */
      layout?: TableRowLayout[];
    }
  | { kind: "rule" }
  | { kind: "math"; tex: string; syntax?: MathSyntax; raw?: string };

export interface Fragment {
  blocks: Block[];
}

export type PasteList = Extract<Block, { kind: "list" }>;
export type PasteTable = Extract<Block, { kind: "table" }>;

export function listNumbers(list: PasteList): number[] {
  let number = list.start ?? (list.reversed ? list.items.length : 1);
  return list.items.map((item) => {
    const value = item.value ?? number;
    number = value + (list.reversed ? -1 : 1);
    return value;
  });
}

export function tableRows(table: PasteTable): Inline[][][] {
  return table.header ? [table.header, ...table.rows] : table.rows;
}

/** Plain text of an inline sequence, for titles, table cells and tests. */
export function inlineText(nodes: readonly Inline[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
      case "code":
        out += node.value;
        break;
      case "math":
        out += node.tex;
        break;
      case "break":
        out += " ";
        break;
      case "image":
        out += node.alt;
        break;
      default:
        out += inlineText(node.children);
    }
  }
  return out;
}

/** True when the fragment has to be separated from surrounding text. */
export function isBlockFragment(blocks: readonly Block[]): boolean {
  if (blocks.length !== 1) return true;
  const only = blocks[0];
  if (only.kind !== "paragraph") return true;
  // A paragraph with a hard break still reads as a paragraph, but a lone image
  // is content that should stand on its own line.
  return only.children.some((node) => node.kind === "image");
}

function hasParagraphContent(nodes: readonly Inline[]): boolean {
  return nodes.some((node) => {
    switch (node.kind) {
      case "text":
      case "code":
        return node.value.trim() !== "";
      case "math":
        return node.tex.trim() !== "";
      case "break":
        return false;
      case "image":
        // An image is content even without alt text, including inside a link.
        return true;
      default:
        return hasParagraphContent(node.children);
    }
  });
}

export function trimBlocks(blocks: Block[]): Block[] {
  return blocks.filter(
    (block) => block.kind !== "paragraph" || hasParagraphContent(block.children),
  );
}

type MarkKind = "strong" | "em" | "strike" | "mark" | "sup" | "sub";

function isMark(node: Inline): node is Extract<Inline, { kind: MarkKind }> {
  return (
    node.kind === "strong" ||
    node.kind === "em" ||
    node.kind === "strike" ||
    node.kind === "mark" ||
    node.kind === "sup" ||
    node.kind === "sub"
  );
}

function isEmphasis(node: Inline): node is Extract<Inline, { kind: "strong" | "em" | "strike" }> {
  return node.kind === "strong" || node.kind === "em" || node.kind === "strike";
}

function appendNormalized(out: Inline[], node: Inline, collapseAsciiSpace: boolean): void {
  if (node.kind === "text") {
    if (!node.value) return;
    const prev = out[out.length - 1];
    if (prev?.kind === "text") {
      if (collapseAsciiSpace && prev.value.endsWith(" ") && node.value.startsWith(" ")) {
        prev.value += node.value.slice(1);
      } else {
        prev.value += node.value;
      }
      return;
    }
    out.push({ kind: "text", value: node.value });
    return;
  }
  if (isMark(node)) {
    const prev = out[out.length - 1];
    if (prev && prev.kind === node.kind) {
      const merged = [...prev.children];
      for (const child of node.children) appendNormalized(merged, child, collapseAsciiSpace);
      prev.children = merged;
      return;
    }
  }
  out.push(node);
}

/**
 * Flatten redundant nested marks and merge adjacent identical marks (`<b>a</b><b>b</b>`
 * → `<b>ab</b>`, `<b><strong>a</strong></b>` → `<b>a</b>`).
 */
export function normalizeInline(
  nodes: readonly Inline[],
  active: ReadonlySet<MarkKind> = new Set(),
): Inline[] {
  const out: Inline[] = [];
  for (const node of nodes) {
    if (isMark(node)) {
      if (active.has(node.kind)) {
        for (const child of normalizeInline(node.children, active)) {
          appendNormalized(out, child, false);
        }
        continue;
      }
      const nextActive = new Set(active);
      nextActive.add(node.kind);
      const children = normalizeInline(node.children, nextActive);
      if (children.length === 0) continue;
      appendNormalized(out, { kind: node.kind, children }, false);
      continue;
    }
    if (node.kind === "link") {
      const children = normalizeInline(node.children, active);
      appendNormalized(out, { ...node, children }, false);
      continue;
    }
    appendNormalized(out, node, false);
  }
  return out;
}

function splitLeadingSpace(nodes: Inline[]): { lead: string; rest: Inline[] } {
  let lead = "";
  let index = 0;
  while (index < nodes.length) {
    const node = nodes[index];
    if (node.kind === "text") {
      const match = /^[\p{White_Space}]+/u.exec(node.value);
      if (!match) break;
      lead += match[0];
      const remainder = node.value.slice(match[0].length);
      if (remainder) {
        return { lead, rest: [{ kind: "text", value: remainder }, ...nodes.slice(index + 1)] };
      }
      index += 1;
      continue;
    }
    break;
  }
  return { lead, rest: nodes.slice(index) };
}

function splitTrailingSpace(nodes: Inline[]): { rest: Inline[]; trail: string } {
  let trail = "";
  let end = nodes.length;
  while (end > 0) {
    const node = nodes[end - 1];
    if (node.kind === "text") {
      const match = /[\p{White_Space}]+$/u.exec(node.value);
      if (!match) break;
      trail = match[0] + trail;
      const remainder = node.value.slice(0, node.value.length - match[0].length);
      if (remainder) {
        return { rest: [...nodes.slice(0, end - 1), { kind: "text", value: remainder }], trail };
      }
      end -= 1;
      continue;
    }
    break;
  }
  return { rest: nodes.slice(0, end), trail };
}

/**
 * Normalize inline marks and hoist leading/trailing whitespace outside emphasis
 * wrappers (`strong`, `em`, `strike`) so syntax delimiters always sit against
 * non-whitespace content while keeping NBSP/NNBSP intact.
 */
export function prepareEmphasisInline(nodes: readonly Inline[]): Inline[] {
  const hoist = (items: readonly Inline[]): Inline[] => {
    const out: Inline[] = [];
    for (const node of items) {
      if (isEmphasis(node)) {
        const inner = hoist(node.children);
        const { lead, rest: afterLead } = splitLeadingSpace(inner);
        const { rest: core, trail } = splitTrailingSpace(afterLead);
        if (lead) appendNormalized(out, { kind: "text", value: lead }, true);
        if (core.length > 0) appendNormalized(out, { kind: node.kind, children: core }, true);
        if (trail) appendNormalized(out, { kind: "text", value: trail }, true);
        continue;
      }
      if ("children" in node) {
        appendNormalized(out, { ...node, children: hoist(node.children) }, true);
        continue;
      }
      appendNormalized(out, node, true);
    }
    return out;
  };
  return normalizeInline(hoist(normalizeInline(nodes)));
}
