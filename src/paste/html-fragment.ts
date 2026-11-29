//! A pasted HTML fragment, cleaned for an HTML document.
//!
//! The source page's stylesheets, scripts and layout are not imported. What
//! survives is semantic markup, safe classes and inline style declarations, and
//! only URLs that cannot execute.

type AnyNode = any;

const START_FRAGMENT = /<!--StartFragment[ \t]*-->/i;
const END_FRAGMENT = /<!--EndFragment[ \t]*-->/i;

interface ClipboardEnvelope {
  html: string;
  selection: { from: number; to: number } | null;
  sourceUrl: string | null;
}

/** CF_HTML offsets count UTF-8 bytes, unlike the offsets returned by parse5. */
function clipboardEnvelope(raw: string): ClipboardEnvelope {
  const header =
    /^Version:[^\r\n]*(?:\r\n|\n|\r)(?:(?:StartHTML|EndHTML|StartFragment|EndFragment|StartSelection|EndSelection|SourceURL):[^\r\n]*(?:\r\n|\n|\r))*/i.exec(
      raw,
    )?.[0];
  let html = header ? raw.slice(header.length) : raw;
  let sourceUrl: string | null = null;
  if (header) {
    const fields = new Map(
      header
        .split(/\r\n|\n|\r/)
        .filter(Boolean)
        .map((line) => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
        }),
    );
    const offset = (name: string) => {
      const value = fields.get(name) ?? "";
      return /^-?\d+$/.test(value) ? Number(value) : -1;
    };
    sourceUrl = webBase(fields.get("sourceurl") ?? null);
    const utf8 = new TextEncoder();
    const bytes = utf8.encode(raw);
    const headerEnd = utf8.encode(header).length;
    const contextStart = offset("starthtml");
    const contextEnd = offset("endhtml");
    const min = contextStart < 0 ? headerEnd : contextStart;
    const max = contextEnd < 0 ? bytes.length : contextEnd;
    const from = offset("startfragment");
    const to = offset("endfragment");
    if (headerEnd <= min && min <= from && from <= to && to <= max && max <= bytes.length) {
      const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      try {
        const before = decode.decode(bytes.subarray(min, from));
        const selected = decode.decode(bytes.subarray(from, to));
        const after = decode.decode(bytes.subarray(to, max));
        html = before + selected + after;
        return {
          html,
          selection: { from: before.length, to: before.length + selected.length },
          sourceUrl,
        };
      } catch {
        // A byte offset that splits a character is unusable. Try the markers.
      }
    }
  }

  const start = START_FRAGMENT.exec(html);
  const end = END_FRAGMENT.exec(html);
  if (start && end && start.index + start[0].length <= end.index) {
    return {
      html,
      selection: { from: start.index + start[0].length, to: end.index },
      sourceUrl,
    };
  }
  // A broken selection must not turn the surrounding document into the paste.
  return { html: header || start || end ? "" : html, selection: null, sourceUrl };
}

export function clipboardHtmlTextSource(raw: string): string {
  const { html, selection } = clipboardEnvelope(raw);
  return selection ? html.slice(selection.from, selection.to) : html;
}

function webBase(value: string | null, source?: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, source ?? undefined);
    return /^(?:https?):$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function clipboardAttribute(node: AnyNode, key: string): string | null {
  return node?.attrs?.find((entry: AnyNode) => entry.name.toLowerCase() === key)?.value ?? null;
}

export function clipboardVisibility(node: AnyNode): "visible" | "hidden" | "collapsed" {
  if (clipboardAttribute(node, "hidden") !== null) return "collapsed";
  const style = (clipboardAttribute(node, "style") ?? "").toLowerCase();
  if (!style) return "visible";
  const properties = new Map<string, { value: string; important: boolean }>();
  for (const [, property, value, priority] of style.matchAll(
    /(?:^|;)\s*(display|visibility)\s*:\s*([^;!]+?)\s*(!important\s*)?(?=;|$)/g,
  )) {
    if (priority || !properties.get(property)?.important) {
      properties.set(property, { value: value.trim(), important: Boolean(priority) });
    }
  }
  const visibility = properties.get("visibility")?.value;
  if (properties.get("display")?.value === "none" || visibility === "collapse") return "collapsed";
  return visibility === "hidden" ? "hidden" : "visible";
}

export function clipboardHidden(node: AnyNode): boolean {
  return clipboardVisibility(node) !== "visible";
}

export function clipboardUrl(
  value: string | null,
  base: string | null,
  image = false,
): string | null {
  const url = value?.trim().replace(/[\t\r\n]/g, "") ?? "";
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1].toLowerCase();
  if (!url || /\p{Cc}/u.test(url) || scheme === "javascript" || scheme === "vbscript") return null;
  if (scheme === "data" && !image) return null;
  if (!base || scheme || /^[#\\]/.test(url)) return url;
  try {
    return new URL(url, base).href;
  } catch {
    return null;
  }
}

const SELECTION_CONTEXT = new Set([
  "a",
  "b",
  "blockquote",
  "code",
  "del",
  "em",
  "i",
  "li",
  "ol",
  "pre",
  "s",
  "strike",
  "strong",
  "sub",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);
const TABLE_SLOTS = new Set(["thead", "tbody", "tfoot", "tr", "td", "th"]);

/** Select from an inert tree, keeping the ancestors that give the selection meaning. */
export async function parseClipboardHtml(raw: string) {
  const { parse, parseFragment, serialize } = await import("parse5");
  const { html, selection, sourceUrl } = clipboardEnvelope(raw);
  const options = { sourceCodeLocationInfo: Boolean(selection) };
  const fullDocument = /^\s*(?:<!doctype\b|<html\b|<head\b|<body\b)/i.test(html);
  const document: AnyNode = fullDocument ? parse(html, options) : parseFragment(html, options);
  const element = document.childNodes.find((node: AnyNode) => name(node) === "html");
  const head = element?.childNodes.find((node: AnyNode) => name(node) === "head");
  const root = element?.childNodes.find((node: AnyNode) => name(node) === "body") ?? document;
  const baseElement = (head ?? root).childNodes.find((node: AnyNode) => name(node) === "base");
  const base = webBase(clipboardAttribute(baseElement, "href"), sourceUrl) ?? sourceUrl;

  if (selection) {
    const { from, to } = selection;
    const select = (parent: AnyNode): AnyNode[] => {
      const selected: AnyNode[] = [];
      for (const node of parent.childNodes ?? []) {
        const location = node.sourceCodeLocation;
        if (location && (location.endOffset <= from || location.startOffset >= to)) continue;
        const visibility = clipboardVisibility(node);
        if (visibility === "collapsed" || (visibility === "hidden" && !TABLE_SLOTS.has(name(node))))
          continue;
        if (name(node) === "#text") {
          if (!location) continue;
          if (location.startOffset >= from && location.endOffset <= to) selected.push(node);
          else {
            const text = html.slice(
              Math.max(location.startOffset, from),
              Math.min(location.endOffset, to),
            );
            selected.push(
              ...parseFragment(text).childNodes.filter((part) => name(part) === "#text"),
            );
          }
          continue;
        }
        if (name(node).startsWith("#")) continue;
        const children = select(node);
        const opening = location?.startTag ?? location;
        if (opening && opening.startOffset >= from && opening.endOffset <= to) {
          node.childNodes = children;
          selected.push(node);
        } else if (children.length > 0) {
          if (SELECTION_CONTEXT.has(name(node))) {
            node.childNodes = children;
            selected.push(node);
          } else {
            selected.push(...children);
          }
        }
      }
      return selected;
    };
    root.childNodes = select(root);
  }
  if (clipboardHidden(root) || clipboardHidden(element)) root.childNodes = [];
  if (!element) {
    const contents = root.childNodes.filter(
      (node: AnyNode) => name(node) !== "#comment" && (name(node) !== "#text" || node.value.trim()),
    );
    if (contents.length > 0 && contents.every((node: AnyNode) => TABLE_SLOTS.has(name(node)))) {
      // Clipboard fragments can consist solely of rows or cells. A table
      // context lets the HTML parser supply the missing structural wrappers.
      const wrapped = parseFragment("<table>" + serialize(root) + "</table>");
      return { root: wrapped, base, serialize };
    }
  }
  return { root, base, serialize };
}

const DROP = new Set([
  "script",
  "style",
  "link",
  "meta",
  "base",
  "title",
  "template",
  "noscript",
  "iframe",
  "object",
  "embed",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "canvas",
  "svg",
  "video",
  "audio",
  "source",
]);

const KEEP_ATTRS = new Set([
  "href",
  "src",
  "alt",
  "title",
  "colspan",
  "rowspan",
  "align",
  "class",
  "style",
  "start",
  "reversed",
  "value",
  "scope",
  "type",
  "datetime",
  "lang",
  "dir",
  "width",
  "height",
]);

function name(node: AnyNode): string {
  return typeof node?.nodeName === "string" ? node.nodeName.toLowerCase() : "";
}

function cleanStyle(value: string): string {
  return value
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => {
      if (!declaration) return false;
      const property = declaration.split(":")[0]?.trim().toLowerCase() ?? "";
      if (property.startsWith("mso-")) return false;
      if (
        [
          "position",
          "top",
          "left",
          "right",
          "bottom",
          "z-index",
          "float",
          "display",
          "visibility",
        ].includes(property)
      ) {
        return false;
      }
      return true;
    })
    .join("; ");
}

function cleanAttrs(node: AnyNode, base: string | null): void {
  const tag = name(node);
  const next: AnyNode[] = [];
  for (const entry of node.attrs ?? []) {
    const attr = String(entry.name).toLowerCase();
    if (!KEEP_ATTRS.has(attr)) continue;
    if (attr === "value" && tag !== "li") continue;
    if (attr === "href" || attr === "src") {
      const safe = clipboardUrl(String(entry.value ?? ""), base, tag === "img" && attr === "src");
      if (safe === null) continue;
      next.push({ name: attr, value: safe });
      continue;
    }
    if (attr === "style") {
      const style = cleanStyle(String(entry.value ?? ""));
      if (style) next.push({ name: attr, value: style });
      continue;
    }
    if (attr === "class") {
      const classes = String(entry.value ?? "")
        .split(/\s+/)
        .filter((value) => value && !/^Mso/i.test(value));
      if (classes.length) next.push({ name: attr, value: classes.join(" ") });
      continue;
    }
    next.push({ name: attr, value: String(entry.value ?? "") });
  }
  node.attrs = next;
}

function unwrapDocsWrapper(node: AnyNode): boolean {
  return (
    /^(b|strong)$/.test(name(node)) &&
    /^docs-internal-guid/.test(
      (node.attrs ?? []).find((entry: AnyNode) => String(entry.name).toLowerCase() === "id")
        ?.value ?? "",
    )
  );
}

function cleanChildren(
  parent: AnyNode,
  base: string | null,
  inListItem = false,
  emptySlots = false,
): void {
  const next: AnyNode[] = [];
  for (const child of parent.childNodes ?? []) {
    const tag = name(child);
    const visibility = clipboardVisibility(child);
    const blank = emptySlots || visibility === "hidden";
    // CSS visibility keeps table slots in the layout. Suppress their contents
    // while leaving visible cells in their original columns.
    if (tag === "#comment" || visibility === "collapsed" || (blank && !TABLE_SLOTS.has(tag)))
      continue;
    if (
      tag === "input" &&
      inListItem &&
      /^checkbox$/i.test(clipboardAttribute(child, "type") ?? "")
    ) {
      const checked = clipboardAttribute(child, "checked") !== null;
      child.attrs = [
        { name: "type", value: "checkbox" },
        { name: "disabled", value: "" },
      ];
      if (checked) child.attrs.push({ name: "checked", value: "" });
      next.push(child);
      continue;
    }
    if (DROP.has(tag)) continue;
    const item = tag === "li" || (inListItem && tag !== "ol" && tag !== "ul");
    if (unwrapDocsWrapper(child)) {
      cleanChildren(child, base, item, blank);
      next.push(...(child.childNodes ?? []));
      continue;
    }
    if (tag !== "#text") {
      cleanChildren(child, base, item, blank);
      cleanAttrs(child, base);
    }
    next.push(child);
  }
  parent.childNodes = next;
}

export async function sanitizeHtmlFragment(raw: string): Promise<string> {
  const { root, base, serialize } = await parseClipboardHtml(raw);
  cleanChildren(root, base);
  return serialize(root).trim();
}

export async function clipboardPlainText(raw: string): Promise<string> {
  const { root } = await parseClipboardHtml(raw);
  const parts: string[] = [];
  const block = /^(?:p|div|li|h[1-6]|tr|blockquote|section|pre|br)$/;
  const visit = (node: AnyNode) => {
    const tag = name(node);
    if (tag === "#text") {
      parts.push(node.value);
      return;
    }
    if (DROP.has(tag) || clipboardHidden(node)) return;
    for (const child of node.childNodes ?? []) visit(child);
    if (block.test(tag)) parts.push("\n");
    if (tag === "th" || tag === "td") parts.push("\t");
    if (tag === "img") parts.push(clipboardAttribute(node, "alt") ?? "");
  };
  visit(root);
  return parts.join("").trim();
}
