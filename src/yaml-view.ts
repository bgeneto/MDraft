//! The YAML preview: what the file means, as a tree.
//!
//! The editor already shows the source, so the preview answers the question the
//! source does not: how a YAML 1.2 reader types each value, where an anchor is
//! reused, and what a YAML 1.1 reader (PyYAML, older Ruby) would read instead.
//!
//! The tree is built from the `yaml` package's AST, never from `toJS()`: aliases
//! stay references (an alias bomb cannot expand), and every node keeps its
//! source range, which becomes the `data-line` anchor scroll sync and
//! click-to-source already use. All text reaches the DOM through `textContent`.
//!
//! This module is loaded on first use (`main.ts` and the editor's lint source
//! import it dynamically), so the parser costs nothing until a YAML file opens.

import {
  Alias,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseAllDocuments,
  Scalar,
  type Node as YamlNode,
} from "yaml";

/** Rows past this are not rendered; a notice says so. */
export const YAML_ROW_CAP = 5_000;
/** Nesting past this is not rendered; a notice says so. */
export const YAML_DEPTH_CAP = 64;

export type YamlScalarType = "string" | "int" | "float" | "bool" | "null";

export interface YamlRow {
  /** The map key, `[index]` for a list item, or null for a document root. */
  key: string | null;
  kind: "map" | "seq" | "scalar" | "alias";
  /** For a scalar: how a YAML 1.2 reader types it. */
  type?: YamlScalarType;
  /** For a scalar: its value as text; for an alias: the anchor name. */
  value?: string;
  /** A block scalar (`|` or `>`), shown with its line breaks. */
  block?: boolean;
  /** For a map or list: the number of entries. */
  count?: number;
  /** `&name` on this node. */
  anchor?: string;
  /** An explicit tag such as `!!str` or `!Ref`. */
  tag?: string;
  /** A `<<` merge key. */
  merge?: boolean;
  /** How a YAML 1.1 reader would read this plain scalar differently. */
  hint?: string;
  /** 1-based source lines. */
  line: number;
  lineEnd: number;
  children?: YamlRow[];
}

export interface YamlProblem {
  severity: "error" | "warning";
  message: string;
  line: number;
  column: number;
  /** Source offsets, for the editor's diagnostics. */
  from: number;
  to: number;
}

export interface YamlDocumentView {
  root: YamlRow | null;
  problems: YamlProblem[];
}

export interface YamlView {
  documents: YamlDocumentView[];
  /** Rows or depth past the caps were left out. */
  truncated: boolean;
}

/** The first line of a parser message: the rest is a code frame the editor already shows. */
function firstLine(message: string): string {
  return message.split(/\r?\n/, 1)[0].trim();
}

const YAML11_BOOLEAN = /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF)$/;
const YAML11_TRUE = /^(?:y|Y|yes|Yes|YES|on|On|ON)$/;
const YAML11_OCTAL = /^[-+]?0[0-7_]+$/;
const YAML11_SEXAGESIMAL = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/;
const YAML11_TIMESTAMP =
  /^\d{4}-\d{1,2}-\d{1,2}(?:(?:[Tt]|[ \t]+)\d{1,2}:\d\d:\d\d(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d{1,2}(?::\d\d)?))?)?$/;

/**
 * How a YAML 1.1 reader would type this plain scalar, when that differs from
 * YAML 1.2. Quoted scalars are strings in both, so only plain ones are asked.
 */
export function yaml11Hint(source: string, type: YamlScalarType): string | undefined {
  if (type === "string" && YAML11_BOOLEAN.test(source)) {
    return `YAML 1.1 reads this as boolean ${YAML11_TRUE.test(source)}`;
  }
  if (type === "int" && YAML11_OCTAL.test(source) && /[0-7]/.test(source.replace(/^[-+]?0/, ""))) {
    const sign = source.startsWith("-") ? -1 : 1;
    const digits = source.replace(/^[-+]?0/, "").replace(/_/g, "");
    return `YAML 1.1 reads this as octal: ${sign * Number.parseInt(digits, 8)}`;
  }
  if (type === "string" && YAML11_SEXAGESIMAL.test(source)) {
    const sign = source.startsWith("-") ? -1 : 1;
    const parts = source.replace(/^[-+]/, "").replace(/_/g, "").split(":");
    const value = parts.reduce((total, part) => total * 60 + Number(part), 0);
    return `YAML 1.1 reads this as the number ${sign * value}`;
  }
  if (type === "string" && YAML11_TIMESTAMP.test(source)) {
    return "YAML 1.1 reads this as a timestamp";
  }
  return undefined;
}

function scalarType(value: unknown, source: string): YamlScalarType {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "bigint") return "int";
  if (typeof value === "number") {
    return Number.isInteger(value) && !/[.eE]|inf|nan/i.test(source) ? "int" : "float";
  }
  return "string";
}

function scalarText(value: unknown): string {
  if (value === null || value === undefined) return "null";
  return String(value);
}

/** Build the tree for `source`. Pure apart from the parser, so Node can test it. */
export function buildYamlView(source: string): YamlView {
  const lineCounter = new LineCounter();
  const parsed = parseAllDocuments(source, {
    lineCounter,
    prettyErrors: false,
  });
  const lineAt = (offset: number): number =>
    Math.max(1, lineCounter.linePos(Math.max(0, Math.min(offset, source.length))).line);
  const position = (offset: number): { line: number; column: number } => {
    const pos = lineCounter.linePos(Math.max(0, Math.min(offset, source.length)));
    return { line: Math.max(1, pos.line), column: Math.max(1, pos.col) };
  };

  let rows = 0;
  let truncated = false;

  const linesOf = (node: YamlNode | null | undefined, fallback: number): [number, number] => {
    const range = node?.range;
    if (!range) return [fallback, fallback];
    const start = lineAt(range[0]);
    // range[1] is the end of the value itself, before trailing comments; the
    // last character of the value sits one offset earlier.
    const end = lineAt(Math.max(range[0], range[1] - 1));
    return [start, Math.max(start, end)];
  };

  const visit = (
    node: YamlNode | null | undefined,
    key: string | null,
    depth: number,
    keyNode?: YamlNode | null,
  ): YamlRow | null => {
    if (rows >= YAML_ROW_CAP || depth > YAML_DEPTH_CAP) {
      truncated = true;
      return null;
    }
    rows++;
    const [valueLine, valueEnd] = linesOf(node, keyNode ? linesOf(keyNode, 1)[0] : 1);
    const line = keyNode ? linesOf(keyNode, valueLine)[0] : valueLine;
    const row: YamlRow = { key, kind: "scalar", line, lineEnd: Math.max(line, valueEnd) };
    if (key === "<<") row.merge = true;
    if (!node) {
      row.type = "null";
      row.value = "null";
      return row;
    }
    if ("anchor" in node && typeof node.anchor === "string" && node.anchor)
      row.anchor = node.anchor;
    if ("tag" in node && typeof node.tag === "string" && node.tag) row.tag = node.tag;

    if (isAlias(node)) {
      row.kind = "alias";
      row.value = (node as Alias).source;
      return row;
    }
    if (isScalar(node)) {
      const scalar = node as Scalar;
      const text = scalar.source ?? scalarText(scalar.value);
      const type = scalarType(scalar.value, String(text));
      row.type = type;
      row.value = scalarText(scalar.value);
      row.block = scalar.type === Scalar.BLOCK_LITERAL || scalar.type === Scalar.BLOCK_FOLDED;
      if (scalar.type === Scalar.PLAIN && !row.tag) {
        const hint = yaml11Hint(String(text), type);
        if (hint) row.hint = hint;
      }
      return row;
    }
    if (isMap(node)) {
      row.kind = "map";
      row.count = node.items.length;
      row.children = [];
      for (const item of node.items) {
        if (!isPair(item)) continue;
        const keyValue = isScalar(item.key)
          ? scalarText((item.key as Scalar).value)
          : isAlias(item.key)
            ? `*${(item.key as Alias).source}`
            : item.key === null
              ? "null"
              : "[complex key]";
        const child = visit(
          item.value as YamlNode | null,
          keyValue,
          depth + 1,
          item.key as YamlNode,
        );
        if (child) row.children.push(child);
        else break;
      }
      return row;
    }
    if (isSeq(node)) {
      row.kind = "seq";
      row.count = node.items.length;
      row.children = [];
      node.items.forEach((item, index) => {
        if (truncated) return;
        const child = visit(item as YamlNode | null, `[${index}]`, depth + 1);
        if (child) row.children?.push(child);
      });
      return row;
    }
    row.type = "string";
    row.value = String(node);
    return row;
  };

  const documents: YamlDocumentView[] = [];
  for (const document of Array.isArray(parsed) ? parsed : []) {
    const problems: YamlProblem[] = [
      ...document.errors.map((error) => ({ error, severity: "error" as const })),
      ...document.warnings.map((error) => ({ error, severity: "warning" as const })),
    ].map(({ error, severity }) => {
      const from = Math.max(0, Math.min(error.pos[0], source.length));
      const to = Math.max(from, Math.min(error.pos[1], source.length));
      return { severity, message: firstLine(error.message), ...position(from), from, to };
    });
    const root = document.contents ? visit(document.contents as YamlNode, null, 0) : null;
    documents.push({ root, problems });
  }
  return { documents, truncated };
}

/** The diagnostics the editor shows in its gutter. */
export function yamlProblems(source: string): YamlProblem[] {
  return buildYamlView(source).documents.flatMap((document) => document.problems);
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

type Doc = Pick<Document, "createElement">;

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

function rowHeader(document: Doc, row: YamlRow, anchors: Map<string, YamlRow>): HTMLElement[] {
  const parts: HTMLElement[] = [];
  if (row.key !== null) parts.push(span(document, "yaml-key", row.key));
  if (row.merge) parts.push(span(document, "yaml-badge yaml-badge-merge", "merge"));
  if (row.anchor) parts.push(span(document, "yaml-anchor", `&${row.anchor}`));
  if (row.tag) parts.push(span(document, "yaml-badge yaml-badge-tag", row.tag));
  if (row.kind === "map" || row.kind === "seq") {
    const label = row.kind === "map" ? "map" : "list";
    parts.push(span(document, "yaml-badge", `${label} · ${row.count ?? 0}`));
  } else if (row.kind === "alias") {
    const alias = span(document, "yaml-alias", `*${row.value ?? ""}`);
    const target = row.value ? anchors.get(row.value) : undefined;
    if (target) {
      // A click on the alias lands on the anchor (see the preview's mousedown).
      alias.dataset.jumpLine = String(target.line);
      alias.title = `Alias of &${row.value}, line ${target.line}`;
    }
    parts.push(alias, span(document, "yaml-badge", "alias"));
  } else {
    const value = span(
      document,
      `yaml-value yaml-${row.type ?? "string"}${row.block ? " yaml-block" : ""}`,
      row.value ?? "",
    );
    parts.push(value);
    parts.push(
      span(document, `yaml-badge yaml-badge-${row.type ?? "string"}`, row.type ?? "string"),
    );
  }
  if (row.hint) parts.push(span(document, "yaml-badge yaml-badge-hint", row.hint));
  return parts;
}

function renderRow(document: Doc, row: YamlRow, anchors: Map<string, YamlRow>): HTMLElement {
  if (row.anchor) anchors.set(row.anchor, row);
  if (row.children) {
    const details = document.createElement("details");
    details.className = "yaml-node";
    details.open = true;
    anchorLines(details, row);
    const summary = document.createElement("summary");
    summary.className = "yaml-row";
    summary.append(...rowHeader(document, row, anchors));
    details.append(summary);
    const children = document.createElement("div");
    children.className = "yaml-children";
    for (const child of row.children) children.append(renderRow(document, child, anchors));
    details.append(children);
    return details;
  }
  const element = document.createElement("div");
  element.className = "yaml-row yaml-leaf";
  anchorLines(element, row);
  element.append(...rowHeader(document, row, anchors));
  return element;
}

/** Render `source` into `host`, replacing what it held. */
export function renderYamlInto(host: HTMLElement, source: string): { linesMapped: boolean } {
  const document = host.ownerDocument;
  const view = buildYamlView(source);
  const root = document.createElement("div");
  root.className = "yaml-preview";
  const many = view.documents.length > 1;
  view.documents.forEach((entry, index) => {
    const section = document.createElement("section");
    section.className = "yaml-document";
    if (many) {
      const heading = document.createElement("div");
      heading.className = "yaml-document-title";
      heading.textContent = `Document ${index + 1} of ${view.documents.length}`;
      if (entry.root) anchorLines(heading, entry.root);
      section.append(heading);
    }
    for (const problem of entry.problems) {
      const item = document.createElement("div");
      item.className = `yaml-problem yaml-problem-${problem.severity}`;
      item.dataset.line = String(problem.line);
      item.dataset.lineEnd = String(problem.line);
      item.setAttribute("role", problem.severity === "error" ? "alert" : "note");
      item.append(
        span(document, "yaml-problem-where", `Line ${problem.line}, column ${problem.column}`),
        span(document, "yaml-problem-message", problem.message),
      );
      section.append(item);
    }
    if (entry.root) section.append(renderRow(document, entry.root, new Map()));
    else if (entry.problems.length === 0)
      section.append(span(document, "yaml-empty", "Empty document"));
    root.append(section);
  });
  if (view.documents.length === 0) root.append(span(document, "yaml-empty", "Empty YAML file"));
  if (view.truncated) {
    const notice = document.createElement("div");
    notice.className = "yaml-truncated";
    notice.textContent = `Only the first ${YAML_ROW_CAP.toLocaleString()} values (or ${YAML_DEPTH_CAP} levels) are shown.`;
    root.append(notice);
  }
  host.replaceChildren(root);
  return { linesMapped: host.querySelectorAll("[data-line]").length >= 2 };
}
