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

import {
  DATA_DEPTH_CAP,
  DATA_ROW_CAP,
  renderDataViewInto,
  type DataDocumentView,
  type DataProblem,
  type DataRow,
  type DataScalarType,
  type DataRender,
  type DataView,
} from "./data-tree.ts";

export { DATA_DEPTH_CAP as YAML_DEPTH_CAP, DATA_ROW_CAP as YAML_ROW_CAP };
type YamlScalarType = DataScalarType;
type YamlRow = DataRow;
type YamlProblem = DataProblem;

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
export function buildYamlView(source: string): DataView {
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
    if (rows >= DATA_ROW_CAP || depth > DATA_DEPTH_CAP) {
      truncated = true;
      return null;
    }
    rows++;
    const [valueLine, valueEnd] = linesOf(node, keyNode ? linesOf(keyNode, 1)[0] : 1);
    const line = keyNode ? linesOf(keyNode, valueLine)[0] : valueLine;
    const row: YamlRow = { key, kind: "scalar", line, lineEnd: Math.max(line, valueEnd) };
    if (key === "<<") row.merge = true;
    // A scalar or alias key is source text; a complex key is not drawn as one.
    if (keyNode?.range && (isScalar(keyNode) || isAlias(keyNode)))
      row.keyRange = [keyNode.range[0], keyNode.range[1]];
    if (!node) {
      row.type = "null";
      row.value = "null";
      return row;
    }
    if ("anchor" in node && typeof node.anchor === "string" && node.anchor)
      row.anchor = node.anchor;
    if ("tag" in node && typeof node.tag === "string" && node.tag) row.tag = node.tag;

    if ((isScalar(node) || isAlias(node)) && node.range)
      row.valueRange = [node.range[0], node.range[1]];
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

  const documents: DataDocumentView[] = [];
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

/** Render `source` into `host`, replacing what it held. */
export function renderYamlInto(host: HTMLElement, source: string): DataRender {
  return renderDataViewInto(
    host,
    buildYamlView(source),
    { map: "map", seq: "list", emptyFile: "Empty YAML file" },
    { className: "yaml-preview" },
  );
}
