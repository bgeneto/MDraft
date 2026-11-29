//! Intermediate representation → a semantic HTML fragment.
//!
//! This is the HTML a Markdown or Typst source becomes, not a copy of the page it
//! came from. Math is rendered to MathML by KaTeX, which needs no stylesheet.

import katex from "katex";
import type { Align, Block, Inline, PasteTable } from "./ir.ts";
import { normalizeInline, tableRows } from "./ir.ts";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function mathHtml(tex: string, display: boolean): string {
  try {
    return katex.renderToString(tex, {
      output: "mathml",
      displayMode: display,
      throwOnError: false,
    });
  } catch {
    return escapeHtml(tex);
  }
}

function renderInline(rawNodes: readonly Inline[]): string {
  const nodes = normalizeInline(rawNodes);
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        out += escapeHtml(node.value);
        break;
      case "strong":
        out += `<strong>${renderInline(node.children)}</strong>`;
        break;
      case "em":
        out += `<em>${renderInline(node.children)}</em>`;
        break;
      case "strike":
        out += `<s>${renderInline(node.children)}</s>`;
        break;
      case "mark":
        out += `<mark>${renderInline(node.children)}</mark>`;
        break;
      case "code":
        out += `<code>${escapeHtml(node.value)}</code>`;
        break;
      case "link": {
        const title = node.title ? ` title="${escapeHtml(node.title)}"` : "";
        out += `<a href="${escapeHtml(node.href)}"${title}>${renderInline(node.children)}</a>`;
        break;
      }
      case "image": {
        const title = node.title ? ` title="${escapeHtml(node.title)}"` : "";
        out += `<img src="${escapeHtml(node.src)}" alt="${escapeHtml(node.alt)}"${title}>`;
        break;
      }
      case "math":
        out +=
          node.syntax === "typst"
            ? `<code>${escapeHtml(node.raw ?? node.tex)}</code>`
            : mathHtml(node.tex, node.display === true);
        break;
      case "break":
        out += "<br>";
        break;
      case "sup":
        out += `<sup>${renderInline(node.children)}</sup>`;
        break;
      case "sub":
        out += `<sub>${renderInline(node.children)}</sub>`;
        break;
    }
  }
  return out;
}

function alignStyle(align: Align): string {
  return align ? ` style="text-align: ${align}"` : "";
}

function renderTable(block: PasteTable): string {
  const caption = block.caption ? `<caption>${renderInline(block.caption)}</caption>` : "";
  if (block.layout) {
    const rows = tableRows(block);
    const sections: string[] = [];
    let group: number | undefined;
    let section: string | undefined;
    for (const [index, row] of block.layout.entries()) {
      if (row.group !== group) {
        if (section) sections.push(`</${section}>`);
        group = row.group;
        section = row.section;
        sections.push(`<${section}>`);
      }
      const cells = row.cells.map((cell) => {
        const tag = cell.header ? "th" : "td";
        const colspan = cell.colspan > 1 ? ` colspan="${cell.colspan}"` : "";
        const rowspan = cell.rowspan > 1 ? ` rowspan="${cell.rowspan}"` : "";
        const scope = cell.scope ? ` scope="${cell.scope}"` : "";
        return `<${tag}${colspan}${rowspan}${scope}${alignStyle(cell.align)}>${renderInline(rows[index][cell.column])}</${tag}>`;
      });
      sections.push(`<tr>${cells.join("")}</tr>`);
    }
    if (section) sections.push(`</${section}>`);
    return `<table>${caption}${sections.join("")}</table>`;
  }
  const columns = Math.max(block.header?.length ?? 0, ...block.rows.map((row) => row.length), 1);
  const cell = (tag: "td" | "th", nodes: readonly Inline[], index: number) =>
    `<${tag}${alignStyle(block.align[index] ?? null)}>${renderInline(nodes)}</${tag}>`;
  const head = block.header
    ? `<thead><tr>${Array.from({ length: columns }, (_unused, index) => cell("th", block.header?.[index] ?? [], index)).join("")}</tr></thead>`
    : "";
  const rows = block.rows
    .map(
      (row) =>
        `<tr>${Array.from({ length: columns }, (_unused, index) => cell("td", row[index] ?? [], index)).join("")}</tr>`,
    )
    .join("");
  return `<table>${caption}${head}<tbody>${rows}</tbody></table>`;
}

function renderBlocks(blocks: readonly Block[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "paragraph":
          return `<p>${renderInline(block.children)}</p>`;
        case "heading": {
          const level = Math.min(6, Math.max(1, block.level));
          return `<h${level}>${renderInline(block.children)}</h${level}>`;
        }
        case "list": {
          const tag = block.ordered ? "ol" : "ul";
          const start =
            block.ordered && block.start !== undefined && (block.start !== 1 || block.reversed)
              ? ` start="${block.start}"`
              : "";
          const reversed = block.reversed ? " reversed" : "";
          const items = block.items
            .map((item) => {
              const checkbox =
                item.task === "done"
                  ? '<input type="checkbox" checked disabled> '
                  : item.task === "todo"
                    ? '<input type="checkbox" disabled> '
                    : "";
              const value =
                block.ordered && item.value !== undefined ? ` value="${item.value}"` : "";
              return `<li${value}>${checkbox}${renderBlocks(item.blocks)}</li>`;
            })
            .join("");
          return `<${tag}${start}${reversed}>${items}</${tag}>`;
        }
        case "quote":
          return `<blockquote>${renderBlocks(block.blocks)}</blockquote>`;
        case "code": {
          const language = block.language ? ` class="language-${escapeHtml(block.language)}"` : "";
          return `<pre><code${language}>${escapeHtml(block.text)}</code></pre>`;
        }
        case "table":
          return renderTable(block);
        case "rule":
          return "<hr>";
        case "math":
          return block.syntax === "typst"
            ? `<pre><code class="language-typst">${escapeHtml(block.raw ?? block.tex)}</code></pre>`
            : `<div class="math-display">${mathHtml(block.tex, true)}</div>`;
      }
    })
    .filter((value) => value !== "")
    .join("\n");
}

export function renderHtmlFragment(blocks: readonly Block[]): string {
  return renderBlocks(blocks);
}
