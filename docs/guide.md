# Using MDraft

MDraft edits four kinds of markup in one window and shows the rendered result
beside the text. The preview is not an afterthought: each language gets the
renderer that suits it, and for Markdown and AsciiDoc the native HTML, PDF and
Print exports reuse that rendered document.

This guide covers the editor and the four document types. Export formats and
their dependencies are in [Export and conversion](export.md). Typefaces,
presets and OpenType settings are in [Typography](typography.md).

## Markdown

Markdown is the default language. `.md`, `.markdown`, `.mdown`, `.mkd` and
plain `.txt` files open in it.

The preview handles GitHub-flavoured tables, task lists, fenced code with
highlighting, blockquotes, rules and local images. On top of that it renders:

- KaTeX for `$…$`, `$$…$$`, `\(…\)` and `\[…\]`, including the space-padded
  delimiters common in documents converted from PDF;
- Mermaid diagrams from ` ```mermaid ` fences;
- KaTeX display math from ` ```math ` fences;
- GitHub alerts such as `> [!NOTE]` and `> [!WARNING]`, and Obsidian callouts
  with a custom title and a fold marker, such as `> [!tip]- Title`;
- footnotes (`[^1]` and `[^1]: note`), listed at the end in citation order;
- `==highlight==`, subscript `H~2~O` and superscript `x^2^`, each of which
  can be switched off in Preferences → Markdown;
- `[TOC]`, expanded into links to the document's headings.

Math inside code spans and fences is left alone. Local image links resolve
against the folder of the document being edited.

### Currency and inline math

The Markdown preview keeps prices such as `R$50`, `R$ 15.200,75`, `US$5.00`
and `C$8,123.50` literal while supporting both `$x + y$` and `$ x + y $`
equations. Use `\$` for an ambiguous literal dollar and `\(…\)` for explicit
math. A tight `$5$` is numeric math; `$ 5 $` is literal, and `R$5$` is prefixed
money followed by a literal dollar. A dollar immediately followed by a digit
cannot close math: write `\(x\)2` instead of `$x$2`.

Formatted paste into Markdown escapes currency dollars once, preserving code,
URLs and existing escapes. `Ctrl+Shift+V` or turning off rich paste keeps the
raw clipboard text. Native HTML, PDF and Print follow these rules; Pandoc uses
its own Markdown reader.

## AsciiDoc

`.adoc` and `.asciidoc` files open as AsciiDoc. The preview is produced in the
webview by Asciidoctor.js, loaded the first time an AsciiDoc document is
rendered. It handles titles and sections, admonitions, ordered and unordered
lists, tables, source listings, local images, `:toc:`, and `latexmath:[…]`
through KaTeX.

`include::` targets are read through the application's file commands, but only
from the document's own folder. Absolute paths, URLs and `..` escapes are
refused and replaced with a visible unresolved-directive message. Include
attributes such as `lines`, `tag` and `leveloffset` are not applied, and the
included file is read again on every preview pass: a document that includes a
large book pays for it on each edit pause.

AsciiMath is supported: `[asciimath]`, `asciimath:[…]` and `stem:[…]` under
`:stem: asciimath` are converted to TeX and drawn with KaTeX. A document that
declares `:stem: latexmath` is still LaTeX, so `sqrt(4)` there is four
variables, not a radical. **Help › AsciiDoc Reference** opens a live cheat
sheet of the syntax above. `.asc` and `.ad` are not recognised as AsciiDoc.

## Typst

`.typ` files are edited as source and previewed by the Typst compiler. Typst is
not bundled. **Tools › Optional Tools…** downloads it into MDraft's own data
folder on Windows and Linux; the first launch also offers it once. On macOS,
automatic installation is unavailable, so the row opens the
[Typst download page](https://typst.app/open-source/#download); a `typst` on your
`PATH` is picked up too. Without it, the preview shows the compiler's absence
rather than an empty pane.

The preview has two views:

- **Document** shows Typst's HTML export: flowing, selectable text in the
  application's typography. It cannot represent page layout, and the layout
  containers it cannot represent — `#columns`, `#grid`, `#align`, `#stack`,
  `#place`, `#rect` and `#pad` — are dropped *together with everything inside
  them*. A paper whose body is a two-column grid therefore shows only the text
  that sits outside the grid; the pane names the constructs it dropped and
  offers **Show pages**. Double-clicking or selecting a
  prose word paints the corresponding source word; generated text such as
  `#lorem` has no source word and paints nothing.
- **Pages** shows the compiler's real PDF, drawn by PDF.js. This is what a PDF
  export will contain, and its text layer can be selected and copied.
  A single click paints the corresponding source paragraph; double-clicking a
  word or dragging across a short range paints that selection and reveals it.
  Selecting literal prose in the source also paints the matching PDF text.
  Surrounding prose and reading regions identify repeated words across columns,
  including words beside formulas and verified line-break fragments. Generated
  text and indistinguishable repeated passages remain unpainted. This is text
  correspondence, so arbitrary macro expansion and formulas have no exact
  source mapping.
  In the dark theme the pages follow the application: the PDF's white paper and
  black text become the app's dark surface and white. In both themes a page
  fills the pane's width — its side edges are clipped. Consecutive pages keep a
  small gap and a rule along the top edge, so a page break stays visible even
  when the paper and the pane share a surface colour. The page is rendered at the
  display's pixel density, so text stays crisp on 4K and 5K screens. Because
  PDF.js hands the page over as one raster, figures inside it are inverted with
  the text in the dark theme.

An `#include` or `#image` resolves against the document's folder, as it does
on export. **Help › Typst Reference** opens a live cheat sheet of the syntax
above: scripting, native mathematics, automatic numbering, cross-references,
footnotes, tables, page layout and the difference between the two views. It is
compiled by the same Typst the preview uses. The Insert and Format menus write
Typst syntax in a `.typ` document — `= Heading`, `+` for an ordered list,
`#quote(...)`, `#table(...)`, `#outline()`, `#link(...)` and `$ … $` — instead of
the Markdown spelling. Task lists, GitHub alerts and YAML front matter have no
Typst equivalent; those menu items are disabled in a `.typ` document. PDF export
from a `.typ` document goes directly through Typst, so the page layout is
preserved. Exporting a Typst document to DOCX, ODT or another flow format goes
through Typst's HTML output first and loses page layout; that is the price of the
word-processor file.

## HTML

`.html` and `.htm` files are edited as source and previewed as a guest
document: a sandboxed iframe served by MDraft's private preview scheme, not an
article inside the application's own page.

The document keeps its own `<style>`, linked CSS, images, media, inline
scripts, classic external scripts and ES modules. MDraft's preview typography,
math and diagram pipelines do not touch it. An HTML file that wants maths or
diagrams loads its own library.

The guest can read files in its own folder and request the network resources
its markup references. It cannot reach MDraft's commands, the editor, or files
outside that folder. **Open HTML documents from sources you trust.** With
**Preferences › HTML › Run scripts in the HTML preview** turned off, the
document's scripts are blocked while the preview, CSS, images and scroll sync
keep working.

The guest has no same-origin storage: `localStorage`, cookies, IndexedDB,
service workers, Web Workers and local `fetch()` of data files are
unavailable. A re-render reloads the guest, so scripts and form state restart;
the visible line is restored. A page that scrolls an inner container instead of
the window keeps independent panes.

## Editing

Documents open in tabs. Each tab keeps its text, caret, scroll position and
undo history while another tab is in front. The tab list is remembered and
restored at the next launch, because **Reopen the last tabs** is the default
under **On Launch**; the recovery journal covers unsaved text separately.

When more tabs are open than fit, the strip scrolls horizontally: the arrow
buttons at its right edge move it, a vertical wheel over the strip does the
same, and the active tab is always scrolled back into view. Tabs can be dragged
to a new position (or moved one place with `Alt+Shift+Left` / `Alt+Shift+Right`
while a tab has focus). Right-click a tab for **Close Tab**, **Close Other
Tabs**, **Close Tabs to the Left**, **Close Tabs to the Right**, **Close Other
Unchanged Tabs**, **Close All Tabs**, **Move Tab Left**, **Move Tab Right**,
**Save**, **Save As…** and **Show in Folder**; right-click the empty part of the
strip for **New Tab**, **Close All Tabs** and **Close Other Unchanged Tabs**.
Double-clicking the empty part starts
a new tab. The active tab's name is shown in Semibold and carries an accent edge.
**File › Close Tabs › All Tabs** closes the whole strip, with the usual save
prompt for each dirty tab.

### Unwrap and wrap paragraphs

The editor soft-wraps long lines to the pane, but it cannot undo line breaks
that are in the file. A paragraph hard-wrapped at 80 columns, shown in a pane
narrower than that, leaves a one- or two-word row at the end of every source
line. **Paragraph › Unwrap Paragraph** (`Alt+Shift+Q`) joins each paragraph's
lines into one, so the editor can lay it out at any width. **Paragraph › Wrap
Paragraph** (`Alt+Q`) does the reverse: it fills each paragraph to the **Wrap
column** set under **Preferences › Editor** (80 by default). Both are also in
the editor's right-click menu, above **Format Document**. On macOS they have no
shortcut, because `Option+Q` types a character there.

Both act on the paragraph at the caret, or on every paragraph a selection
touches; select everything to reflow the whole document. One **Undo** restores
the original text. Neither runs on its own: resizing the window never changes
the file.

They work in Markdown, LaTeX, Typst and AsciiDoc, where a single line break
inside a paragraph is a space, and they change only those line breaks. The
rendered document is the same afterwards. Anything that is not running prose
is left exactly as it is: headings, lists' markers, code and verbatim blocks,
math, tables, comments, front matter and the LaTeX preamble. Some line breaks
mean something and are always kept:

- Markdown hard breaks (two trailing spaces or a trailing `\`) and the
  `[!NOTE]` line of an alert;
- LaTeX `\\` breaks, and any line with a `%` comment — joining it would turn
  the next line into part of the comment;
- Typst `\` line breaks and `//` comments;
- AsciiDoc ` +` hard breaks. A paragraph with the `hardbreaks` option, a
  `[verse]` or `[source]` paragraph, an indented (literal) paragraph, or a
  document that sets `:hardbreaks-option:` is not changed at all.

Wrap never puts a word at the start of a line where it would read as markup,
such as `1.` or `-` (a list item) in Markdown, or `term::` in AsciiDoc; such a
line runs past the column instead. When a paragraph is left alone, the status
message names its line and the reason.

### Views and Split

The view can be **Source**, **Split** or **Preview**; Split is the default.
In Split view:

- scrolling either pane moves the other, when **Sync Scroll** is on;
- clicking in the source blinks the matching preview block without scrolling
  the preview;
- clicking in the Markdown, AsciiDoc or Typst Document preview moves the source
  caret without scrolling the source; a single click in Typst's Pages view paints
  the source paragraph that contains the clicked line;
- selecting a word or a range in either pane paints the corresponding text in
  the other without taking the selection; Escape clears the paint. Source
  selections do not scroll the preview; Pages may reveal a preview selection's
  source match. This
  covers Markdown, AsciiDoc, HTML and both Typst views. HTML supports inline
  selections and entities; script-mutated text must still match the render
  snapshot. AsciiDoc and Typst Document can fall back to an anchored containing
  block for substitutions or formulas. Unanchored generated content stays
  unpainted. During an edit the previous preview map is invalid until the fresh
  render arrives. Reduced motion keeps a steady resting mark;
- keyboard movement may reveal the caret's block when it has left the pane;
- **F5 and Ctrl+R do not reload the window.** A reload would discard every open
  tab and every unsaved buffer with no prompt, so those keys are swallowed.

### Scroll sync

With **Sync Scroll** on in Split, both panes follow the same verified text. The
correction is local: it aligns the nearest literal words or blocks in the same
reading region, keeps the motion continuous between nearby pairs, and holds the
last alignment when a formula, a generated line, an image, a page margin or an
ambiguous repeat has no safe counterpart. It never falls back to a global page
fraction, so nothing is sent to a plausible but unrelated place.

Typst Pages follows pages and both columns. Moving from one column to the next
repositions once; scrolling back retains the established column, and a wheel
gesture over a body column chooses the other column explicitly. The correction
works on pages whose canvas has not been painted yet and survives tab switches,
resizes and zoom. HTML follows the guest at document zoom: its own CSS pixels
are converted to host pixels, so a 150% or 300% document does not drift by the
zoom factor. The source and preview still follow only vertical movement; there
is no horizontal sync.

A click or selection levels the other pane with the clicked row. When that pane
is already at the end of its range (the comments and settings at the top of a
Typst or LaTeX file render to nothing, so the first paragraph sits far lower in
the source than in the preview), the clicked pane takes the rest: once the
click sequence has ended, so a double- or triple-click still lands on its word,
the clicked row glides to the height of its counterpart. Any wheel, key or
click before then cancels it, and a leftover under 24 px is not moved.

Scrolling changes offsets only. It never moves the caret, the selection or
focus, and it does not paint correspondence; selecting text does that, and a
pending follow is suspended during a pointer gesture. A re-render, zoom or fit
change keeps the reader's place when the source has not changed, and a normal
tab switch restores it. Exact compiler spans are not available from the CLI
PDF, so arbitrary macro expansion, formulas and generated content may have no
counterpart; the panes then hold rather than guess.
  **File › Reload From Disk** is the explicit way to reread the current file.

The sidebar holds the document outline, Favorites and Recent. The outline
updates as headings change. **Add to Favorites** is on the editor's right-click
menu and on every tab's; favorites stay in the order they were added, opening one
never moves it, and each row's × removes only that entry — there is no Clear All.
A missing favorite stays in the list and explains itself when clicked. Recents
are remembered between runs, up to 100 paths, and the Recent panel scrolls.
**File › Open Recent** lists the newest 20 of those paths, newest first, in the
native menu; **Clear Items** there clears the same history as the sidebar footer
and Preferences. Sidebar width and the editor/preview split are not persisted.

**On Launch** (Preferences › Files) chooses what a new window opens with: the
welcome document, a new file, the most recent file, or **Reopen the last tabs** —
every saved document that was open when MDraft last closed, in the same order
with the same tab active. **Reopen the last tabs** is the default. The list
remembers paths; untitled or unsaved text is restored by the recovery journal
described below, not by the tab list. A file that has since been deleted is
skipped and reported. The **first** launch of a new profile shows the welcome
document once, so a fresh install is introduced before there is anything to
reopen; every launch after that goes straight to the remembered set. When no
saved document was open — including after **Close All Tabs** — the window starts
with one blank **Untitled** tab; the welcome document remains its own On Launch
choice and is always available from **Help › Welcome**. A document named on the
command line still wins over the remembered set. Several paths on one command
line open as tabs, in order, with the last one active.

Starting MDraft again with a document — from a terminal or an “Open with”
command — forwards the path to the running window, brings it forward and opens
a tab instead of starting a second process. A path that is already open is
focused. The installers do not register file associations yet: double-clicking
uses whatever handler the operating system already has until MDraft is chosen
there.

Other editor features:

- **Focus mode** dims every line except the one holding the caret.
- **Typewriter mode** keeps the primary caret near the vertical centre while
  typing or moving it, including wrapped lines. Manual scrolling stays put
  until the next editing/caret action; `F9` turns centering off again.
- **Line height** in the source pane is **Compact** (1.3×), **Normal** (1.5×)
  or **Wide** (1.8×), under **Preferences › Editor**. The preview keeps its own
  reading line height.
- **Auto Save** is opt-in and writes dirty files in place every 20 seconds.
- **Document type.** The status bar names the type after the file name, for
  example `orange-book.typ | Typst`. A saved file is named by its extension:
  `.sty` and `.cls` are LaTeX, and a `.txt` file reads **Plain Text** although
  MDraft edits and previews it as Markdown. An untitled tab is named from its
  content — Markdown, Typst, AsciiDoc, LaTeX, HTML, JSON, CSS or JavaScript — in
  italics, and **Save As** offers that type's extension. Detection waits for a
  pause in typing and never changes how the editor reads the text; hover the
  type to see where it came from.
- **Crash recovery.** Every dirty buffer, including an untitled one, is written
  to a journal beside `settings.json` while you type. If MDraft closes
  unexpectedly, the next launch restores those buffers as dirty tabs and shows a
  notice saying how many came back. Saving the current text or explicitly
  discarding it removes the journal entry. If typing continues during Save or
  Save As, the newer text stays dirty and journaled; a clean launch shows no
  notice. The journal is local, capped at
  64 documents and 16 MiB each, and is never written beside the document.
- **External changes.** If a file changes or is deleted on disk while its tab has
  unsaved text, a notice bar offers **Reload from disk**, **Keep my version** and
  **Save a copy…**. A save is refused until the conflict is resolved. A clean
  buffer still reloads silently if it remains unchanged while the disk read is
  pending. Typing during the read is preserved and leaves a visible conflict.
  Detection compares the file's bytes as well as its modification time and size,
  so an external rewrite of the same length with a restored timestamp is still
  refused. Checking and replacing a file are still separate operations from
  other programs' point of view: the window is narrow and the answer is safe
  (it refuses), but it is not an atomic compare-and-swap.
- **Safe text opening.** Binary files and UTF-32 are refused rather than opened
  with replacement characters. UTF-8, BOM-marked UTF-16LE/BE and round-trippable
  legacy encodings such as Windows-1252 open with their real characters, and the
  status bar names the encoding. Saving writes the same encoding, BOM and line
  endings; a file is decoded only when re-encoding reproduces its bytes exactly.
  If new text contains a character that encoding cannot store, nothing is
  written and MDraft offers **Save a UTF-8 copy…**. A legacy recovered lossy
  buffer keeps its text, pauses Auto Save and offers the same copy route; the
  original is protected.
- **Encoding and line endings.** Click the encoding in the status bar (for
  example `Windows-1252 · CRLF`) or choose **File › Encoding and Line
  Endings…**.
  - **Convert** keeps the text and changes what is written: UTF-8 (recommended),
    UTF-8 with BOM, UTF-16 LE/BE, the current encoding, or any legacy encoding,
    with LF or CRLF line endings. A live check names the first character the
    target cannot store, with a **Go to** link, and blocks the save until it
    fits. **Convert and Save** writes the file at once (unsaved edits included);
    **Save Converted Copy…** writes a copy instead. A disk change since the file
    was opened is a conflict, never an overwrite.
  - When the document declares its encoding — `\usepackage[latin1]{inputenc}`,
    `<meta charset>` or an XML `encoding` — the dialog offers to update the
    declaration in the same step; Ctrl+Z undoes it. For a legacy LaTeX file
    without its own declaration, it reminds you that the preamble and the
    project's other files must match.
  - The dialog reports mixed line endings on disk; saving normalises them.
  - **Reinterpret** reads the file on disk again as another encoding, for when
    automatic detection picked the wrong one. Each encoding shows a preview of
    the lines with accented or non-Latin characters, and encodings that cannot
    read the bytes are hidden. Reinterpreting writes nothing; MDraft detects
    the encoding again the next time it opens the file, so convert afterwards
    to keep the new reading.
  - An untitled document chooses the encoding and line ending of its first
    save.
- **Save As** stays attached to the initiating tab even if another tab becomes
  active. It preserves typing and undo history. A destination already open in
  another tab is refused; choose another name or close that tab first.
- **Save All** (`Ctrl+Alt+S`) writes every dirty buffer that has a path and asks
  for a path for each untitled one. It stops on Cancel, a read-only buffer, an
  unresolved disk change or a failed save, leaves the remaining tabs dirty, and
  never closes a tab.
- **Reopen Closed Tab** (`Ctrl+Shift+T`) restores the most recently closed tab,
  with its caret and undo history. A clean saved file is read from disk again;
  an untitled or discarded buffer comes back as dirty, so no text is lost.
- **Go to Line** (**Navigate › Go to Line…**, `Ctrl+Alt+G`) jumps to a line
  number in the active document. Type the number and press Enter.
- **Go to Heading** (**Navigate › Go to Heading…**, `Ctrl+Alt+H`) opens a
  keyboard-first list of the active document's headings. Type to filter by title,
  level or line; Enter jumps and Escape returns to the editor.
- **Blank Operations** (**Edit › Blank Operations**) cleans pasted or exported
  text. With a selection it acts on the selected lines; with no selection it
  acts on the whole document. *Trim Trailing Space*, *Trim Leading Space* and
  *Trim Leading and Trailing Space* remove spaces and tabs at the line edges.
  *EOL to Space* replaces each line break with a space; *Trim Both and EOL to
  Space* also drops lines that become empty. *TAB to Space* expands each tab to
  the editor's two-space indent. *Space to TAB (All)* turns every run of two
  spaces into a tab and leaves a remainder; *Space to TAB (Leading)* does that
  only at the start of a line. Every operation is one undo step.
- **Lines** (**Edit › Lines**) sorts the selected lines in stable codepoint
  order, removes duplicate lines, or deletes the current line. The same submenu
  keeps Duplicate Line and Move Line Up/Down. **Edit › Multiple Cursors** adds
  Select Next/All Occurrences and Add Cursor Above/Below.
- **Auto-close** inserts `)`, `]`, `}`, `'`, `"` and `` ` `` after the opening
  character, steps over the closer, deletes both with Backspace and wraps a
  selection. HTML tags close in HTML documents and in the inline HTML that
  Markdown and AsciiDoc pass through; Typst gets the pairs only. Both switches
  are under **Preferences › Editor**.
- **Themes** follow the system, or are fixed to light or dark.
- The source pane has eight syntax palettes, each with its own surface rather
  than a single set of token colours.
- **Spellchecking** uses installed operating-system dictionaries and checks
  source prose in Markdown, Typst, AsciiDoc, LaTeX, HTML, JavaScript, JSON and
  CSS. It excludes code, URLs, mathematics and machine-oriented values; code
  and JSON string selection uses conservative heuristics. Preferences let you
  change string checking and optionally check identifier components. A document
  can follow the global language, choose Automatic, or use an installed language;
  HTML language declarations also apply in Automatic mode. Missing dictionaries
  are reported rather than replaced with an unrelated language. Linux supports
  installed UTF-8 Hunspell dictionaries. No dictionary is downloaded.
- Unsaved changes produce **Save / Discard / Cancel**. Escape and dismissal
  cancel, as do Save As cancellation, save failure or unresolved conflicts.
  Cancelling a bulk close keeps every tab; earlier successful saves are retained,
  but earlier Discard choices are not applied. New typing invalidates an older
  close/reload decision. The final native window close still saves window state.
- **Document statistics** are under **Tools › Document Statistics…**: characters
  without line endings, words, estimated tokens, lines and the UTF-8 byte length
  a save would write. With text selected, the same dialog reports the
  selection's words, characters, bytes and range count. The same dialog opens when you
  click the word or token count in the status bar. The numbers come from the
  status bar's incremental counts; the dialog is a snapshot and does not update
  while it is open.
- **Preferences** (**File › Preferences…**, `Ctrl+,`) does not show dead
  controls: every row writes a setting or performs the action it names.

### Settings and application data

MDraft keeps `settings.json`, AI prompt overrides in `ai-prompts.md`, recovery
copies of unsaved buffers in `recovery/`, and downloaded tools in its
application folder. **Preferences › Data › Open Settings Folder** opens it.

**Back Up App Data…** saves one ZIP containing preferences, personal TeX
packages, prompts and current unsaved writing. Downloaded tools and packages
are included unless you uncheck that option. The ZIP is not encrypted and may
contain private writing and paths; store it somewhere private. API keys and
documents saved outside the application folders are not included. Choose a new
file name: backups do not overwrite existing files. The size estimate covers
saved data before compression; unsaved writing is added separately. After
verification, you can show the finished ZIP in its folder.

**Restore Backup…** checks the ZIP and lets you choose which available categories
to restore. Before applying anything, MDraft asks where to save a verified safety
backup of the current data. It then asks about unsaved documents and restarts.
Unsaved writing from the archive becomes recovered copies, never overwrites its
original file, and is available under **Recovered Documents…** until saved or
discarded. Restored files do not reopen automatically: On Launch is set to New
until you change it. Imported AI, post-export commands and native TeX settings
stay off until reviewed. Downloaded files are retained for inspection and need trusted
setup before use; restoring a backup does not download anything.

Backups made by a newer, unsupported format need a compatible version of MDraft.
The ZIP's `README.txt` and the [backup format reference](backup-format.md)
describe manual recovery if the application cannot start.

**Delete All MDraft Data…** asks for confirmation, handles unsaved documents
through the usual Save/Discard/Cancel prompts, and restarts with default
settings. It deletes those files and the WebView cache; API keys in the system
credential store are not removed.

On Windows, the NSIS setup's uninstaller can remove the same folders: tick
**Delete the application data**, which deletes
`%APPDATA%\io.github.bgeneto.mdraft` and
`%LOCALAPPDATA%\io.github.bgeneto.mdraft`. The MSI has no such option, so use
the Preferences action before uninstalling. The portable build keeps its data
in `app-data` beside the executable.

## AI Assistant

The assistant is off by default. To set it up:

1. Open **File › Preferences… › AI Assistant** and enable the assistant.
2. Select **OpenAI-compatible** or **Anthropic**, then enter the provider's
   base URL. For example, a local Ollama server commonly uses
   `http://127.0.0.1:11434/v1` with the OpenAI-compatible option.
3. Enter a model ID or use **Fetch model list** and choose a model. Add an API
   key if your provider requires one; many local servers do not. Saving a key
   also fetches the model list.

The blue button in the source pane opens a searchable palette. Select text,
choose an action and press **Generate**. Once an answer arrives, you can copy
it, replace the selection, insert it below the current paragraph or open it in a
new tab. Available actions include improving, continuing, translating,
summarizing, fixing markup syntax and converting between Markdown, Typst, HTML,
AsciiDoc and LaTeX.
The palette's **History** keeps the ten most recent successful answers for the
current session; it is not saved to disk.

Under **Preferences › AI Assistant**, **Edit prompts…** opens the prompts as a
Markdown document. Save your changes to use them on the next request; **Reset
prompts to defaults** restores the built-in versions. The configurable context
limit controls how much text a request can contain.

Requests send the relevant text and instructions to the endpoint you select.
Hosted providers may charge for requests. **Suggest file names when saving** is
a separate, off-by-default option that can send the opening of an untitled
document to that endpoint. A saved API key uses the operating system's
credential store when available; otherwise, MDraft stores it in an unencrypted
private file beside its settings. The Preferences panel reports which store is
in use.

## Paste, copy and images

Rich text pasted from a browser, word processor or another editor is converted
into the destination document's own markup. A saved file's extension decides
the destination. An unsaved buffer is inferred from its content; if the result
differs from the language the editor is currently using, a notice tells you
which extension to save. **Ctrl/Cmd+Shift+V** bypasses the conversion once and
pastes the clipboard's plain text. Markup that is already written out is read as
the source: into a document of the same format it is pasted exactly as it is (an
HTML snippet into an HTML file, a Markdown list into a Markdown file), and into
another format it is converted from that text — an HTML article pasted into
Markdown becomes Markdown, not literal tags. Only when the copied text is plain
prose does the clipboard's formatted HTML decide the structure.

The converter understands headings, emphasis, highlights, links, lists, tables,
quotes, code, images, footnotes and common maths. When a clipboard offers both
plain text and rich markup, source text in a recognised markup language stays
source unless rich HTML or explicit `text/markdown` carries formatting that the
plain text cannot represent. Formulas that cannot be translated cleanly across
syntaxes keep their original source expression instead of being rewritten
silently. If a conversion fails or the fragment is too large, the plain text is
pasted rather than nothing. Pasting inside a code-fence is left alone.

Copying a selection from a text preview — Markdown, AsciiDoc, HTML, or either
Typst view — sends the selection to other applications; Typst's Pages text layer
is plain text. The AsciiDoc preview also puts the matching AsciiDoc source on the
clipboard as plain text. Copying from the source pane gives plain markup. Typst's
Pages view has a real text layer, so its text can be selected and copied like the
page it shows.

Images can arrive by pasting a bitmap, pasting an image URL, pasting a path to
a local file, dropping image files on the window, or using **Format › Image**.
**Preferences › Image** decides where they go:

| Rule | Destination |
| --- | --- |
| Copy image to `./${filename}.assets` | A folder named after the document |
| Copy image to `./assets` | A shared `assets` folder beside the document |
| Copy image to a custom folder | Your path; a relative one resolves against the document. `${filename}` expands to the document's name |
| Keep the original location | The original path or URL is inserted; nothing is copied |

Imported filenames are sanitised, an existing file is never overwritten, and
the bytes decide the format rather than the URL or clipboard label. WebP and
AVIF are recognised from their bytes and render in the Markdown, AsciiDoc and
HTML previews; Typst 0.15 reads PNG, JPEG, GIF, WebP and SVG, so an AVIF
destination is saved and explained instead of producing a `#image` that cannot
compile. A clipboard bitmap has no original location, so it is always saved.
Remote images inside pasted rich text are downloaded and saved by default;
**Remote Images in Pasted Rich Text** can keep the original URLs instead. The
separate rule for an explicitly pasted image URL can be turned off entirely.

A paste that cannot be turned into a file says why and keeps the address: an
expired session (HTTP 401), a server that returns an HTML page behind a `.png`
name, a timeout or a refused connection all reach you as a notice, and the
document keeps the URL so nothing is lost. `file:///…` addresses, Explorer's
quoted `"C:\My Pictures\a.png"` and `data:image/…` URLs are imported like any
other image.

An unsaved document has no folder, so a rule applies only when it names one that
exists without the document. A URL or local path keeps its original address
(the toast says so); a clipboard bitmap is refused with "Save it first" unless
**Custom Folder** is absolute. Typst and HTML also need a saved document before
they can show a local image, because both resolve images against a root that
only a saved file has.

The application's own network requests are for image downloads, optional
downloads of Pandoc and Typst, and the AI Assistant after it is enabled and used.
An optional filename suggestion can also send text when saving an untitled
document. MDraft makes no request at start-up, sends no telemetry and checks for
no updates. An HTML document's own linked resources are requested by the guest
because its author asked for them.

## Following links

**Ctrl/Cmd+click** a link or an image path in the source to follow it. A right
click offers the same action as **Open Link**, **Open File**, **Open Image** or
**Go to Heading**, with the shortcut beside it. In the preview a plain click
follows a link, and Ctrl/Cmd+click opens an image.

An `http`, `https`, `mailto` or `tel` target opens in the default application; a
`#fragment` scrolls the preview; a Markdown, AsciiDoc, Typst or HTML document
opens in a tab; an image or any other file goes to the OS. A relative target
needs a saved document, and an untitled buffer says so instead of guessing. A
path inside a fenced block or an inline code span is text, not a link.

## The Explorer

**File › Open Folder…** (`Ctrl+Shift+O`) shows a folder's documents in the
sidebar's **Explorer** tab (`Ctrl+Shift+4`).
- Folders open lazily, one level at a time, and the document on screen is
  highlighted.
- Click or press Enter to open a document. Other files (PDFs, images) open
  with the system.
- **Filter files** at the top of the Explorer finds a file anywhere in the
  folder, including inside folders you have not opened. Type a few letters
  of its name or path: `amb` finds `config/ambientes.tex`, `conf/tex` matches
  a folder and then a name, several words must all match, and accents and
  case are ignored. Matches are shown with their folders open and the typed
  letters highlighted. Enter opens the best match, Down moves into the
  results, and Escape clears the filter and restores the tree as it was. In
  the tree, `/` or `Ctrl+F` returns to the filter box.
- The tree is keyboard-operable: the arrow keys move, expand and collapse;
  Home and End jump; typing a name's first letters moves to it (one letter
  pressed again moves to the next name starting with it); Shift+F10 or the
  context-menu key opens a row's menu.
- Hidden entries, version-control and build folders, and TeX auxiliary files
  (`.aux`, `.log`, `.synctex.gz`, …) are hidden until you choose **Show
  all**.
- MDraft has no file watcher. The tree and the filter re-read the folder when
  the window regains focus, after you save, and when you press **Refresh**.
  The filter reads file names only, never their contents, and in a very large
  folder it says when it could search only part of it.

The folder is remembered until **File › Close Folder**. The Explorer only
lists files: it never moves, renames, deletes or writes anything, and it never
follows a symbolic link.

**Main document.** In a LaTeX project, right-click a `.tex` file and choose
**Set as Main Document** to compile chapters through it. The choice is
remembered for that folder. Without one, a chapter opened on its own compiles
through the single main file whose `input`/`include` chain reaches it.
If several do, MDraft asks you to choose. A `% !TeX root = main.tex` line in
the chapter takes precedence over both. See [LaTeX](latex.md) for the full
order.

## Export

The short version: **HTML**, **PDF** and **Print** need no extra tools;
**PDF (opens browser)** needs only a browser; **DOCX**, **ODT**, **EPUB**,
LaTeX, reStructuredText, AsciiDoc, RTF, Textile, MediaWiki and OPML use pandoc;
**PDF (via Typst)** uses pandoc with the Typst compiler for Markdown, AsciiDoc
and HTML, and Typst directly for a `.typ` document.

A `.tex` document is the exception to that summary in one place: **File ›
Export › PDF** writes the PDF its own LaTeX preview compiled — with the bundled
engine or the installed distribution — so it needs neither pandoc nor Typst. Every other format for LaTeX goes through pandoc's
LaTeX reader, and **File › Export › More Pandoc Formats…** offers the rest of the
installed pandoc's writers — around 77 of them — in a searchable list. A
conversion reads the project snapshot the preview compiled, so unsaved edits in
the root and in included chapters reach the export.

Exports use the document text and identity captured when the command begins.
Switching tabs while a picker or renderer is working does not change which
document is exported; subsequent typing stays in the editor for the next export.
Local images and links are rewritten into destinations a browser or the native
writer can follow, and the print document waits for its fonts and figures before
printing. **File › Export › PDF…** writes the file directly through WebView2 or
WebKitGTK; **File › Print…** (`Ctrl+P`) opens the platform print dialog. The
browser handoff remains for scripted HTML and hosts without a print API.

A warning — an image that could not be fetched, a resource a printout lost, a
pandoc complaint — appears in the same brief toast a save uses and clears itself.
There is nothing to acknowledge: the file was written. Only a failure that stops
the export opens a dialog.

**Preferences › Export** shows whether pandoc and Typst are installed, offers to
install or update either, and has one button per tool that opens its folder in
the system file manager — the install path itself is not printed. **Preferences
› LaTeX** holds the bundled engine's cache size, its ceiling and Clear cache,
and the separate **Installed TeX distribution** group: Find or Browse, Validate,
the engine choice and the explicit switch. The installed backend is off by
default. It is a separate program: it runs with your permissions and may use the
network to install its own packages, while shell escape stays disabled.

See [Export and conversion](export.md) for the exact directions, dependencies,
configuration and fidelity notes.

## Keyboard shortcuts

`Ctrl` is the modifier on the Windows and Linux builds. macOS builds, when
built from source, use `Cmd` where the application registers `CmdOrCtrl`.

| Action | Shortcut |
| --- | --- |
| New / Open / Save | `Ctrl+N` / `Ctrl+O` / `Ctrl+S` |
| Save As | `Ctrl+Shift+S` |
| Save All | `Ctrl+Alt+S` |
| Print | `Ctrl+P` |
| Close tab / reopen closed tab | `Ctrl+W` / `Ctrl+Shift+T` |
| Next / previous tab | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| Move focused tab left / right | `Alt+Shift+Left` / `Alt+Shift+Right` |
| Tab context menu | `Shift+F10` (or the Menu key) |
| Preferences (File › Preferences…) | `Ctrl+,` |
| Find / Find and Replace | `Ctrl+F` / `Ctrl+H` |
| Find next / previous | `F3` / `Shift+F3` |
| Select next occurrence | `Ctrl+D` |
| Go to line / heading | `Ctrl+Alt+G` / `Ctrl+Alt+H` |
| Paste without formatting | `Ctrl+Shift+V` |
| Source only | `Ctrl+/` |
| Toggle sidebar | `Ctrl+Shift+L` |
| Outline / Favorites / Recent / Explorer | `Ctrl+Shift+1` / `Ctrl+Shift+2` / `Ctrl+Shift+3` / `Ctrl+Shift+4` |
| Open Folder | `Ctrl+Shift+O` |
| Bold / Italic / Strikethrough | `Ctrl+B` / `Ctrl+I` / `Alt+Shift+5` |
| Inline code | `Ctrl+Shift+backtick` |
| Link / Image | `Ctrl+K` / `Ctrl+Shift+I` |
| Inline / block equation | Insert menu / `Ctrl+Shift+M` |
| Headings 1–6 / Normal | `Ctrl+1` … `Ctrl+6` / `Ctrl+0` |
| Promote / demote heading | `Ctrl+=` / `Ctrl+-` |
| Blockquote / code block / table | `Ctrl+Shift+Q` / `Ctrl+Shift+K` / `Ctrl+T` |
| Bulleted / numbered / task list | `Ctrl+Shift+]` / `Ctrl+Shift+[` / `Ctrl+Shift+X` |
| Indent / outdent | `Tab` / `Shift+Tab` |
| Wrap / unwrap paragraph | `Alt+Q` / `Alt+Shift+Q` (none on macOS) |
| Focus / typewriter mode | `F8` / `F9` |
| Zoom in / out / reset | `Ctrl+Shift+=` / `Ctrl+Shift+-` / `Ctrl+Alt+0` |
| Full screen | `F11` |

Zoom applies to the preview only, in every format; the source keeps the Editor
font size preference. `Ctrl+wheel` over the preview zooms it too; over the
editor it does nothing. In Source-only there is no preview, so zoom shortcuts
show a note instead. Zoom scales text, images, diagrams and Typst/LaTeX pages
together. Reset returns to 100% and leaves Content
Width and the base editor/preview font sizes alone; the percentage appears in
the status bar while it differs from 100%.

## Limitations and troubleshooting

- **No typst?** `.typ` previews and PDF through Typst need the compiler. On
  Windows and Linux, **Tools › Optional Tools…** installs it into MDraft's own
  data folder. On macOS, automatic installation is unavailable; use your package
  manager or the official download page, and MDraft finds `typst` on `PATH`.
- **No pandoc?** DOCX, ODT, EPUB and the other pandoc formats need it. Use
  **Tools › Optional Tools…**, which installs into MDraft's own data folder; a
  copy on `PATH` is also found. A missing format row is still clickable and opens
  the same setup dialog, then continues the export.
- **PDF and Print are in-app; the browser route is the fallback.** WebView2 and
  WebKitGTK provide the print APIs; MDraft renders the light article into a
  hidden, script-free surface and writes the PDF there. **PDF (opens browser)**
  hands the same article to the system browser and asks you to choose "Save as
  PDF"; it is used for scripted HTML and hosts without a print API. The browser
  copy waits for its images and fonts and lists any resource that failed.
- **The native PDF and Print commands are for Markdown, AsciiDoc and static
  HTML.** For a `.typ` document, use **PDF (via Typst)**; its PDF is compiled
  directly. To turn a Typst document into DOCX or ODT, pandoc is given Typst's
  HTML output, so page layout is lost.
- **Pandoc cannot carry everything.** The Markdown extensions `[TOC]` and the
  GitHub alert markers have no pandoc equivalent and appear literally in DOCX,
  ODT and LaTeX output. An AsciiDoc document is rendered by Asciidoctor before
  pandoc sees it, so attributes, conditionals and `include::` are resolved, but
  an Asciidoctor PDF theme is not applied to the Typst layout. A `:toc:` arrives
  as a static contents list; add `--toc` to the format's Extra Arguments for
  pandoc's numbered table of contents.
- **A Markdown or AsciiDoc HTML export fetches one stylesheet.** KaTeX's layout
  rules and fonts come from jsDelivr in the exported file, so its mathematics
  renders in a browser. The editor itself makes no such request.
- **The preview is re-rendered as a whole.** Rendering is debounced (200 ms for
  Markdown, 250 ms for AsciiDoc, 300 ms for HTML) and very large documents cost
  proportionally more on each pause.
- **No WYSIWYG editing.** The source stays visible; the rendered page is beside
  it. There is no auto-update, no image upload to a remote host, and no
  community CSS theme format.
- **macOS is not published.** The source has a macOS bundle configuration and
  uses the native spell checker, but the release page currently has Windows and
  Linux builds only.

### Linux startup on Wayland

Some Wayland systems can abort before the window appears with
`Error 71 (Protocol error) dispatching to Wayland display`. MDraft enables the
WebKitGTK DMA-BUF workaround on Wayland before GTK starts. Set
`MDRAFT_WEBKIT_DMABUF=0` to opt out, or `MDRAFT_WEBKIT_DMABUF=1` to explicitly
enable it. If the window still does not appear, try:

```bash
WEBKIT_DISABLE_DMABUF_RENDERER=1 mdraft notes.md
```

For a desktop entry, copy the installed file into your own applications folder
and add the environment assignment to its command:

```bash
mkdir -p ~/.local/share/applications
cp /usr/share/applications/mdraft.desktop ~/.local/share/applications/
# Edit the copy so its Exec line reads:
# Exec=env WEBKIT_DISABLE_DMABUF_RENDERER=1 mdraft %F
update-desktop-database ~/.local/share/applications
```

### Read Aloud on Linux

Read Aloud uses speech-dispatcher and an installed synthesizer. On Debian or
Ubuntu, install and test them with:

```bash
sudo apt install speech-dispatcher espeak-ng
spd-say "Hello"
```

On other distributions, use the equivalent packages. MDraft does not download
or bundle voices.
