//! Which markup an unsaved buffer is, for a paste and for Save As.
//!
//! `doc.language` is only a suggestion while a document has no path: Save As can
//! choose any extension, and the user may type another markup before saving.
//! This module resolves the paste destination without touching the editor's
//! parser, and recommends the extension Save As should offer; the caller shows a
//! notice when detection disagrees with the editor's language. The status bar's
//! document type reads the same recommendation, so the bar and the Save As
//! dialog cannot name different types for one buffer.

import type { DocumentLanguage } from "../api.ts";
import {
  detectDocumentSyntax,
  detectTextSyntax,
  stripNoise,
  scoreAsciidoc,
  scoreLatex,
  scoreMarkdown,
  scoreTypst,
} from "./detect.ts";

export interface DestinationInput {
  saved: boolean;
  /** The language the editor is currently parsed as. */
  language: DocumentLanguage;
  buffer: string;
}

export interface PasteDestination {
  language: DocumentLanguage;
  /** True when the buffer's content overrode `input.language`. */
  detected: boolean;
  /** True when detection found nothing and the editor language was used. */
  fallback: boolean;
  score: number;
  runnerUp: number;
}

/** A buffer larger than this is classified from its beginning only. */
export const DETECTION_SAMPLE = 256 * 1024;

/**
 * The document classifier, with the saved/unsaved/fallback rule.
 *
 * A saved file is never scanned: its extension is authoritative. An unsaved
 * buffer is scanned, and a null result falls back to the editor's language,
 * which is what the editor is already parsing and what Save As keeps when
 * detection has nothing to add.
 */
export function resolvePasteDestination(input: DestinationInput): PasteDestination {
  if (input.saved) {
    return {
      language: input.language,
      detected: false,
      fallback: false,
      score: 0,
      runnerUp: 0,
    };
  }
  const sample = input.buffer.slice(0, DETECTION_SAMPLE);
  const found = detectTextSyntax(sample, "document");
  if (found) {
    return {
      language: found.language,
      detected: found.language !== input.language,
      fallback: false,
      score: found.score,
      runnerUp: found.runnerUp,
    };
  }
  return {
    language: input.language,
    detected: false,
    fallback: true,
    score: Math.max(
      scoreMarkdown(stripNoise(sample)),
      scoreTypst(stripNoise(sample)),
      scoreAsciidoc(stripNoise(sample)),
      scoreLatex(sample),
    ),
    runnerUp: 0,
  };
}

/**
 * The extension each markup is saved as when the reader has no preference for
 * it. `main.ts` builds the dialog filters from the same table, so the file name
 * and the filter that supplies an extension cannot drift apart.
 */
export const CANONICAL_EXTENSION: Record<DocumentLanguage, string> = {
  markdown: "md",
  typst: "typ",
  html: "html",
  asciidoc: "adoc",
  latex: "tex",
  plaintext: "txt",
  javascript: "js",
  css: "css",
  json: "json",
  yaml: "yaml",
};

/**
 * Every extension this application opens as each markup.
 *
 * One table, because two answers to "what is a `.tex` file" is how the editor
 * ends up parsing a document as Markdown while the menus offer LaTeX commands.
 * The canonical extension comes first; the aliases follow it. `main.ts` builds
 * the file dialog filters from the same entries, so a name the dialog offers and
 * a name the classifier recognises cannot drift apart.
 */
export const LANGUAGE_EXTENSIONS: Record<DocumentLanguage, readonly string[]> = {
  markdown: [CANONICAL_EXTENSION.markdown, "markdown", "mdown", "mkd"],
  typst: [CANONICAL_EXTENSION.typst],
  html: [CANONICAL_EXTENSION.html, "htm"],
  asciidoc: [CANONICAL_EXTENSION.asciidoc, "asciidoc"],
  latex: [CANONICAL_EXTENSION.latex],
  // A `.txt` makes no promise of markup: it is shown as written, not as Markdown.
  plaintext: [CANONICAL_EXTENSION.plaintext, "text"],
  javascript: ["js", "mjs", "cjs"],
  css: ["css"],
  // JSONC (comments, trailing commas) is read by the same parser, which notes
  // them instead of failing.
  json: ["json", "jsonc"],
  yaml: [CANONICAL_EXTENSION.yaml, "yml"],
};

/** A file extension without its dot, lowercased; null when there is none. */
function extensionOf(name: string): string | null {
  const match = /\.([A-Za-z0-9]+)$/.exec(name.trim());
  return match ? match[1].toLowerCase() : null;
}

/**
 * The markup a file name or a bare extension names.
 *
 * A saved file's suffix is authoritative — re-reading the contents on every open
 * would flip the parser under edits that have not been saved yet — so this is the
 * one classifier `main.ts` uses for both an opened path and the Default File
 * Extension preference. An unknown or absent extension is Markdown, which is what
 * the editor has always fallen back to.
 */
export function languageForExtension(nameOrExtension: string | null): DocumentLanguage {
  if (nameOrExtension === null) return "markdown";
  const extension = extensionOf(nameOrExtension) ?? nameOrExtension.trim().toLowerCase();
  for (const [language, extensions] of Object.entries(LANGUAGE_EXTENSIONS)) {
    if (extensions.includes(extension)) return language as DocumentLanguage;
  }
  return "markdown";
}

export interface SaveSuggestionInput {
  /** The path the document already has, or null while it is untitled. */
  path: string | null;
  /** The language the editor is currently parsed as. */
  language: DocumentLanguage;
  buffer: string;
  /** The reader's Default File Extension preference. */
  defaultExtension: string;
  /** The language that preference starts a new document in. */
  defaultLanguage: DocumentLanguage;
}

export interface SaveSuggestion {
  /** The markup whose filter Save As puts first. */
  language: DocumentLanguage;
  /** The extension for an untitled file name; null while a path decides. */
  extension: string | null;
}

/**
 * The markup Save As should offer.
 *
 * A saved file is never scanned: its extension is authoritative, and the dialog
 * already starts from its path. An untitled buffer is the useful case — the
 * reader may have typed Typst, HTML or AsciiDoc while the editor still parses
 * the default language — and detection only *recommends*: any extension can
 * still be chosen, and the reader's own spelling survives when the content
 * agrees with the preference (`untitled.markdown` stays `untitled.markdown`
 * instead of becoming `untitled.md`).
 *
 * A tie is not a recommendation. `detectTextSyntax` resolves a Typst/AsciiDoc
 * tie towards Typst for paste conversion, but `= Title` alone is equally likely
 * to be an AsciiDoc document; a wrong suggestion here re-parses the text on the
 * first save, so only a real lead may override the editor's language.
 */
export function suggestSave(input: SaveSuggestionInput): SaveSuggestion {
  if (input.path) return { language: input.language, extension: null };
  const language = detectedLanguage(input.buffer) ?? input.language;
  return { language, extension: saveExtension(language, input) };
}

/**
 * The language an untitled buffer's content names, or null.
 *
 * `detectDocumentSyntax` also knows JSON, CSS and JavaScript, which the paste
 * classifier deliberately does not; for markup its answer is the paste
 * classifier's own.
 */
function detectedLanguage(buffer: string): DocumentLanguage | null {
  const found = detectDocumentSyntax(buffer.slice(0, DETECTION_SAMPLE));
  return found && found.score > found.runnerUp ? found.language : null;
}

/**
 * The extension Save As offers an untitled buffer of `language`.
 *
 * A restored Typst buffer in an untitled tab keeps Typst even when the
 * preference says Markdown: the language the text is already parsed as wins
 * over a preference meant for new documents.
 */
function saveExtension(
  language: DocumentLanguage,
  input: Pick<SaveSuggestionInput, "defaultExtension" | "defaultLanguage">,
): string {
  return language === input.defaultLanguage
    ? input.defaultExtension
    : CANONICAL_EXTENSION[language];
}

/** The name the status bar gives each language; the file dialog filters use the same words. */
export const LANGUAGE_LABEL: Record<DocumentLanguage, string> = {
  markdown: "Markdown",
  typst: "Typst",
  html: "HTML",
  asciidoc: "AsciiDoc",
  latex: "LaTeX",
  plaintext: "Plain Text",
  javascript: "JavaScript",
  css: "CSS",
  json: "JSON",
  yaml: "YAML",
};

export interface DocumentTypeInput {
  path: string | null;
  /** The language the editor parses the buffer as (`.sty` and `.cls` are LaTeX). */
  language: DocumentLanguage;
  /** The buffer's beginning; only read while `path` is null. */
  buffer: string;
  /** The reader's Default File Extension preference. */
  defaultExtension: string;
  /** The language that preference starts a new document in. */
  defaultLanguage: DocumentLanguage;
}

/**
 * Where the type came from. `content` is the only one that can still change
 * while the reader types, which is why the status bar marks it.
 */
export type DocumentTypeOrigin = "extension" | "content" | "default";

export interface DocumentType {
  label: string;
  origin: DocumentTypeOrigin;
  /** The tooltip: the evidence, and how the editor reads the text. */
  detail: string;
}

/**
 * The status bar's document type.
 *
 * A saved file is named by its extension, like `languageFor` names its parser:
 * the bar describes the file the reader has, not a guess about its text. An
 * untitled buffer is named by what Save As will offer — the content when the
 * detector is confident, the editor language otherwise — so the bar never
 * promises one extension while the dialog offers another. Detection never
 * switches the editor's parser; the tooltip says so when the two differ.
 */
export function documentType(input: DocumentTypeInput): DocumentType {
  const parsedAs = LANGUAGE_LABEL[input.language];
  if (input.path) {
    const extension = extensionOf(input.path);
    if (extension === null) {
      return {
        label: parsedAs,
        origin: "extension",
        detail: `No extension — edited as ${parsedAs}`,
      };
    }
    if (input.language === "markdown" && !LANGUAGE_EXTENSIONS.markdown.includes(extension)) {
      return {
        label: parsedAs,
        origin: "extension",
        detail: `.${extension} is not a recognised type — edited as ${parsedAs}`,
      };
    }
    return {
      label: parsedAs,
      origin: "extension",
      detail: `${parsedAs} — from the .${extension} extension`,
    };
  }

  const detected = detectedLanguage(input.buffer);
  const language = detected ?? input.language;
  const extension = saveExtension(language, input);
  if (detected) {
    const label = LANGUAGE_LABEL[detected];
    return {
      label,
      origin: "content",
      detail:
        detected === input.language
          ? `${label} — detected from the content; not saved yet`
          : `${label} — detected from the content; not saved yet. ` +
            `The editor reads it as ${parsedAs} until it is saved as .${extension}`,
    };
  }
  const label = LANGUAGE_LABEL[languageForExtension(extension)];
  return {
    label,
    origin: "default",
    detail: `${label} — not saved yet, and nothing in the text names another type`,
  };
}
