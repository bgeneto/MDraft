//! LaTeX source into the intermediate representation.
//!
//! Hand-written rather than parser-driven, unlike the Typst reader: LaTeX in this
//! project is a stream tokenizer (`latex-language.ts`), not a Lezer grammar, so
//! there is no syntax tree to walk. The mapping is deliberately finite and
//! **lossless in the fallback direction**: a construct this reader does not
//! understand survives as literal text rather than being dropped, because a paste
//! that silently deletes half the reader's document is worse than one that leaves
//! it as source.

import type { Align, Block, Inline, ListItem } from "./ir.ts";
import { trimBlocks } from "./ir.ts";

/** The sectioning commands, shallowest first, with the level each maps to. */
const SECTIONS: Array<[string, number]> = [
  ["part", 1],
  ["chapter", 1],
  ["section", 1],
  ["subsection", 2],
  ["subsubsection", 3],
  ["paragraph", 4],
  ["subparagraph", 5],
];

/** The literal environments, whose bodies are text rather than markup. */
const LITERAL_ENVIRONMENTS = ["verbatim", "verbatim*", "lstlisting", "minted", "alltt"];

/** Read a balanced `{…}` group starting at `at`; returns the body and the end. */
function group(text: string, at: number): { body: string; end: number } | null {
  if (text[at] !== "{") return null;
  let depth = 0;
  for (let index = at; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(at + 1, index), end: index + 1 };
    }
  }
  return null;
}

/** Read a balanced optional `[…]` group, returning its body and the end. */
function optional(text: string, at: number): { body: string; end: number } | null {
  if (text[at] !== "[") return null;
  let depth = 0;
  for (let index = at; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === "[") depth += 1;
    else if (text[index] === "]") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(at + 1, index), end: index + 1 };
    }
  }
  return null;
}

function skipSpaces(text: string, at: number): number {
  let cursor = at;
  while (cursor < text.length && /[ \t\r\n]/.test(text[cursor])) cursor += 1;
  return cursor;
}

/** Count consecutive backslashes immediately before `index`. */
function precedingBackslashes(text: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) count += 1;
  return count;
}

/** Find the matching `\end{name}` for an environment opened at `bodyStart`. */
function findMatchingEnd(text: string, name: string, bodyStart: number): number {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\\\(begin|end)\\{${escaped}\\}`, "g");
  pattern.lastIndex = bodyStart;
  let depth = 1;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (precedingBackslashes(text, match.index) % 2 === 1) continue;
    if (match[1] === "begin") depth += 1;
    else {
      depth -= 1;
      if (depth === 0) return match.index;
    }
  }
  return -1;
}

/** Undo the escapes `escapeLatex` writes, and the plain ones a document uses. */
function unescapeLatex(value: string): string {
  return value
    .replace(/\\textbackslash\{\}/g, "\\")
    .replace(/\\textasciitilde\{\}/g, "~")
    .replace(/\\textasciicircum\{\}/g, "^")
    .replace(/\\([#$%&_{}])/g, "$1");
}

/**
 * Split `text` into inline nodes.
 *
 * Recursive descent over the wrappers this project writes. Anything else keeps
 * its source characters, which is why `\alpha` in prose survives as `\alpha`
 * instead of becoming an empty string.
 */
function parseInline(text: string): Inline[] {
  const nodes: Inline[] = [];
  let literal = "";

  const flush = () => {
    if (literal) {
      nodes.push({ kind: "text", value: unescapeLatex(literal) });
      literal = "";
    }
  };

  for (let at = 0; at < text.length;) {
    // Inline math: `$…$`, kept verbatim because it is LaTeX already.
    if (text[at] === "$" && precedingBackslashes(text, at) % 2 === 0) {
      let close = at + 1;
      while (close < text.length) {
        if (text[close] === "$" && precedingBackslashes(text, close) % 2 === 0) break;
        close += 1;
      }
      if (close > at + 1 && close < text.length) {
        flush();
        nodes.push({ kind: "math", tex: text.slice(at + 1, close), syntax: "tex" });
        at = close + 1;
        continue;
      }
    }

    if (text[at] !== "\\") {
      literal += text[at];
      at += 1;
      continue;
    }

    // A line break: `\\` or `\\[2pt]`.
    if (text[at + 1] === "\\") {
      flush();
      nodes.push({ kind: "break" });
      at += 2;
      const size = optional(text, at);
      if (size) at = size.end;
      continue;
    }

    const command = /^\\([a-zA-Z]+)\*?/.exec(text.slice(at));
    if (!command) {
      // Escaped single symbol such as `\&` or `\%`: consume both characters so
      // `\$` does not trigger inline math on the next iteration.
      literal += text.slice(at, Math.min(text.length, at + 2));
      at += Math.min(2, text.length - at);
      continue;
    }
    const name = command[1];
    let cursor = at + command[0].length;

    // A wrapper whose single argument is inline content.
    const wrapper: Record<string, Inline["kind"]> = {
      textbf: "strong",
      textit: "em",
      emph: "em",
      sout: "strike",
      st: "strike",
      hl: "mark",
    };
    if (wrapper[name]) {
      const body = group(text, cursor);
      if (body) {
        flush();
        nodes.push({ kind: wrapper[name], children: parseInline(body.body) } as Inline);
        at = body.end;
        continue;
      }
    }

    if (name === "texttt") {
      const body = group(text, cursor);
      if (body) {
        flush();
        nodes.push({ kind: "code", value: unescapeLatex(body.body.replace(/~/g, " ")) });
        at = body.end;
        continue;
      }
    }

    if (name === "textsuperscript" || name === "textsubscript") {
      const body = group(text, cursor);
      if (body) {
        flush();
        nodes.push({
          kind: name === "textsuperscript" ? "sup" : "sub",
          children: parseInline(body.body),
        } as Inline);
        at = body.end;
        continue;
      }
    }

    if (name === "href") {
      const target = group(text, cursor);
      const label = target ? group(text, target.end) : null;
      if (target && label) {
        flush();
        nodes.push({
          kind: "link",
          href: target.body,
          children: parseInline(label.body),
        });
        at = label.end;
        continue;
      }
    }

    if (name === "includegraphics") {
      const size = optional(text, cursor);
      if (size) cursor = size.end;
      const source = group(text, cursor);
      if (source) {
        flush();
        nodes.push({ kind: "image", src: source.body, alt: "" });
        at = source.end;
        continue;
      }
    }

    // Anything else is literal source: `\alpha`, `\cite{…}`, a macro.
    literal += command[0];
    at = cursor;
  }

  flush();
  return nodes;
}

/** The `tabular` column spec as alignments, for the table block. */
function alignments(spec: string): Align[] {
  const out: Align[] = [];
  for (const char of spec) {
    if (char === "l") out.push("left");
    else if (char === "c") out.push("center");
    else if (char === "r") out.push("right");
  }
  return out;
}

/** Split a `tabular` row on unescaped `&` separators (ignoring `\&` and brace groups). */
function splitTabularCells(row: string): string[] {
  const cells: string[] = [];
  let start = 0;
  let braceDepth = 0;
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i];
    if (ch === "\\" && i + 1 < row.length) {
      i += 1;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "&" && braceDepth === 0) {
      cells.push(row.slice(start, i));
      start = i + 1;
    }
  }
  cells.push(row.slice(start));
  return cells;
}

/** Split a `tabular` body into rows of cells, honouring `\\` and unescaped `&`. */
function tableRows(body: string): Inline[][][] {
  return body
    .split(/\\\\/)
    .map((row) => row.replace(/\\hline/g, "").trim())
    .filter((row) => row !== "")
    .map((row) => splitTabularCells(row).map((cell) => parseInline(cell.trim())));
}

/** Split top-level `\item` entries inside a list body without cutting nested lists. */
function splitListItems(body: string): string[] {
  const parts: string[] = [];
  const token = /\\(begin|end)\{[^{}]+\}|\\item\b/g;
  let depth = 0;
  let currentStart = -1;
  for (let match = token.exec(body); match !== null; match = token.exec(body)) {
    if (precedingBackslashes(body, match.index) % 2 === 1) continue;
    if (match[1] === "begin") {
      depth += 1;
    } else if (match[1] === "end") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      if (currentStart >= 0) {
        parts.push(body.slice(currentStart, match.index));
      }
      currentStart = match.index + match[0].length;
    }
  }
  if (currentStart >= 0) parts.push(body.slice(currentStart));
  return parts;
}

/** Parse a block-level environment body, or return null when it is not literal. */
function environment(text: string, at: number): { blocks: Block[]; end: number } | null {
  const open = /^\\begin\{([^{}]+)\}/.exec(text.slice(at));
  if (!open) return null;
  const name = open[1];
  const bodyStart = at + open[0].length;
  const close = `\\end{${name}}`;
  const closeAt = LITERAL_ENVIRONMENTS.includes(name)
    ? text.indexOf(close, bodyStart)
    : findMatchingEnd(text, name, bodyStart);
  if (closeAt < 0) return null;
  const body = text.slice(bodyStart, closeAt);
  const end = closeAt + close.length;

  if (LITERAL_ENVIRONMENTS.includes(name)) {
    return {
      blocks: [{ kind: "code", language: null, text: body.replace(/^\n|\n$/g, "") }],
      end,
    };
  }

  if (name === "itemize" || name === "enumerate") {
    const items: ListItem[] = [];
    for (const part of splitListItems(body)) {
      const marker = /^\s*\[([^\]]*)\]/.exec(part);
      const task = marker
        ? /checkmark|✓|\[x\]/i.test(marker[1])
          ? "done"
          : /square|☐|\[\s\]/.test(marker[1])
            ? "todo"
            : undefined
        : undefined;
      const content = (marker ? part.slice(marker[0].length) : part).trim();
      const blocks = content ? parseBlocks(content) : [];
      items.push({
        blocks: blocks.length ? blocks : [{ kind: "paragraph", children: parseInline(content) }],
        ...(task ? { task } : {}),
      });
    }
    return { blocks: [{ kind: "list", ordered: name === "enumerate", items }], end };
  }

  if (name === "quote" || name === "quotation") {
    return { blocks: [{ kind: "quote", blocks: parseBlocks(body) }], end };
  }

  if (name === "tabular" || name === "tabularx" || name === "longtable") {
    // The column spec is the first brace group after `\begin{tabular}` (skipping
    // optional positioning like `[t]` or width argument for `tabularx`).
    let cursor = skipSpaces(body, 0);
    if (name === "tabularx") {
      const width = group(body, cursor);
      if (width) cursor = skipSpaces(body, width.end);
    }
    const pos = optional(body, cursor);
    if (pos) cursor = skipSpaces(body, pos.end);
    const spec = group(body, cursor);
    const specText = spec ? spec.body : "";
    const rows = tableRows(spec ? body.slice(spec.end) : body);
    const header = rows.length > 1 ? rows[0] : null;
    return {
      blocks: [
        {
          kind: "table",
          align: alignments(specText),
          header,
          rows: header ? rows.slice(1) : rows,
        },
      ],
      end,
    };
  }

  if (name === "table" || name === "figure" || name === "center") {
    // A float or centring wrapper: extract inner blocks and attach any
    // `\caption{...}` to a table when present, or keep it visible alongside.
    let cursor = skipSpaces(body, 0);
    const placement = optional(body, cursor);
    if (placement) cursor = placement.end;
    const cleaned = body.slice(cursor).replace(/\\centering\b/g, "");
    const { blocks: inner, caption } = parseFloatBody(cleaned);
    if (caption) {
      const tableIndex = inner.findIndex((block) => block.kind === "table");
      if (tableIndex >= 0) {
        const table = inner[tableIndex];
        if (table.kind === "table" && !table.caption) {
          inner[tableIndex] = { ...table, caption };
          return inner.length ? { blocks: inner, end } : null;
        }
      }
      inner.push({ kind: "paragraph", children: caption });
    }
    return inner.length ? { blocks: inner, end } : null;
  }

  return null;
}

function parseFloatBody(body: string): { blocks: Block[]; caption: Inline[] | null } {
  let caption: Inline[] | null = null;
  let stripped = "";
  let at = 0;
  while (at < body.length) {
    const match = /^\\caption\*?\s*/.exec(body.slice(at));
    if (match && precedingBackslashes(body, at) % 2 === 0) {
      let cursor = at + match[0].length;
      const short = optional(body, cursor);
      if (short) cursor = skipSpaces(body, short.end);
      const full = group(body, cursor);
      if (full) {
        caption = parseInline(full.body.trim());
        at = full.end;
        continue;
      }
    }
    stripped += body[at];
    at += 1;
  }
  return { blocks: parseBlocks(stripped), caption };
}

/** Parse `text` into blocks. */
function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let paragraph = "";

  const flushParagraph = () => {
    const joined = paragraph.trim();
    paragraph = "";
    if (joined) blocks.push({ kind: "paragraph", children: parseInline(joined) });
  };

  let at = 0;
  while (at < text.length) {
    const rest = text.slice(at);

    // Display math: `\[ … \]` or `$$ … $$`.
    const display = /^\s*(\\\[|\$\$)/.exec(rest);
    if (display) {
      const opener = display[1];
      const closer = opener === "\\[" ? "\\]" : "$$";
      const start = at + display[0].length;
      const end = text.indexOf(closer, start);
      if (end > start) {
        flushParagraph();
        blocks.push({ kind: "math", tex: text.slice(start, end).trim(), syntax: "tex" });
        at = end + closer.length;
        continue;
      }
    }

    // A heading: `\section{…}` or `\section[Short]{Full}` and its siblings.
    const heading = /^\s*\\([a-zA-Z]+)\*?\s*/.exec(rest);
    if (heading) {
      const match = SECTIONS.find(([name]) => name === heading[1]);
      if (match) {
        let cursor = at + heading[0].length;
        const short = optional(text, cursor);
        if (short) cursor = skipSpaces(text, short.end);
        const body = group(text, cursor);
        if (body) {
          flushParagraph();
          blocks.push({ kind: "heading", level: match[1], children: parseInline(body.body) });
          at = body.end;
          continue;
        }
      }
    }

    // A block environment.
    const leadingSpace = /^\s*/.exec(rest)?.[0].length ?? 0;
    const env = environment(text, at + leadingSpace);
    if (env) {
      flushParagraph();
      blocks.push(...env.blocks);
      at = env.end;
      continue;
    }

    // A horizontal rule.
    if (/^\s*\\hrule\b|^\s*\\noindent\\rule/.test(rest)) {
      flushParagraph();
      blocks.push({ kind: "rule" });
      const lineEnd = text.indexOf("\n", at);
      at = lineEnd < 0 ? text.length : lineEnd + 1;
      continue;
    }

    // A blank line ends a paragraph.
    const blank = /^\n\s*\n/.exec(rest);
    if (blank) {
      flushParagraph();
      at += blank[0].length;
      continue;
    }

    // Ordinary text: consume the run up to a blank line or a backslash.
    const run = /^[^\\\n]+/.exec(rest);
    if (run) {
      paragraph += run[0];
      at += run[0].length;
      continue;
    }

    // A single newline inside a paragraph becomes a space.
    if (text[at] === "\n") {
      paragraph += " ";
      at += 1;
      continue;
    }

    // A backslash that starts no block construct: keep the whole command in the
    // paragraph so `parseInline` can see it.
    const inline = /^\\[a-zA-Z]+\*?/.exec(rest);
    if (inline) {
      paragraph += inline[0];
      at += inline[0].length;
      continue;
    }

    // A lone backslash or escaped symbol: keep it as text.
    paragraph += text[at];
    at += 1;
  }

  flushParagraph();
  return blocks;
}

/**
 * Read LaTeX source into the intermediate representation.
 *
 * A fragment without any markup becomes one paragraph, which is the case that
 * matters most: pasting a sentence from a `.tex` file into Markdown.
 */
export function readLatex(text: string): Block[] {
  // A whole document: only the body is content, and the preamble is not.
  const begin = text.indexOf("\\begin{document}");
  const end = text.lastIndexOf("\\end{document}");
  const body =
    begin >= 0 && end > begin ? text.slice(begin + "\\begin{document}".length, end) : text;
  return trimBlocks(parseBlocks(body));
}
