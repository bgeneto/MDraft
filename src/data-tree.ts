//! The structured preview shared by YAML and JSON: a tree of what a data file
//! means.
//!
//! Each format has its own parser (`yaml-view.ts`, `json-view.ts`) that builds a
//! `DataView`; this module only draws one, so the two previews look and behave
//! the same. It imports no parser, so the JSON chunk never carries YAML's.
//!
//! Every row carries `data-line`/`data-line-end`, the anchors scroll sync and
//! click-to-source already use; an alias carries `data-jump-line` instead, so it
//! jumps to its anchor without breaking the scroll order. All text reaches the
//! DOM through `textContent`.

/** Rows past this are not rendered; a notice says so. */
export const DATA_ROW_CAP = 5_000;
/** Nesting past this is not rendered; a notice says so. */
export const DATA_DEPTH_CAP = 64;

export type DataScalarType = "string" | "int" | "float" | "number" | "bool" | "null";

export interface DataRow {
  /** The key, `[index]` for a list item, or null for a document root. */
  key: string | null;
  /** `map`/`seq` are YAML's names; JSON draws them as object/array. */
  kind: "map" | "seq" | "scalar" | "alias";
  /** For a scalar: how the format's own reader types it. */
  type?: DataScalarType;
  /** For a scalar: its value as text; for an alias: the anchor name. */
  value?: string;
  /** A multi-line value (a YAML block scalar), shown with its line breaks. */
  block?: boolean;
  /** For a map or list: the number of entries. */
  count?: number;
  /** `&name` on this node (YAML). */
  anchor?: string;
  /** An explicit tag such as `!!str` or `!Ref` (YAML). */
  tag?: string;
  /** A `<<` merge key (YAML). */
  merge?: boolean;
  /** How another reader would read this value differently. */
  hint?: string;
  /** 1-based source lines. */
  line: number;
  lineEnd: number;
  /** Source offsets of the key and of a scalar or alias value, for word sync. */
  keyRange?: readonly [number, number];
  valueRange?: readonly [number, number];
  children?: DataRow[];
}

export interface DataProblem {
  /** `info` is for what is legal for MDraft but not for a strict reader. */
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
  /** Source offsets, for the editor's diagnostics. */
  from: number;
  to: number;
}

export interface DataDocumentView {
  root: DataRow | null;
  problems: DataProblem[];
}

export interface DataView {
  documents: DataDocumentView[];
  /** Rows or depth past the caps were left out. */
  truncated: boolean;
}

export interface DataTreeLabels {
  map: string;
  seq: string;
  /** Shown when the file holds no value at all. */
  emptyFile: string;
}

/** Offset → 1-based line and column, by binary search over line starts. */
export function lineIndex(source: string): {
  line: (offset: number) => number;
  position: (offset: number) => { line: number; column: number };
} {
  const starts = [0];
  for (let index = 0; index < source.length; index++) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  const position = (offset: number) => {
    const at = Math.max(0, Math.min(offset, source.length));
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= at) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: at - starts[low] + 1 };
  };
  return { line: (offset) => position(offset).line, position };
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

type Doc = Pick<Document, "createElement">;

/** A source range per `[data-b]` element, in `data-b` order (see source-map.ts). */
export interface DataBlock {
  src0: number;
  src1: number;
}

/**
 * Mark `element` as the rendering of `range`, so word sync finds its words in
 * that stretch of the source. Badges, counts and hints are never marked: they
 * are not source text.
 */
function mapTo(
  element: HTMLElement,
  range: readonly [number, number] | undefined,
  blocks: DataBlock[],
): HTMLElement {
  if (range && range[1] > range[0]) {
    element.dataset.b = String(blocks.length);
    blocks.push({ src0: range[0], src1: range[1] });
  }
  return element;
}

function span(document: Doc, className: string, text: string): HTMLSpanElement {
  const element = document.createElement("span");
  element.className = className;
  element.textContent = text;
  return element;
}

function anchorLines(element: HTMLElement, row: { line: number; lineEnd: number }): void {
  element.dataset.line = String(row.line);
  element.dataset.lineEnd = String(row.lineEnd);
}

function rowHeader(
  document: Doc,
  row: DataRow,
  anchors: Map<string, DataRow>,
  labels: DataTreeLabels,
  blocks: DataBlock[],
): HTMLElement[] {
  const parts: HTMLElement[] = [];
  if (row.key !== null)
    parts.push(mapTo(span(document, "tree-key", row.key), row.keyRange, blocks));
  if (row.merge) parts.push(span(document, "tree-badge tree-badge-merge", "merge"));
  if (row.anchor) parts.push(span(document, "tree-anchor", `&${row.anchor}`));
  if (row.tag) parts.push(span(document, "tree-badge tree-badge-tag", row.tag));
  if (row.kind === "map" || row.kind === "seq") {
    const label = row.kind === "map" ? labels.map : labels.seq;
    parts.push(span(document, "tree-badge", `${label} · ${row.count ?? 0}`));
  } else if (row.kind === "alias") {
    const alias = mapTo(
      span(document, "tree-alias", `*${row.value ?? ""}`),
      row.valueRange,
      blocks,
    );
    const target = row.value ? anchors.get(row.value) : undefined;
    if (target) {
      // A click on the alias lands on the anchor (see the preview's mousedown).
      alias.dataset.jumpLine = String(target.line);
      alias.title = `Alias of &${row.value}, line ${target.line}`;
    }
    parts.push(alias, span(document, "tree-badge", "alias"));
  } else {
    const type = row.type ?? "string";
    parts.push(
      mapTo(
        span(document, `tree-value tree-${type}${row.block ? " tree-block" : ""}`, row.value ?? ""),
        row.valueRange,
        blocks,
      ),
      span(document, `tree-badge tree-badge-${type}`, type),
    );
  }
  if (row.hint) parts.push(span(document, "tree-badge tree-badge-hint", row.hint));
  return parts;
}

function renderRow(
  document: Doc,
  row: DataRow,
  anchors: Map<string, DataRow>,
  labels: DataTreeLabels,
  blocks: DataBlock[],
): HTMLElement {
  if (row.anchor) anchors.set(row.anchor, row);
  if (row.children) {
    const details = document.createElement("details");
    details.className = "tree-node";
    details.open = true;
    anchorLines(details, row);
    const summary = document.createElement("summary");
    summary.className = "tree-row";
    summary.append(...rowHeader(document, row, anchors, labels, blocks));
    details.append(summary);
    const children = document.createElement("div");
    children.className = "tree-children";
    for (const child of row.children) {
      children.append(renderRow(document, child, anchors, labels, blocks));
    }
    details.append(children);
    return details;
  }
  const element = document.createElement("div");
  element.className = "tree-row tree-leaf";
  anchorLines(element, row);
  element.append(...rowHeader(document, row, anchors, labels, blocks));
  return element;
}

function problemRow(document: Doc, problem: DataProblem): HTMLElement {
  const item = document.createElement("div");
  item.className = `tree-problem tree-problem-${problem.severity}`;
  item.dataset.line = String(problem.line);
  item.dataset.lineEnd = String(problem.line);
  item.setAttribute("role", problem.severity === "error" ? "alert" : "note");
  item.append(
    span(document, "tree-problem-where", `Line ${problem.line}, column ${problem.column}`),
    span(document, "tree-problem-message", problem.message),
  );
  return item;
}

/** What a render hands to the preview: line anchors and word-sync blocks. */
export interface DataRender {
  linesMapped: boolean;
  blocks: DataBlock[];
}

/**
 * Draw `view` into `host`, replacing what it held. `notes` are lines shown above
 * the first document (JSON uses one to summarise its JSONC tolerance instead of
 * listing every comment).
 */
export function renderDataViewInto(
  host: HTMLElement,
  view: DataView,
  labels: DataTreeLabels,
  options: {
    className: string;
    notes?: readonly DataProblem[];
    listedProblems?: (p: DataProblem) => boolean;
  } = {
    className: "",
  },
): DataRender {
  const document = host.ownerDocument;
  const blocks: DataBlock[] = [];
  const root = document.createElement("div");
  root.className = `tree-preview ${options.className}`.trim();
  for (const note of options.notes ?? []) root.append(problemRow(document, note));
  const listed = options.listedProblems ?? (() => true);
  const many = view.documents.length > 1;
  view.documents.forEach((entry, index) => {
    const section = document.createElement("section");
    section.className = "tree-document";
    if (many) {
      const heading = document.createElement("div");
      heading.className = "tree-document-title";
      heading.textContent = `Document ${index + 1} of ${view.documents.length}`;
      if (entry.root) anchorLines(heading, entry.root);
      section.append(heading);
    }
    const problems = entry.problems.filter(listed);
    for (const problem of problems) section.append(problemRow(document, problem));
    if (entry.root) section.append(renderRow(document, entry.root, new Map(), labels, blocks));
    else if (problems.length === 0) section.append(span(document, "tree-empty", "Empty document"));
    root.append(section);
  });
  if (view.documents.length === 0) root.append(span(document, "tree-empty", labels.emptyFile));
  if (view.truncated) {
    const notice = document.createElement("div");
    notice.className = "tree-truncated";
    notice.textContent = `Only the first ${DATA_ROW_CAP.toLocaleString()} values (or ${DATA_DEPTH_CAP} levels) are shown.`;
    root.append(notice);
  }
  host.replaceChildren(root);
  return { linesMapped: host.querySelectorAll("[data-line]").length >= 2, blocks };
}
