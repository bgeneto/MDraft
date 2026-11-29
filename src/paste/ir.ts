//! The intermediate representation shared by every paste source and destination.
//!
//! A clipboard fragment is parsed once into these plain objects, then rendered
//! into Markdown, Typst or HTML. Nothing here knows about the DOM, CodeMirror or
//! Tauri, which is what lets the whole conversion matrix run under Node.

export type Align = "left" | "center" | "right" | null;

export const MAX_PASTE_NODES = 20_000;
export class PasteComplexityError extends Error {}

export type Inline =
  | { kind: "text"; value: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "strike"; children: Inline[] }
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
  | { kind: "math"; tex: string; display?: boolean }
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
  | { kind: "math"; tex: string };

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
