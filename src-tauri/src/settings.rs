//! Persisted application settings and the shared application state.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime};

use crate::ai::limits::clamp_context_tokens;

/// Maximum number of entries kept in the persisted "recent files" list.
///
/// The sidebar renders all of these and scrolls. The File › Open Recent submenu
/// shows only the newest entries; its smaller limit lives in `menu.rs`. Keeping
/// the history longer than the menu is deliberate: clearing the menu's limit
/// would throw away paths the sidebar can still offer.
pub(crate) const MAX_RECENT: usize = 100;

/// Maximum number of documents kept in the persisted "favorites" list.
///
/// Favorites are deliberate choices, so the list never evicts an entry to make
/// room. Adding a fifty-first favorite fails with a message naming the limit,
/// which is the only honest answer: silently dropping the oldest one would lose
/// a path the reader asked to keep. The frontend and the settings loader both
/// enforce the same ceiling.
pub(crate) const MAX_FAVORITES: usize = 50;

/// Maximum number of documents remembered as "the tabs that were open".
///
/// The frontend deduplicates and caps the list it writes; this is the second
/// line of defence for a hand-edited or older `settings.json`, the same way
/// [`MAX_RECENT`] guards the recent list. Twenty is the agreed ceiling: enough
/// for a realistic working set, small enough that restoring stays a few reads.
pub(crate) const MAX_LAST_TABS: usize = 20;

/// Maximum number of palette actions whose usage is remembered.
///
/// The catalog has fifteen actions today and the palette shows three; this is
/// a storage guard for a hand-edited or older file, not a reader-facing limit.
/// The frontend drops ids this build does not know and prunes what has decayed
/// to nothing; this side only refuses to grow the list without bound.
pub(crate) const MAX_AI_USAGE_ENTRIES: usize = 32;

/// One palette action's usage weight behind the *Most used* group.
///
/// The frontend owns the decay rule and the ranking (`src/ai/usage.ts`); this
/// shape only has to round-trip what it wrote. `score` is the decayed count and
/// `at` the Unix millisecond timestamp that score belongs to, so a stale entry
/// can be aged without another write.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AiActionUsage {
    /// An id from the frontend catalog. An unknown one is ignored there, not
    /// rejected here: Rust has no second copy of the action list to drift.
    pub id: String,
    pub score: f64,
    pub at: u64,
}

/// One pandoc export target: how to invoke pandoc, and what to do afterwards.
///
/// `arguments` is a token list, not a shell string, and four placeholders are
/// substituted before it runs:
///
/// | Placeholder | Expands to |
/// | --- | --- |
/// | `${inputPath}` | the document's path, empty for an untitled document |
/// | `${outputPath}` | the file the user chose to write |
/// | `${styleReference}` | the reference/style file, empty when unset |
/// | `${pdfEngine}` | `--pdf-engine=<path>` when a PDF engine was found, else empty |
///
/// **A token whose placeholder expanded to nothing is dropped entirely**, so
/// `--reference-doc=${styleReference}` simply disappears when no reference file
/// has been chosen. Without that rule the defaults would have to either omit the
/// option or pass an empty one, and pandoc rejects both.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportFormat {
    pub id: String,
    pub label: String,
    /// Without the dot, as the file dialog wants it.
    pub extension: String,
    pub arguments: String,
    /// Appended verbatim after `arguments`, for one-off tweaks.
    pub extra_arguments: String,
    pub style_reference: String,
}

impl Default for ExportFormat {
    fn default() -> Self {
        Self {
            id: String::new(),
            label: String::new(),
            extension: String::new(),
            arguments: "-s -o ${outputPath}".into(),
            extra_arguments: String::new(),
            style_reference: String::new(),
        }
    }
}

impl ExportFormat {
    fn new(id: &str, label: &str, extension: &str, arguments: &str) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            extension: extension.into(),
            arguments: arguments.into(),
            ..Self::default()
        }
    }
}

/// The markdown dialect the editor writes, as a pandoc `-f` value.
///
/// Pandoc's `markdown` reader has `tex_math_dollars` on by default but both
/// backslash forms off, and the difference is not cosmetic: with the extensions
/// missing, `\(a^2 + b^2 = c^2\)` does not come out as a formula, it comes out
/// as the escaped literal text `(a\^{}2 + b\^{}2 = c\^{}2)` — the backslash
/// reads as a Markdown escape rather than as a delimiter.
///
/// The editor renders `\(…\)` and `\[…\]` (see `markdown.ts`), so the exporter
/// has to accept them too, or a document would look right in the preview and
/// wrong in every file it produced.
const PANDOC_INPUT: &str = "-f markdown+tex_math_single_backslash+tex_math_double_backslash";

/// The export targets offered before the user edits anything.
///
/// Deliberately excludes HTML: that one is written by the application itself and
/// needs neither pandoc nor a LaTeX installation. The list mirrors what a
/// markdown editor is normally expected to produce, not the full set pandoc can
/// emit — the arguments are editable, so anything else is a few keystrokes away.
///
/// The text formats pass `--wrap=none`. Pandoc hard-wraps prose at 72 columns by
/// default, which is wrong for a writing tool: it puts line breaks inside
/// sentences, so every later edit shows as a spurious diff.
/// Serde helpers.
///
/// The typography font fields default to the empty string rather than to a stack,
/// because the stacks live in `src/fonts.ts` beside the reasoning for each one.
/// Empty means "whatever the built-in default for that role is", which is also
/// what makes a settings file written before a role existed still load.
/// The preview opens on the flowing document, not the printed page.
fn default_typst_view() -> String {
    "document".to_string()
}

/// The LaTeX package cache ceiling, in MiB.
///
/// 512 MiB holds a long book's packages and fonts with room to spare; 256 MiB,
/// the experiment's figure, was the default until 2026-11 and evicted files a
/// book needed again on the next compile. The reader can lower or raise it in
/// Preferences.
fn default_latex_cache_limit() -> u32 {
    512
}

/// The default before 2026-11, raised once by [`raise_old_cache_default`].
const OLD_LATEX_CACHE_DEFAULT_MB: u32 = 256;

/// Raise a cache ceiling still at the old default, once.
///
/// A stored 256 is almost always the old default written back, not a choice,
/// and it is too small for a book. `latex_cache_default_raised` records that
/// the raise ran, so a reader who sets 256 again afterwards keeps it.
fn raise_old_cache_default(settings: &mut Settings) {
    if settings.latex_cache_default_raised {
        return;
    }
    if settings.latex_cache_limit_mb == OLD_LATEX_CACHE_DEFAULT_MB {
        settings.latex_cache_limit_mb = default_latex_cache_limit();
    }
    settings.latex_cache_default_raised = true;
}

/// The installed backend's default engine choice.
///
/// `auto` reads only the `% !TEX program` allowlist and otherwise prefers
/// XeLaTeX on a new install, or LuaLaTeX for a settings file written before
/// that change (see [`Settings::latex_native_prefers_xelatex`]).
fn default_native_engine() -> String {
    "auto".into()
}

/// The range the cache ceiling is clamped to.
pub const LATEX_CACHE_MIN_MB: u32 = 32;
pub const LATEX_CACHE_MAX_MB: u32 = 4096;

/// Keep a hand-edited or stale cache ceiling inside the supported range.
///
/// A zero would make every compile re-download and fail as soon as one package
/// exceeded the limit; an enormous value would turn the cache into a second
/// document folder. Clamping is friendlier than refusing to load the file.
fn clamp_latex_cache_limit(mb: u32) -> u32 {
    mb.clamp(LATEX_CACHE_MIN_MB, LATEX_CACHE_MAX_MB)
}

/// The source pane's line spacing.
///
/// `normal` is the 1.5 established when the default was tightened; Compact and
/// Wide are opt-in adjustments chosen in Preferences. The names, not a
/// multiplier, are what a settings file stores, so a hand-edited value cannot
/// produce an invalid CSS line height.
/// The column Wrap Paragraph fills to. Additive, so an older settings file loads
/// with the conventional 80.
fn default_wrap_column() -> u32 {
    80
}

/// The range Wrap Paragraph accepts; a hand-edited value is clamped on load and
/// save so the editor never fills to a column it cannot honour.
const WRAP_COLUMN_MIN: u32 = 20;
const WRAP_COLUMN_MAX: u32 = 200;

fn clamp_wrap_column(column: u32) -> u32 {
    column.clamp(WRAP_COLUMN_MIN, WRAP_COLUMN_MAX)
}

fn default_editor_line_height() -> String {
    "normal".to_string()
}

/// Whether the caret blinks.
///
/// Windows and macOS draw a blink cheaply; WebKitGTK's compositor keeps
/// repainting while it runs, which measured ~9% of one core with a large
/// document. A fresh Linux profile therefore starts with a solid caret, and
/// Preferences › Editor can turn the blink back on.
fn default_cursor_blink() -> bool {
    !cfg!(target_os = "linux")
}

fn default_ai_provider() -> String {
    "openai".to_string()
}

/// Read Aloud's speaking rate. 1.0 is the synthesiser's own pace; the panel
/// offers 0.5–2.0, and a hand-edited file is clamped where it is used.
fn default_read_aloud_rate() -> f64 {
    1.0
}

fn default_ai_base_url() -> String {
    "https://api.openai.com/v1".to_string()
}

/// The assistant's document-context budget, in approximate tokens.
///
/// The value is clamped when it is loaded and when it is saved; the Preferences
/// row offers the same range. The estimator is the status bar's, not a second
/// per-model tokenizer.
fn default_ai_context_tokens() -> usize {
    crate::ai::limits::DEFAULT_AI_CONTEXT_TOKENS
}

fn default_true() -> bool {
    true
}

fn default_rich_paste_images() -> String {
    // A pasted page is content the reader asked to bring in; downloading it is
    // the default, and one select changes it to keeping the URL.
    "download".to_string()
}

fn default_body_font_size() -> u32 {
    16
}

fn default_zoom_level() -> u32 {
    100
}

fn default_spellcheck_language() -> String {
    "auto".to_string()
}

fn default_spellcheck_string_mode() -> String {
    "human".into()
}

/// KaTeX draws every formula at 1.21em. The default scales that down to sit
/// with the prose; 100 is KaTeX's own ratio, kept as the upper bound's anchor.
fn default_math_font_scale() -> u32 {
    95
}

/// Code is drawn at 86% of the prose for a block and 88% for an inline span.
/// The default keeps those ratios; a reader who wants a listing to match the
/// paragraph raises it to about 116.
fn default_code_font_scale() -> u32 {
    100
}

pub fn default_export_formats() -> Vec<ExportFormat> {
    let args = |rest: &str| format!("{PANDOC_INPUT} {rest}");
    vec![
        ExportFormat::new(
            "pdf",
            "PDF (via Typst)",
            "pdf",
            &args("-s -o ${outputPath} ${pdfEngine}"),
        ),
        ExportFormat::new(
            "docx",
            "Word (.docx)",
            "docx",
            &args("-s -o ${outputPath} --reference-doc=${styleReference}"),
        ),
        ExportFormat::new(
            "odt",
            "LibreOffice / OpenDocument (.odt)",
            "odt",
            &args("-s -o ${outputPath} --reference-doc=${styleReference}"),
        ),
        ExportFormat::new(
            "latex",
            "LaTeX",
            "tex",
            &args("-s -t latex -o ${outputPath} --wrap=none"),
        ),
        ExportFormat::new(
            "rst",
            "reStructuredText",
            "rst",
            &args("-s -t rst -o ${outputPath} --wrap=none"),
        ),
        ExportFormat::new(
            "asciidoc",
            "AsciiDoc",
            "adoc",
            &args("-s -t asciidoc -o ${outputPath} --wrap=none"),
        ),
        ExportFormat::new(
            "epub",
            "EPUB",
            "epub",
            &args("-s -o ${outputPath} --css=${styleReference}"),
        ),
        ExportFormat::new("rtf", "RTF", "rtf", &args("-s -o ${outputPath}")),
        ExportFormat::new(
            "textile",
            "Textile",
            "textile",
            &args("-s -t textile -o ${outputPath} --wrap=none"),
        ),
        ExportFormat::new(
            "mediawiki",
            "MediaWiki",
            "wiki",
            &args("-s -t mediawiki -o ${outputPath} --wrap=none"),
        ),
        ExportFormat::new("opml", "OPML", "opml", &args("-s -t opml -o ${outputPath}")),
    ]
}

/// Sizes and choices remembered for one typography preset.
///
/// Every field is a diff from the preset's built-in value, not a complete
/// snapshot. `None` means "use the preset's own value", so a later release can
/// still improve a part of a preset the reader never touched. The four sizes
/// and the four faces are the active top-level settings when the preset is in
/// use; the map is consulted when a preset is selected.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PresetOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_font: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_font: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading_font: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_font: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_font_size: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_font_size: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub math_font_scale: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_font_scale: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ligatures_in_code: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tabular_figures: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oldstyle_figures: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slashed_zero: Option<bool>,
    /// Decimal multiplier or legacy name. The frontend validates the range
    /// and falls back to the preset default for unknown strings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_line_height: Option<String>,
}

/// One folder's explicit main LaTeX document.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderMainDocument {
    pub folder: String,
    pub path: String,
}

/// Folders whose main document is remembered; the oldest choice is dropped.
pub const MAX_MAIN_DOCUMENTS: usize = 50;

/// One LaTeX project's bundled engine, chosen from the status-bar engine chip
/// (stage 6.2 of docs/architecture.md). Keyed by the
/// main document, so two projects in one workspace keep their own engines.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEngine {
    pub main: String,
    pub engine: String,
}

/// Projects whose engine is remembered; newest first, the oldest is dropped.
pub const MAX_PROJECT_ENGINES: usize = 50;

/// The bundled engine on a new install. XeLaTeX starts faster and its format
/// is smaller than LuaLaTeX's.
fn default_bundled_engine() -> String {
    "xelatex".into()
}

/// The bundled engine for a settings file written before the field existed.
///
/// LuaLaTeX was the only engine then, so those documents keep compiling with
/// it; only a new install starts on [`default_bundled_engine`].
fn legacy_bundled_engine() -> String {
    "lualatex".into()
}

/// An engine name the bundled compiler knows, or None.
fn bundled_engine_name(value: &str) -> Option<&'static str> {
    match value {
        "lualatex" => Some("lualatex"),
        "pdflatex" => Some("pdflatex"),
        "xelatex" => Some("xelatex"),
        _ => None,
    }
}

/// Unknown engine names are dropped rather than handed to the compiler.
fn normalize_engines(settings: &mut Settings) {
    if settings.latex_bundled_engine != "auto"
        && bundled_engine_name(&settings.latex_bundled_engine).is_none()
    {
        settings.latex_bundled_engine = default_bundled_engine();
    }
    settings
        .latex_project_engines
        .retain(|entry| bundled_engine_name(&entry.engine).is_some() && !entry.main.is_empty());
    settings.latex_project_engines.truncate(MAX_PROJECT_ENGINES);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpellDocumentLanguage {
    pub path: String,
    pub language: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// "system" | "light" | "dark"
    pub theme: String,
    /// "source" | "split" | "preview"
    pub view_mode: String,
    /// "outline" | "favorites" | "recent" | "explorer"
    pub sidebar_tab: String,
    pub sidebar_visible: bool,
    pub sync_scroll: bool,
    pub show_status_bar: bool,
    pub focus_mode: bool,
    pub typewriter_mode: bool,
    /// Blink the caret. Off leaves a solid caret; on WebKitGTK the animation
    /// keeps the compositor busy, so a fresh Linux profile starts with it off.
    #[serde(default = "default_cursor_blink")]
    pub cursor_blink: bool,
    pub editor_font_size: u32,
    /// View zoom percentage. 100 is the base size; the base font sizes above
    /// stay the reader's preference. Additive, so older files load at 100.
    #[serde(default = "default_zoom_level")]
    pub zoom_level: u32,
    /// Maximum content width in pixels; 0 means full width.
    pub editor_max_width: u32,
    /// "compact" | "normal" | "wide"; line spacing in the source pane.
    #[serde(default = "default_editor_line_height")]
    pub editor_line_height: String,
    /// Wrap Paragraph fills prose to this column (20–200).
    #[serde(default = "default_wrap_column")]
    pub wrap_column: u32,

    // ---- Preferences: Typography -----------------------------------------
    //
    // Each font value is a complete CSS font stack, not a family name, so a
    // reader can write `"Source Serif 4", Charter, Georgia, serif` and be
    // understood. The application never parses these; it publishes them as CSS
    // variables and lets the webview do the cascade. An empty string means
    // "use the built-in default for that role", which is what keeps an older
    // settings file working after a role is added.
    #[serde(default)]
    pub source_font: String,
    #[serde(default)]
    pub body_font: String,
    #[serde(default)]
    pub heading_font: String,
    #[serde(default)]
    pub code_font: String,
    /// Prose size in the preview, in pixels. The editor has its own, above.
    #[serde(default = "default_body_font_size")]
    pub body_font_size: u32,
    /// Scale applied to KaTeX's mathematics, as a percentage.
    ///
    /// KaTeX sets `.katex` at 1.21em of the surrounding text, so a formula is a
    /// fifth larger than the prose beside it; roughly 83% makes the two match,
    /// and 100 leaves KaTeX's own ratio alone. The Preferences field limits the
    /// range to 70–130. A hand-edited file is not clamped on load: silently
    /// rewriting a value the reader typed is worse than drawing it oddly, and
    /// the same rule applies to every other size in this struct.
    #[serde(default = "default_math_font_scale")]
    pub math_font_scale: u32,
    /// Scale applied to fenced and inline code, as a percentage.
    ///
    /// Code is drawn at 86% of the prose size for a block and 88% for an inline
    /// span, because a monospaced face reads larger at the same nominal size.
    /// This multiplies those ratios the way `math_font_scale` multiplies
    /// KaTeX's: 100 keeps the built-in ratio, and about 116 makes a block match
    /// the prose. The Preferences field limits the range to 70–130, and a
    /// hand-edited value is not clamped on load, for the same reason as the
    /// sizes above.
    #[serde(default = "default_code_font_scale")]
    pub code_font_scale: u32,
    /// Sizes and choices remembered per typography preset, keyed by preset id.
    ///
    /// The top-level fields above are the active values. This map is only
    /// consulted when a preset is selected; a missing entry means the preset has
    /// never been adjusted and starts at its built-in values.
    #[serde(default)]
    pub preset_overrides: BTreeMap<String, PresetOverride>,
    /// The preset the reader is working in, or empty for a file written before
    /// this field existed.
    ///
    /// Empty is not "System": the frontend detects a matching built-in from the
    /// live values, which keeps an older file showing the preset it was using.
    /// A stored id wins over detection, so editing a face no longer changes the
    /// picker to Custom. The id is stable (`system`, `superfamily`, `custom`,
    /// …), never a label.
    #[serde(default)]
    pub typography_preset: String,
    #[serde(default)]
    pub ligatures_in_code: bool,
    #[serde(default = "default_true")]
    pub tabular_figures: bool,
    #[serde(default)]
    pub oldstyle_figures: bool,

    /// How a `.typ` document is drawn in the preview.
    ///
    /// `document` shows the compiler's HTML export — flowing, styled, selectable —
    /// and `pages` shows the rendered pages. Neither is enough alone: the document
    /// view cannot express layout, and the page view cannot reflow or be read as
    /// text. Defaults to `document` because reading is what a preview is for.
    #[serde(default = "default_typst_view")]
    pub typst_view: String,
    #[serde(default = "default_true")]
    pub typst_auto_compile: bool,
    /// Opt-in persistent in-memory Typst incremental service in `app_data_dir`.
    /// Defaults to false and falls back cleanly to stock CLI `typst` when
    /// disabled, missing, or unresponsive.
    #[serde(default)]
    pub typst_incremental_service: bool,
    #[serde(default)]
    pub slashed_zero: bool,
    /// Editor syntax palette id, or "auto" to follow the application theme.
    pub syntax_theme: String,
    pub recent_files: Vec<String>,
    /// Paths the reader marked with **Add to Favorites**.
    ///
    /// Append-only, unlike `recent_files`: opening a favorite does not move it,
    /// and the order is the order the reader added them. The same path identity
    /// rule as Recent applies, so Windows case and separator differences do not
    /// create two rows. [`MAX_FAVORITES`] is a refusal point, not an eviction
    /// point: a favorite is a deliberate choice.
    #[serde(default)]
    pub favorites: Vec<String>,
    /// The folder the Explorer lists (Track W). A view and a default, never a
    /// permission: see docs/architecture.md. A missing
    /// folder is reported by the Explorer, not cleared silently.
    #[serde(default)]
    pub workspace_folder: Option<String>,
    /// Show hidden entries, build folders and TeX auxiliary files in the Explorer.
    #[serde(default)]
    pub explorer_show_all: bool,
    /// The reader's **Set as Main Document** choice per workspace folder
    /// (main-document rule 2). At most [`MAX_MAIN_DOCUMENTS`] folders.
    #[serde(default)]
    pub latex_main_documents: Vec<FolderMainDocument>,
    /// The bundled engine when neither a magic comment nor the project names
    /// one: "xelatex" (the default on a new install), "lualatex" (kept by a
    /// file written before the field existed, so its documents do not change),
    /// "pdflatex" or "auto" (the preamble detector).
    #[serde(default = "legacy_bundled_engine")]
    pub latex_bundled_engine: String,
    /// Per-project engine choices; at most [`MAX_PROJECT_ENGINES`].
    #[serde(default)]
    pub latex_project_engines: Vec<ProjectEngine>,
    pub last_directory: Option<String>,
    /// Paths of the tabs that were open when the window last closed.
    ///
    /// Written by the frontend whenever the saved set changes, and read at boot
    /// when `on_launch` is `"tabs"`. Only documents with a path appear here:
    /// an untitled buffer has nothing to remember. Order is the tab order.
    #[serde(default)]
    pub last_tabs: Vec<String>,
    /// The path of the tab that should come back active, or `None` for the first.
    #[serde(default)]
    pub last_active_tab: Option<String>,

    // ---- Preferences: LaTeX ----------------------------------------------
    /// Whether the reader has enabled the experimental LuaLaTeX engine.
    ///
    /// This lives in `settings.json` rather than in a marker file beside the
    /// cache, so a portable build and a settings backup carry it. The cache
    /// directory holds only downloaded bytes; turning the switch off leaves it
    /// inert and stops the `mdraft-tex` scheme from serving anything.
    #[serde(default)]
    pub latex_enabled: bool,
    #[serde(default = "default_true")]
    pub latex_auto_compile: bool,
    /// The ceiling for the downloaded TeX package cache, in MiB.
    ///
    /// Least-recently-used entries are evicted to stay under it. Clamped to a
    /// range a reader cannot set to something that would make a compile fail
    /// opaquely: too small and every compile re-downloads, too large and the
    /// cache stops being a cache.
    #[serde(default = "default_latex_cache_limit")]
    pub latex_cache_limit_mb: u32,

    /// Whether the one-time raise of the old 256 MiB default has run. Absent
    /// from a file written before it existed, which is what triggers it.
    #[serde(default)]
    pub latex_cache_default_raised: bool,

    /// Whether the reader chose an installed TeX distribution.
    ///
    /// Separate from [`Self::latex_enabled`] on purpose: the bundled engine and a
    /// local installation are different trust boundaries, and a reader who turned
    /// one off must not lose the other. Off by default.
    #[serde(default)]
    pub latex_native_enabled: bool,
    /// The validated binary directory of the installed distribution.
    ///
    /// `None` until a validation committed one. Only a directory that compiled a
    /// probe document is written here.
    #[serde(default)]
    pub latex_native_root: Option<String>,
    /// `"auto"`, `"lualatex"`, `"pdflatex"` or `"xelatex"`.
    ///
    /// Auto recognises only the `% !TEX program` allowlist; an explicit choice
    /// always wins and is verified again when a job starts.
    #[serde(default = "default_native_engine")]
    pub latex_native_engine: String,
    /// Whether `auto` falls back to XeLaTeX before LuaLaTeX.
    ///
    /// True on a new install. Absent from a file written before XeLaTeX became
    /// the default, which keeps that reader's LuaLaTeX fallback.
    #[serde(default)]
    pub latex_native_prefers_xelatex: bool,
    /// A TeX Live installation inside a WSL distribution, when that is the
    /// selected native engine (Windows only). Exclusive with
    /// [`Self::latex_native_root`]: a validation of one clears the other.
    #[serde(default)]
    pub latex_native_wsl: Option<crate::latex_native::wsl::WslInstallation>,
    /// Registered local TEXMF libraries, in search order. Owned by the
    /// `latex_texmf_*` commands; a whole-object save keeps the stored value.
    #[serde(default)]
    pub latex_texmf_roots: Vec<crate::latex_texmf::TexmfRoot>,

    // ---- Preferences: Files ----------------------------------------------
    /// "welcome" | "new" | "last" | "tabs"
    ///
    /// Defaults to `"tabs"`: a reader who closes the window and opens it again
    /// gets the documents they were working on, not a welcome page they have
    /// already read. A profile with nothing remembered falls back to one blank
    /// tab, which is what `restoreLastTabs` does for an empty set.
    pub on_launch: String,
    pub default_extension: String,
    pub record_recent: bool,
    /// Write dirty files in place every 20 seconds.
    ///
    /// Off by default: a background write is a change to the reader's file that
    /// they did not ask for, so it stays a deliberate choice. Untitled buffers
    /// have no path and are never written either way.
    pub auto_save: bool,
    /// Whether the welcome document has been shown once already.
    ///
    /// Only the **first** launch of a profile shows it. `on_launch` defaults to
    /// `"tabs"`, and its empty-set fallback is deliberately a blank tab so that
    /// **Close All Tabs** is not undone at the next start; that would otherwise
    /// make a brand-new install open on an empty buffer with no introduction.
    /// This flag is what tells the two apart. It is set the first time the
    /// welcome document is shown at boot, and never cleared.
    #[serde(default)]
    pub welcome_seen: bool,

    // ---- Preferences: Markdown -------------------------------------------
    pub enable_math: bool,
    pub enable_mermaid: bool,
    /// `==text==` as highlighted text.
    pub enable_highlight: bool,
    /// `H~2~O` as subscript. Off, a single `~x~` is GFM strikethrough again.
    pub enable_subscript: bool,
    /// `x^2^` as superscript.
    pub enable_superscript: bool,
    /// Render chat-assistant figure fences (`svg`, `<card>`, `<box>`) as
    /// graphics. Missing in settings written before the option existed.
    #[serde(default = "default_true")]
    pub enable_widgets: bool,

    // ---- Preferences: HTML -----------------------------------------------
    /// Run the document's own scripts in the sandboxed HTML preview.
    ///
    /// On by default: an HTML document is expected to behave like one. Turning
    /// it off keeps the preview's bridge (and therefore scroll sync) but blocks
    /// the document's scripts with a nonce-only CSP.
    #[serde(default = "default_true")]
    pub html_preview_scripts: bool,

    // ---- Preferences: Spelling -------------------------------------------
    /// Underline misspellings while typing.
    ///
    /// On by default. A settings file written before the field existed must
    /// come back on too, which is what `default_true` does: the container's
    /// `#[serde(default)]` would otherwise use `bool::default()`, and that is
    /// false.
    #[serde(default = "default_true")]
    pub spellcheck: bool,
    /// `"auto"`, or a tag `spellcheck_languages` reports (`en`, `en-GB`, `pt-BR`).
    #[serde(default = "default_spellcheck_language")]
    pub spellcheck_language: String,
    /// Words the reader ignored or added.
    ///
    /// Stored here, not via `ISpellChecker::Add`. That call writes the Windows
    /// user dictionary and would change spelling in every other program.
    #[serde(default)]
    pub spellcheck_words: Vec<String>,
    /// Scope of JavaScript and JSON string checking.
    #[serde(default = "default_spellcheck_string_mode")]
    pub spellcheck_string_mode: String,
    /// Check components of code identifiers without offering a rename.
    #[serde(default)]
    pub spellcheck_identifiers: bool,
    /// Least-recently-set first; bounded and validated on load and save.
    #[serde(default)]
    pub spellcheck_document_languages: Vec<SpellDocumentLanguage>,

    // ---- Preferences: Image ----------------------------------------------
    /// "assetsFolder" | "assetsDir" | "custom" | "keepOriginal"
    pub image_rule: String,
    pub image_custom_dir: String,
    pub image_apply_local: bool,
    pub image_apply_online: bool,
    pub image_use_relative_path: bool,
    pub image_add_dot_slash: bool,
    pub image_auto_escape: bool,

    // ---- Preferences: Paste ----------------------------------------------
    /// Convert copied HTML/Markdown/Typst into the destination's syntax.
    ///
    /// On by default; an older settings file keeps loading because serde fills
    /// the field with `true` when it is absent.
    #[serde(default = "default_true")]
    pub rich_paste: bool,
    /// "download" | "url": what to do with remote images found in a pasted
    /// fragment. The explicit paste-an-URL path has its own switch above.
    #[serde(default = "default_rich_paste_images")]
    pub rich_paste_images: String,
    /// Insert the closing half of a bracket or quote while typing.
    #[serde(default = "default_true")]
    pub auto_close_pairs: bool,
    /// Insert the matching closing tag when the `>` of an opening tag is typed
    /// in an HTML, Markdown or AsciiDoc document.
    #[serde(default = "default_true")]
    pub auto_close_tags: bool,
    /// Offer completions while typing.
    ///
    /// On by default: the popup only opens on a construct (a backslash, a
    /// backtick, a brace argument), never on ordinary prose, so it does not
    /// interrupt writing. Turning it off removes the extension and its Tab
    /// binding together, so Tab goes back to being only indentation.
    #[serde(default = "default_true")]
    pub completion: bool,
    /// Expand Emmet abbreviations with Tab in HTML and CSS documents.
    ///
    /// On by default because that is the feature; it only ever acts where an
    /// abbreviation is allowed, and Tab still indents everywhere else. Turning it
    /// off removes the Tab binding, so Tab is only indentation again.
    #[serde(default = "default_true")]
    pub emmet: bool,

    // ---- Preferences: Export ---------------------------------------------
    /// Pandoc export targets, in the order the menu shows them.
    pub export_formats: Vec<ExportFormat>,

    /// What to do after a **successful** export, for every format.
    ///
    /// These were once stored per pandoc format. That made the option look
    /// dead: a box ticked for Word did nothing when the user exported HTML,
    /// PDF (Print) or any other format. The choices are global now, and the
    /// three paths that write a file — pandoc, Typst and HTML — all run them.
    /// PDF (Print) is the one exception: the browser chooses where the PDF
    /// goes, so MDraft has no path to open.
    ///
    /// Revealing the exported file's folder is on by default; opening the file
    /// and running a command are not. The folder shows where the result landed
    /// without launching another application over the editor, while opening
    /// the file and an arbitrary shell command stay opt-ins. An older profile
    /// that actually chose one of these keeps that choice; see
    /// `parse_settings`.
    #[serde(default = "default_true")]
    pub after_open_location: bool,
    #[serde(default)]
    pub after_open_file: bool,
    #[serde(default)]
    pub after_run_command: bool,
    /// The user's own command. `${outputPath}` is substituted into it.
    #[serde(default)]
    pub after_command: String,

    // ---- Preferences: AI Assistant ---------------------------------------
    /// Off by default. No keychain read, no request and no floating button
    /// until the reader enables it and configures an endpoint and a model.
    ///
    /// The key is deliberately absent from this struct: it lives in the OS
    /// credential store or in memory for one session, never in a file.
    #[serde(default)]
    pub ai_enabled: bool,
    /// `"openai"` (any OpenAI-compatible `chat/completions` server) or
    /// `"anthropic"` (the Messages API).
    #[serde(default = "default_ai_provider")]
    pub ai_provider: String,
    /// The endpoint, without the operation path. `/chat/completions`,
    /// `/v1/messages` and a trailing slash are accepted and normalized.
    #[serde(default = "default_ai_base_url")]
    pub ai_base_url: String,
    /// Model id sent verbatim to the endpoint.
    #[serde(default)]
    pub ai_model: String,
    /// How much context one request may send, in approximate tokens.
    ///
    /// The passage, Continue's preceding text, Ask's question and history all
    /// draw from this one budget. `src-tauri/src/ai/limits.rs` derives the
    /// shares. Older files load with the default, and a hand-edited value is
    /// clamped on load and save.
    #[serde(default = "default_ai_context_tokens")]
    pub ai_context_tokens: usize,
    /// Ask the endpoint to answer without reasoning.
    ///
    /// The wire spelling differs by provider — `reasoning_effort: "none"` for
    /// an OpenAI-compatible server, `thinking: {type: "disabled"}` for
    /// Anthropic — and not every model accepts it: one that never reasons may
    /// refuse the request outright. Off by default, and a model that rejects it
    /// makes Generate fail with a message naming this setting, which is why
    /// Preferences offers a test request beside the box.
    #[serde(default)]
    pub ai_disable_reasoning: bool,
    /// Whether the assistant may name an untitled document when it is saved.
    ///
    /// Off by default. The deterministic first-line name needs no request, so
    /// an existing profile keeps its behaviour until the reader turns this on in
    /// Preferences › AI Assistant.
    #[serde(default)]
    pub ai_suggest_filename: bool,
    /// How often each palette action has been used, for *Most used*.
    ///
    /// The palette used to show three fixed actions under that heading. The
    /// frontend now ranks these entries with a decaying score; this side only
    /// bounds the list, so a hand-edited file cannot grow it without limit.
    /// Missing from a file written before the group was derived, which loads as
    /// an empty list and makes the palette fall back to its defaults.
    #[serde(default)]
    pub ai_action_usage: Vec<AiActionUsage>,

    // ---- Preferences: Read Aloud -----------------------------------------
    /// Voice the right-click **Read Aloud** commands use.
    ///
    /// The empty string follows the document's language and then the platform's
    /// default. The value is the voice's own `name` from the Web Speech API
    /// (`"Microsoft Zira - English (United States)"`), because that is the only
    /// identifier the API exposes. A voice that has since been uninstalled falls
    /// back to the language rule instead of muting the feature.
    #[serde(default)]
    pub read_aloud_voice: String,
    /// Speaking rate, 0.5–2.0. `f64` because that is what
    /// `SpeechSynthesisUtterance.rate` takes; the panel constrains the range.
    #[serde(default = "default_read_aloud_rate")]
    pub read_aloud_rate: f64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            view_mode: "split".into(),
            sidebar_tab: "outline".into(),
            sidebar_visible: true,
            sync_scroll: true,
            show_status_bar: true,
            focus_mode: false,
            typewriter_mode: false,
            cursor_blink: default_cursor_blink(),
            editor_font_size: 15,
            zoom_level: default_zoom_level(),
            editor_max_width: 980,
            editor_line_height: default_editor_line_height(),
            wrap_column: default_wrap_column(),
            // Empty means "the built-in default for that role"; see src/fonts.ts.
            source_font: String::new(),
            body_font: String::new(),
            heading_font: String::new(),
            code_font: String::new(),
            body_font_size: default_body_font_size(),
            math_font_scale: default_math_font_scale(),
            code_font_scale: default_code_font_scale(),
            preset_overrides: BTreeMap::new(),
            typography_preset: String::new(),
            ligatures_in_code: false,
            tabular_figures: true,
            oldstyle_figures: false,
            typst_view: default_typst_view(),
            typst_auto_compile: true,
            typst_incremental_service: false,
            slashed_zero: false,
            syntax_theme: "auto".into(),
            recent_files: Vec::new(),
            favorites: Vec::new(),
            workspace_folder: None,
            explorer_show_all: false,
            latex_main_documents: Vec::new(),
            latex_bundled_engine: default_bundled_engine(),
            latex_project_engines: Vec::new(),
            last_directory: None,
            last_tabs: Vec::new(),
            last_active_tab: None,

            latex_enabled: false,
            latex_auto_compile: true,
            latex_cache_limit_mb: default_latex_cache_limit(),
            latex_cache_default_raised: true,
            latex_native_enabled: false,
            latex_native_root: None,
            latex_native_engine: default_native_engine(),
            latex_native_prefers_xelatex: true,
            latex_native_wsl: None,
            latex_texmf_roots: Vec::new(),

            on_launch: "tabs".into(),
            default_extension: "md".into(),
            record_recent: true,
            auto_save: false,
            welcome_seen: false,

            enable_math: true,
            enable_mermaid: true,
            enable_highlight: true,
            enable_subscript: true,
            enable_superscript: true,
            enable_widgets: true,
            html_preview_scripts: true,

            spellcheck: true,
            spellcheck_language: default_spellcheck_language(),
            spellcheck_words: Vec::new(),
            spellcheck_string_mode: default_spellcheck_string_mode(),
            spellcheck_identifiers: false,
            spellcheck_document_languages: Vec::new(),

            image_rule: "assetsFolder".into(),
            image_custom_dir: String::new(),
            image_apply_local: true,
            image_apply_online: true,
            image_use_relative_path: true,
            image_add_dot_slash: true,
            image_auto_escape: false,
            rich_paste: true,
            rich_paste_images: default_rich_paste_images(),
            auto_close_pairs: true,
            auto_close_tags: true,
            completion: true,
            emmet: true,

            export_formats: default_export_formats(),
            after_open_location: true,
            after_open_file: false,
            after_run_command: false,
            after_command: String::new(),

            ai_enabled: false,
            ai_provider: default_ai_provider(),
            ai_base_url: default_ai_base_url(),
            ai_model: String::new(),
            ai_context_tokens: default_ai_context_tokens(),
            ai_disable_reasoning: false,
            ai_suggest_filename: false,
            ai_action_usage: Vec::new(),

            read_aloud_voice: String::new(),
            read_aloud_rate: default_read_aloud_rate(),
        }
    }
}

/// Whether the external tools an export needs are installed.
///
/// `None` means "not checked yet". The menu is built before the frontend has
/// asked, and disabling formats on a guess would hide working ones; the
/// frontend sends a definite answer once `pandoc_status`/`typst_status` return,
/// and a later menu rebuild reads the cached value instead of starting over.
#[derive(Debug, Clone, Copy, Default)]
pub struct ExportAvailability {
    pub pandoc: Option<bool>,
    pub typst: Option<bool>,
}

pub struct AppState {
    pub settings: Mutex<Settings>,
    pub config_file: PathBuf,
    pub export_availability: Mutex<ExportAvailability>,
    /// Keys kept for this session and cancellation handles for in-flight AI
    /// requests. Never written to disk.
    pub ai: crate::ai::AiState,
}

/// Strongest first, then newest.
///
/// The palette ranks with decay at read time; this is only the stored order, so
/// a capped file keeps the entries that still matter and a diff between two
/// saves stays small.
fn sort_ai_usage(entries: &mut [AiActionUsage]) {
    entries.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.at.cmp(&a.at))
    });
}

/// Bound and validate the palette-usage list read from a settings file.
///
/// This runs on the raw JSON **before** `Settings` is deserialised. A single
/// malformed entry must not make `parse_settings` return `None`, because
/// `AppState::load` then falls back to `Settings::default()` and every other
/// preference in the file is lost. Anything this build cannot use is dropped
/// here instead: a non-array value, a missing or over-long id, a negative or
/// non-finite score, and a timestamp more than a day in the future.
///
/// Action ids are the frontend's; this side deliberately does not know them, so
/// an id that no longer exists survives the load and is ignored by the palette.
fn normalize_ai_usage(object: &mut serde_json::Map<String, serde_json::Value>) {
    let Some(value) = object.get("aiActionUsage") else {
        return;
    };
    let Some(list) = value.as_array() else {
        object.remove("aiActionUsage");
        return;
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);

    let mut entries: Vec<AiActionUsage> = Vec::new();
    for entry in list {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let Some(id) = entry.get("id").and_then(|id| id.as_str()) else {
            continue;
        };
        let id = id.trim();
        if id.is_empty() || id.chars().count() > 64 {
            continue;
        }
        let Some(score) = entry.get("score").and_then(|score| score.as_f64()) else {
            continue;
        };
        // JSON cannot carry NaN or infinity, but it can carry a negative or an
        // absurd value, and a score only ever grows by one per completed use.
        if !score.is_finite() || !(0.0..=1.0e9).contains(&score) {
            continue;
        }
        let Some(at) = entry.get("at").and_then(|at| at.as_u64()) else {
            continue;
        };
        if at > now.saturating_add(86_400_000) {
            continue;
        }
        // A hand-edited file can repeat an id. Keep the strongest copy rather
        // than letting the last one win by accident.
        match entries.iter_mut().find(|existing| existing.id == id) {
            Some(existing) if score > existing.score => {
                existing.score = score;
                existing.at = at;
            }
            Some(_) => {}
            None => entries.push(AiActionUsage {
                id: id.to_string(),
                score,
                at,
            }),
        }
    }

    sort_ai_usage(&mut entries);
    entries.truncate(MAX_AI_USAGE_ENTRIES);
    match serde_json::to_value(entries) {
        Ok(value) => {
            object.insert("aiActionUsage".into(), value);
        }
        Err(_) => {
            object.remove("aiActionUsage");
        }
    }
}

/// Deserialize a settings file, carrying the old per-format after-export flags
/// forward to the global ones.
///
/// The flags used to live on each `ExportFormat`, which meant a box ticked for
/// Word did nothing when the user exported HTML or PDF. They are global now.
///
/// A file written before that change has no `afterOpenLocation` key at the top
/// level, so its per-format values are OR-ed together and the old keys are
/// removed. Once a top-level key exists the file belongs to the new shape and is
/// left alone: otherwise unchecking a global box would be undone on the next
/// start by the obsolete per-format value.
///
/// The one subtlety is what "carrying forward" means for a reader who never
/// touched the option. Every release that had the per-format flags **wrote all
/// four of them on every format**, so the presence of the keys proves nothing:
/// a default profile has them, all `false`. Writing `false` forward would pin
/// that reader to the old answer forever and deny them the shipped default
/// (opening the exported file). So only an actual **choice** is carried forward —
/// any flag set to `true`, or a non-empty command. A profile with every flag
/// `false` gets no top-level keys at all and falls through to the serde
/// defaults, which is the same answer the reader would get from a fresh install.
fn parse_settings(raw: &str) -> Option<Settings> {
    let mut value: serde_json::Value = serde_json::from_str(raw).ok()?;
    let object = value.as_object_mut()?;
    let legacy = ![
        "afterOpenLocation",
        "afterOpenFile",
        "afterRunCommand",
        "afterCommand",
    ]
    .iter()
    .any(|key| object.contains_key(*key));

    let mut open_location = false;
    let mut open_file = false;
    let mut run_command = false;
    let mut command = String::new();

    if let Some(formats) = object
        .get_mut("exportFormats")
        .and_then(|v| v.as_array_mut())
    {
        for format in formats {
            let Some(format) = format.as_object_mut() else {
                continue;
            };
            if legacy {
                open_location |= format
                    .remove("afterOpenLocation")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                open_file |= format
                    .remove("afterOpenFile")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                run_command |= format
                    .remove("afterRunCommand")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let candidate = format
                    .remove("afterCommand")
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default();
                if command.is_empty() {
                    command = candidate;
                }
            } else {
                // A file already in the new shape must not keep a stale copy of
                // the old keys, or an older build could resurrect them.
                format.remove("afterOpenLocation");
                format.remove("afterOpenFile");
                format.remove("afterRunCommand");
                format.remove("afterCommand");
            }
        }
    }

    // Only a deliberate choice is carried forward; see the doc comment above.
    let chose_something = open_location || open_file || run_command || !command.trim().is_empty();
    if legacy && chose_something {
        object.insert("afterOpenLocation".into(), open_location.into());
        object.insert("afterOpenFile".into(), open_file.into());
        object.insert("afterRunCommand".into(), run_command.into());
        object.insert("afterCommand".into(), command.into());
    }

    normalize_ai_usage(object);

    let mut settings: Settings = serde_json::from_value(value).ok()?;
    // A hand-edited or older file can carry more than the stored limit. Cap it
    // here so a load cannot grow the settings file without bound; the menu then
    // takes its own smaller slice when it is built.
    settings.recent_files.truncate(MAX_RECENT);
    normalize_favorites(&mut settings.favorites);
    settings.last_tabs.truncate(MAX_LAST_TABS);
    // Newest first, so a hand-edited list keeps its most recent folders.
    settings.latex_main_documents.truncate(MAX_MAIN_DOCUMENTS);
    normalize_engines(&mut settings);
    normalize_spell_document_languages(&mut settings.spellcheck_document_languages);
    if !matches!(
        settings.spellcheck_string_mode.as_str(),
        "human" | "all" | "off"
    ) {
        settings.spellcheck_string_mode = default_spellcheck_string_mode();
    }
    settings.ai_context_tokens = clamp_context_tokens(settings.ai_context_tokens);
    raise_old_cache_default(&mut settings);
    settings.latex_cache_limit_mb = clamp_latex_cache_limit(settings.latex_cache_limit_mb);
    settings.wrap_column = clamp_wrap_column(settings.wrap_column);
    // The Files panel was replaced by Favorites. An older file that was last
    // showing it must open on the panel that took its place, not fall through
    // the renderer's `else` branch into Recent.
    if settings.sidebar_tab == "files" {
        settings.sidebar_tab = "favorites".to_string();
    }
    Some(settings)
}

fn adopt_latex_marker(raw: Option<&str>, marker: bool) -> bool {
    marker
        && raw
            .and_then(|value| serde_json::from_str::<serde_json::Value>(value).ok())
            .is_none_or(|value| value.get("latexEnabled").is_none())
}

fn initialize_local_packages(raw: Option<&str>, config_exists: bool) -> bool {
    !config_exists
        || raw.is_some_and(|raw| {
            serde_json::from_str::<serde_json::Value>(raw).is_ok_and(|value| {
                value
                    .as_object()
                    .is_some_and(|fields| !fields.contains_key("latexTexmfRoots"))
            })
        })
}

impl AppState {
    /// Load settings from the app config directory, falling back to defaults.
    ///
    /// A missing or corrupt settings file must never stop the app from starting.
    pub fn load<R: Runtime>(app: &AppHandle<R>) -> Self {
        let dir = app
            .path()
            .app_config_dir()
            .unwrap_or_else(|_| PathBuf::from("."));
        let _ = std::fs::create_dir_all(&dir);
        let config_file = dir.join("settings.json");

        let raw_settings = std::fs::read_to_string(&config_file).ok();
        let mut settings = raw_settings
            .as_deref()
            .and_then(parse_settings)
            .unwrap_or_default();

        // Profiles from before local libraries have no key yet. An explicit
        // empty list is a deliberate choice and must survive every startup.
        let fresh = initialize_local_packages(raw_settings.as_deref(), config_file.exists());
        let _ = crate::latex_texmf::initialize(&dir, &mut settings.latex_texmf_roots, fresh);

        // The LuaLaTeX experiment kept its switch in a marker file beside the
        // cache; the product keeps it here. A reader who enabled the experiment
        // has the marker and no `latexEnabled` key, so without this they would
        // silently lose the engine they had already downloaded — the preview
        // would offer "Enable LuaLaTeX…" again and re-download it. Adopt the
        // marker once, then leave it alone: the switch is the source of truth
        // from here on, and turning it off must not be undone by a stale file.
        if adopt_latex_marker(
            raw_settings.as_deref(),
            crate::latex::legacy_marker_present(app),
        ) {
            settings.latex_enabled = true;
        }
        if fresh {
            let _ = write_json(&config_file, &settings);
        }

        // The `mdraft-tex` scheme handler is synchronous and cannot parse this
        // file per request, so the two fields it needs are mirrored in memory.
        crate::latex::apply_settings(&settings);

        Self {
            settings: Mutex::new(settings),
            config_file,
            export_availability: Mutex::new(ExportAvailability::default()),
            ai: crate::ai::AiState::default(),
        }
    }

    /// A copy of the current settings, for a command that changes one field.
    pub fn snapshot(&self) -> Result<Settings, String> {
        self.settings
            .lock()
            .map(|guard| guard.clone())
            .map_err(|e| e.to_string())
    }

    pub fn save(&self, mut next: Settings) -> Result<Settings, String> {
        let _writer = crate::backup::gate::close_writer()?;
        // Every route that writes settings goes through here, including the
        // frontend's whole-object save. Keeping the cap here means a stale or
        // hand-built payload cannot grow the stored history without bound.
        next.recent_files.truncate(MAX_RECENT);
        normalize_favorites(&mut next.favorites);
        next.last_tabs.truncate(MAX_LAST_TABS);
        next.latex_main_documents.truncate(MAX_MAIN_DOCUMENTS);
        normalize_engines(&mut next);
        normalize_spell_document_languages(&mut next.spellcheck_document_languages);
        if !matches!(
            next.spellcheck_string_mode.as_str(),
            "human" | "all" | "off"
        ) {
            next.spellcheck_string_mode = default_spellcheck_string_mode();
        }
        next.ai_context_tokens = clamp_context_tokens(next.ai_context_tokens);
        next.latex_cache_limit_mb = clamp_latex_cache_limit(next.latex_cache_limit_mb);
        next.wrap_column = clamp_wrap_column(next.wrap_column);
        sort_ai_usage(&mut next.ai_action_usage);
        next.ai_action_usage.truncate(MAX_AI_USAGE_ENTRIES);
        write_json(&self.config_file, &next)?;
        // The scheme handler reads the mirror, not the file, so it must follow
        // every save — including the one that turns the engine off.
        crate::latex::apply_settings(&next);
        let mut guard = self.settings.lock().map_err(|e| e.to_string())?;
        *guard = next.clone();
        Ok(next)
    }
}

/// Write JSON to `path` through a temporary sibling so a crash cannot truncate
/// the existing file.
pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let body = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, body.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn get_settings(state: tauri::State<'_, AppState>) -> Settings {
    state.settings.lock().map(|s| s.clone()).unwrap_or_default()
}

/// Save settings, rebuilding the native menu when the export targets changed.
///
/// The Export submenu is generated from this list, and a native menu cannot be
/// edited in place, so adding, removing or renaming a format means constructing
/// a fresh menu. Doing it only when the list actually differs keeps every other
/// preference save from churning the menu bar.
#[tauri::command]
pub fn save_settings<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    settings: Settings,
) -> Result<Settings, String> {
    let (formats_changed, recents_changed) = {
        let current = state.settings.lock().map_err(|e| e.to_string())?;
        (
            current.export_formats != settings.export_formats,
            current.recent_files != settings.recent_files,
        )
    };

    // Backend-owned: these change only through their validated commands, so a
    // stale or hand-built frontend payload cannot register a library folder or
    // point the native engine at an unvalidated distribution.
    let mut settings = settings;
    {
        let current = state.settings.lock().map_err(|e| e.to_string())?;
        settings.latex_texmf_roots = current.latex_texmf_roots.clone();
        settings.latex_native_wsl = current.latex_native_wsl.clone();
        // Set only by install age; a payload without it must not flip a new
        // install back to the LuaLaTeX fallback.
        settings.latex_native_prefers_xelatex = current.latex_native_prefers_xelatex;
    }
    let saved = state.save(settings)?;

    // Two parts of the native menu are generated from settings: the Export
    // submenu and Open Recent. Rebuilding when either list changed keeps the
    // menu from keeping a stale copy. Recents normally arrive through
    // `add_recent`/`clear_recent`, but Preferences and the tests save the whole
    // settings object too, so the same guard belongs here.
    if formats_changed || recents_changed {
        crate::menu::rebuild(&app, &saved);
    }

    Ok(saved)
}

/// Move `path` to the front of the recent list.
///
/// One rule table for every route that records a file, kept separate from the
/// command so it can be tested without a running application: the same path is
/// removed before insertion (so reopening a file does not duplicate it), the
/// newest entry is first, the list is capped at [`MAX_RECENT`], and the parent
/// folder becomes the next Open dialog's starting point.
fn record_recent(settings: &mut Settings, path: &str) {
    settings.recent_files.retain(|p| !same_path(p, path));
    settings.recent_files.insert(0, path.to_string());
    settings.recent_files.truncate(MAX_RECENT);
    settings.last_directory = Path::new(path)
        .parent()
        .map(|p| p.to_string_lossy().to_string());
}

/// Keep one entry per path, in first-seen order, and enforce the cap.
///
/// A hand-edited settings file, or a later import, must not create two rows for
/// one file or grow the list past [`MAX_FAVORITES`]. [`AppState::save`] calls
/// this too, so a whole-object save from the frontend cannot bypass the rule.
fn normalize_favorites(files: &mut Vec<String>) {
    let mut unique: Vec<String> = Vec::with_capacity(files.len());
    for path in files.drain(..) {
        if !unique.iter().any(|existing| same_path(existing, &path)) {
            unique.push(path);
        }
    }
    unique.truncate(MAX_FAVORITES);
    *files = unique;
}

/// Append `path` when it is not already a favorite.
///
/// `Ok(true)` means the list changed, `Ok(false)` a duplicate. At
/// [`MAX_FAVORITES`] a new path is refused rather than evicting the oldest one:
/// every entry is a deliberate choice, so dropping one silently is worse than
/// asking the reader to remove one first.
fn add_favorite_path(settings: &mut Settings, path: &str) -> Result<bool, String> {
    if settings
        .favorites
        .iter()
        .any(|existing| same_path(existing, path))
    {
        return Ok(false);
    }
    if settings.favorites.len() >= MAX_FAVORITES {
        return Err(format!(
            "Favorites is full ({MAX_FAVORITES} files). Remove one before adding another."
        ));
    }
    settings.favorites.push(path.to_string());
    Ok(true)
}

/// Remove the one entry that names `path`; every other favorite is untouched.
fn remove_favorite_path(settings: &mut Settings, path: &str) -> bool {
    let before = settings.favorites.len();
    settings
        .favorites
        .retain(|existing| !same_path(existing, path));
    settings.favorites.len() != before
}

#[tauri::command]
pub fn add_recent<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<Settings, String> {
    let mut next = state.settings.lock().map_err(|e| e.to_string())?.clone();

    let previous = next.recent_files.clone();
    record_recent(&mut next, &path);
    let changed = next.recent_files != previous;

    let saved = state.save(next)?;
    // The native submenu is built from this list, and a menu cannot be edited in
    // place. Rebuilding only when the order or contents changed keeps the common
    // case — reopening the file already at the top — from churning the menu bar.
    if changed {
        crate::menu::rebuild(&app, &saved);
    }
    Ok(saved)
}

#[tauri::command]
pub fn clear_recent<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
) -> Result<Settings, String> {
    let mut next = state.settings.lock().map_err(|e| e.to_string())?.clone();
    let had_recent = !next.recent_files.is_empty();
    next.recent_files.clear();
    let saved = state.save(next)?;
    if had_recent {
        crate::menu::rebuild(&app, &saved);
    }
    Ok(saved)
}

/// Add one path to Favorites, appending it after the existing entries.
///
/// The list is returned so the frontend never has to guess what was stored.
/// A duplicate is a successful no-op: clicking Add twice cannot create two rows.
/// The native menu does not show favorites, so no menu rebuild is needed.
#[tauri::command]
pub fn add_favorite(state: tauri::State<'_, AppState>, path: String) -> Result<Settings, String> {
    let mut next = state.settings.lock().map_err(|e| e.to_string())?.clone();
    if !add_favorite_path(&mut next, &path)? {
        return Ok(next);
    }
    state.save(next)
}

/// Remove exactly one path from Favorites, leaving every other entry in place.
#[tauri::command]
pub fn remove_favorite(
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<Settings, String> {
    let mut next = state.settings.lock().map_err(|e| e.to_string())?.clone();
    if !remove_favorite_path(&mut next, &path) {
        return Ok(next);
    }
    state.save(next)
}

/// Compare two paths for equality, tolerating case and separator differences on
/// Windows while still being case-sensitive elsewhere.
pub fn same_path(a: &str, b: &str) -> bool {
    let normalize = |value: &str| {
        let unified = value.replace('\\', "/");
        let trimmed = unified.trim_end_matches('/').to_string();
        if cfg!(windows) {
            trimmed.to_lowercase()
        } else {
            trimmed
        }
    };
    normalize(a) == normalize(b)
}

fn normalize_spell_document_languages(entries: &mut Vec<SpellDocumentLanguage>) {
    let mut kept: Vec<SpellDocumentLanguage> = Vec::new();
    for mut entry in entries.drain(..).rev().take(2_000) {
        if entry.path.trim().is_empty() || entry.path.len() > 8_192 || entry.path.contains('\0') {
            continue;
        }
        if entry.language != "auto" {
            let Some(language) = crate::spellcheck::normalize_tag(&entry.language) else {
                continue;
            };
            entry.language = language;
        }
        if kept.iter().any(|other| same_path(&other.path, &entry.path)) {
            continue;
        }
        kept.push(entry);
        if kept.len() == 100 {
            break;
        }
    }
    kept.reverse();
    *entries = kept;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spelling_document_choices_keep_newest_valid_entries() {
        let mut entries = (0..101)
            .map(|index| SpellDocumentLanguage {
                path: format!("/docs/{index}.md"),
                language: "pt_br".into(),
            })
            .collect::<Vec<_>>();
        entries.push(SpellDocumentLanguage {
            path: "/docs/100.md".into(),
            language: "auto".into(),
        });
        entries.push(SpellDocumentLanguage {
            path: "../invalid".into(),
            language: "../fr".into(),
        });
        normalize_spell_document_languages(&mut entries);
        assert_eq!(entries.len(), 100);
        assert_eq!(
            entries.last().map(|entry| entry.language.as_str()),
            Some("auto")
        );
        assert_eq!(entries[0].language, "pt-BR");
        assert!(!entries.iter().any(|entry| entry.path == "/docs/0.md"));
    }

    #[test]
    fn local_packages_initialize_once_without_resurrecting_removed_roots() {
        assert!(initialize_local_packages(None, false));
        assert!(initialize_local_packages(
            Some(r#"{"latexEnabled":true}"#),
            true
        ));
        assert!(!initialize_local_packages(
            Some(r#"{"latexTexmfRoots":[]}"#),
            true
        ));
        assert!(!initialize_local_packages(
            Some(r#"{"latexTexmfRoots":[{"enabled":false}]}"#),
            true
        ));
        assert!(!initialize_local_packages(Some("corrupt"), true));
        assert!(
            !initialize_local_packages(None, true),
            "an unreadable existing file is not a new profile"
        );
    }

    #[test]
    fn cursor_blink_defaults_by_platform_and_round_trips() {
        let s = Settings::default();
        assert_eq!(s.cursor_blink, !cfg!(target_os = "linux"));
        let json = serde_json::to_string(&s).unwrap();
        assert!(json.contains(r#""cursorBlink""#));
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(back.cursor_blink, s.cursor_blink);
        let partial: Settings = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(partial.cursor_blink, !cfg!(target_os = "linux"));
    }

    #[test]
    fn defaults_are_sane() {
        let s = Settings::default();
        assert_eq!(s.view_mode, "split");
        assert_eq!(s.editor_font_size, 15);
        assert_eq!(s.editor_max_width, 980);
        assert_eq!(s.editor_line_height, "normal");
        assert_eq!(s.wrap_column, 80);
        assert_eq!(s.syntax_theme, "auto");
        assert!(s.recent_files.is_empty());
        assert!(s.spellcheck);
        assert_eq!(s.spellcheck_language, "auto");
        assert!(s.spellcheck_words.is_empty());
        assert_eq!(s.ai_context_tokens, 8_192);
        assert!(!s.ai_disable_reasoning);
        assert!(!s.ai_suggest_filename);
    }

    #[test]
    fn ai_disable_reasoning_defaults_off_and_loads_from_a_file() {
        let defaults = parse_settings("{}").expect("an empty object is still settings");
        assert!(!defaults.ai_disable_reasoning);

        let on = parse_settings(r#"{"aiDisableReasoning": true}"#)
            .expect("the reasoning switch is still settings");
        assert!(on.ai_disable_reasoning);
    }

    #[test]
    fn ai_context_tokens_default_and_clamp() {
        let defaults = parse_settings("{}").expect("an empty object is still settings");
        assert_eq!(defaults.ai_context_tokens, 8_192);

        let too_high = parse_settings(r#"{"aiContextTokens": 999999}"#)
            .expect("an overgrown budget is still settings");
        assert_eq!(too_high.ai_context_tokens, 32_768);

        let too_low =
            parse_settings(r#"{"aiContextTokens": 1}"#).expect("a tiny budget is still settings");
        assert_eq!(too_low.ai_context_tokens, 1_024);
    }

    #[test]
    fn saving_clamps_the_ai_context_budget() {
        let dir = std::env::temp_dir().join(format!("tt-ai-context-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState {
            settings: Mutex::new(Settings::default()),
            config_file: dir.join("settings.json"),
            export_availability: Mutex::new(ExportAvailability::default()),
            ai: crate::ai::AiState::default(),
        };
        let next = Settings {
            ai_context_tokens: usize::MAX,
            ..Settings::default()
        };
        let saved = state.save(next).expect("save settings");
        assert_eq!(saved.ai_context_tokens, 32_768);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_latex_cache_ceiling_is_clamped_and_defaults_to_512() {
        // A zero ceiling would make every compile re-download, and an enormous
        // one would turn the cache into a second document folder.
        assert_eq!(Settings::default().latex_cache_limit_mb, 512);
        assert!(Settings::default().latex_cache_default_raised);
        assert_eq!(clamp_latex_cache_limit(0), LATEX_CACHE_MIN_MB);
        assert_eq!(clamp_latex_cache_limit(1), LATEX_CACHE_MIN_MB);
        assert_eq!(clamp_latex_cache_limit(256), 256);
        assert_eq!(clamp_latex_cache_limit(u32::MAX), LATEX_CACHE_MAX_MB);
    }

    #[test]
    fn wrap_column_defaults_to_80_and_is_clamped() {
        // An older file has no `wrapColumn`; it loads at 80. A hand-edited
        // value outside 20–200 is pulled back into range.
        let legacy = parse_settings(r#"{"viewMode":"split"}"#).expect("a legacy file loads");
        assert_eq!(legacy.wrap_column, 80);
        assert_eq!(
            parse_settings(r#"{"wrapColumn":3}"#).unwrap().wrap_column,
            WRAP_COLUMN_MIN
        );
        assert_eq!(
            parse_settings(r#"{"wrapColumn":9999}"#)
                .unwrap()
                .wrap_column,
            WRAP_COLUMN_MAX
        );
        assert_eq!(
            parse_settings(r#"{"wrapColumn":72}"#).unwrap().wrap_column,
            72
        );
    }

    #[test]
    fn completion_defaults_on_and_an_older_file_keeps_loading() {
        // A settings file written before completion existed has no `completion`
        // key. It must load, and the feature must be on: a reader who never chose
        // anything gets the default, and an absent key is not an opt-out.
        let legacy = r#"{"viewMode":"split","theme":"light"}"#;
        let loaded = parse_settings(legacy).expect("a legacy file loads");
        assert!(loaded.completion);

        // An explicit off survives a round trip.
        let off = r#"{"completion":false}"#;
        let loaded = parse_settings(off).expect("the key loads");
        assert!(!loaded.completion);
    }

    #[test]
    fn emmet_defaults_on_and_an_older_file_keeps_loading() {
        // A file written before Emmet existed has no `emmet` key. It must load
        // with the feature on, and an explicit off must survive.
        let legacy = r#"{"viewMode":"split","theme":"light"}"#;
        let loaded = parse_settings(legacy).expect("a legacy file loads");
        assert!(loaded.emmet);

        let off = r#"{"emmet":false}"#;
        let loaded = parse_settings(off).expect("the key loads");
        assert!(!loaded.emmet);
    }

    #[test]
    fn the_latex_switch_defaults_off_and_loads_from_a_legacy_file() {
        // An older settings file has neither key; it must keep loading, with the
        // engine off and the documented ceiling.
        let legacy = r#"{"viewMode":"split","theme":"light"}"#;
        let loaded = parse_settings(legacy).expect("a legacy file loads");
        assert!(!loaded.latex_enabled);
        assert!(loaded.latex_auto_compile);
        assert!(loaded.typst_auto_compile);
        assert!(!loaded.typst_incremental_service);
        assert_eq!(loaded.latex_cache_limit_mb, 512);
        // A file from before installed distributions existed must not opt the
        // reader into one, and must not break loading.
        assert!(!loaded.latex_native_enabled);
        assert!(loaded.latex_native_root.is_none());
        assert_eq!(loaded.latex_native_engine, "auto");

        // The old default, stored, is raised once; a reader who sets it again
        // after the raise keeps it, and any other value is left alone.
        let old = parse_settings(r#"{"latexCacheLimitMb":256}"#).unwrap();
        assert_eq!(old.latex_cache_limit_mb, 512);
        assert!(old.latex_cache_default_raised);
        let chosen =
            parse_settings(r#"{"latexCacheLimitMb":256,"latexCacheDefaultRaised":true}"#).unwrap();
        assert_eq!(chosen.latex_cache_limit_mb, 256);
        let small = parse_settings(r#"{"latexCacheLimitMb":128}"#).unwrap();
        assert_eq!(small.latex_cache_limit_mb, 128);
        let saved = serde_json::to_value(&old).unwrap();
        assert_eq!(saved["latexCacheDefaultRaised"], true);

        let enabled = r#"{"latexEnabled":true,"latexCacheLimitMb":512}"#;
        let loaded = parse_settings(enabled).expect("the new keys load");
        assert!(loaded.latex_enabled);
        assert_eq!(loaded.latex_cache_limit_mb, 512);
        let manual = parse_settings(r#"{"latexAutoCompile":false}"#).unwrap();
        assert!(!manual.latex_auto_compile);

        let typst_svc = parse_settings(r#"{"typstIncrementalService":true}"#).unwrap();
        assert!(typst_svc.typst_incremental_service);

        let native = parse_settings(
            r#"{"latexNativeEnabled":true,"latexNativeRoot":"C:/tex/bin","latexNativeEngine":"xelatex"}"#,
        )
        .expect("native keys load");
        assert!(native.latex_native_enabled);
        assert_eq!(native.latex_native_root.as_deref(), Some("C:/tex/bin"));
        assert_eq!(native.latex_native_engine, "xelatex");
        // The two backends are independent switches.
        assert!(!native.latex_enabled);
    }

    #[test]
    fn the_legacy_marker_is_adopted_only_when_the_switch_was_never_set() {
        assert!(super::adopt_latex_marker(Some("{}"), true));
        assert!(!super::adopt_latex_marker(Some("{}"), false));
        assert!(!super::adopt_latex_marker(
            Some(r#"{"latexEnabled":false}"#),
            true
        ));
        assert!(!super::adopt_latex_marker(
            Some(r#"{"latexEnabled":true}"#),
            true
        ));
    }

    #[test]
    fn ai_action_usage_defaults_empty_and_loads_a_legacy_file() {
        assert!(Settings::default().ai_action_usage.is_empty());
        let older =
            parse_settings(r#"{"theme": "dark"}"#).expect("a file without usage is still settings");
        assert!(older.ai_action_usage.is_empty());
        assert_eq!(older.theme, "dark");
    }

    #[test]
    fn ai_action_usage_round_trips_through_a_saved_file() {
        let raw = r#"{"aiActionUsage":[
            {"id":"continue","score":1,"at":1700000001000},
            {"id":"summarize","score":2.5,"at":1700000000000}
        ]}"#;
        let parsed = parse_settings(raw).expect("usage is additive");
        assert_eq!(parsed.ai_action_usage.len(), 2);
        // Stored strongest first, whatever order the file had.
        assert_eq!(parsed.ai_action_usage[0].id, "summarize");
        assert_eq!(parsed.ai_action_usage[0].score, 2.5);
        assert_eq!(parsed.ai_action_usage[1].id, "continue");

        let dir = std::env::temp_dir().join(format!("tt-ai-usage-rt-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState {
            settings: Mutex::new(Settings::default()),
            config_file: dir.join("settings.json"),
            export_availability: Mutex::new(ExportAvailability::default()),
            ai: crate::ai::AiState::default(),
        };
        let saved = state.save(parsed).expect("save settings");
        assert_eq!(saved.ai_action_usage.len(), 2);
        let text = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        let reread = parse_settings(&text).expect("the saved file loads");
        assert_eq!(reread.ai_action_usage, saved.ai_action_usage);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_usage_list_does_not_discard_the_rest_of_the_file() {
        // `parse_settings` falling back to defaults would lose every other
        // preference, so a malformed list is dropped on its own.
        let parsed = parse_settings(
            r#"{"aiActionUsage": "nope", "theme": "dark", "recentFiles": ["C:\\notes.md"]}"#,
        )
        .expect("a malformed usage list must not reset the settings");
        assert_eq!(parsed.theme, "dark");
        assert_eq!(parsed.recent_files.len(), 1);
        assert!(parsed.ai_action_usage.is_empty());
    }

    #[test]
    fn unusable_usage_entries_are_dropped() {
        let raw = r#"{"aiActionUsage":[
            {"id":"summarize","score":2,"at":1700000000000},
            {"id":"","score":1,"at":1700000000000},
            {"id":"continue","score":-1,"at":1700000000000},
            {"id":"ask","score":1e300,"at":1700000000000},
            {"id":"improve","score":"2","at":1700000000000},
            {"id":"tone","score":1,"at":18446744073709551615},
            {"id":"translate","score":1},
            {"id":"summarize","score":1,"at":1700000000000},
            {"id":"summarize","score":3,"at":1700000000000},
            "junk"
        ]}"#;
        let parsed = parse_settings(raw).expect("the usable entries survive");
        // The repeated id keeps its strongest score, not the last one.
        assert_eq!(parsed.ai_action_usage.len(), 1);
        assert_eq!(parsed.ai_action_usage[0].id, "summarize");
        assert_eq!(parsed.ai_action_usage[0].score, 3.0);
    }

    #[test]
    fn saving_caps_the_usage_list_by_score() {
        let entries: Vec<AiActionUsage> = (0..MAX_AI_USAGE_ENTRIES + 8)
            .map(|index| AiActionUsage {
                id: format!("action-{index}"),
                score: index as f64,
                at: 1_700_000_000_000,
            })
            .collect();
        let dir = std::env::temp_dir().join(format!("tt-ai-usage-cap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState {
            settings: Mutex::new(Settings::default()),
            config_file: dir.join("settings.json"),
            export_availability: Mutex::new(ExportAvailability::default()),
            ai: crate::ai::AiState::default(),
        };
        let saved = state
            .save(Settings {
                ai_action_usage: entries,
                ..Settings::default()
            })
            .expect("save settings");
        assert_eq!(saved.ai_action_usage.len(), MAX_AI_USAGE_ENTRIES);
        assert_eq!(
            saved.ai_action_usage[0].score,
            (MAX_AI_USAGE_ENTRIES + 7) as f64
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_settings_file_without_spellcheck_keys_comes_back_on() {
        // The container default would make a missing bool false. The field
        // default is what keeps an older file checking spelling.
        let settings = parse_settings("{}").expect("an empty object is still settings");
        assert!(settings.spellcheck);
        assert_eq!(settings.spellcheck_language, "auto");
        assert!(settings.spellcheck_words.is_empty());
        assert_eq!(settings.spellcheck_string_mode, "human");
        assert!(!settings.spellcheck_identifiers);
        assert!(settings.spellcheck_document_languages.is_empty());
    }

    #[test]
    fn chat_figures_default_on_and_an_older_file_keeps_them_on() {
        assert!(Settings::default().enable_widgets);
        let settings = parse_settings(r#"{"enableMermaid":false}"#).expect("older settings load");
        assert!(settings.enable_widgets);
        assert!(!settings.enable_mermaid);
        let off = parse_settings(r#"{"enableWidgets":false}"#).expect("the switch loads");
        assert!(!off.enable_widgets);
    }

    #[test]
    fn old_settings_without_a_zoom_load_at_one_hundred() {
        let settings = parse_settings("{}").expect("an empty object is still settings");
        assert_eq!(settings.zoom_level, 100);
        let zoomed = parse_settings(r#"{"zoomLevel":150}"#).expect("zoomLevel is additive");
        assert_eq!(zoomed.zoom_level, 150);
    }

    #[test]
    fn typography_defaults_are_the_system_preset() {
        let s = Settings::default();
        // Empty means "the built-in default for that role", which lives in
        // src/fonts.ts beside the reasoning for each stack. Storing the stacks
        // here would be a second copy to keep in step.
        assert_eq!(s.source_font, "");
        assert_eq!(s.body_font, "");
        assert_eq!(s.heading_font, "");
        assert_eq!(s.code_font, "");
        assert_eq!(s.body_font_size, 16);
        // The System preset's own starting point; the preference opts into a change.
        assert_eq!(s.math_font_scale, 95);
        // Code starts at its built-in 86% / 88% ratios; the reader raises or
        // lowers them from there.
        assert_eq!(s.code_font_scale, 100);
        // The HTML guest runs the document's scripts unless the reader opts out.
        assert!(s.html_preview_scripts);
        // Sizes and choices are per-preset adjustments, so a fresh profile has
        // none yet. An empty id means the frontend detects the matching preset
        // from the live values, which keeps an older settings file working.
        assert!(s.preset_overrides.is_empty());
        assert_eq!(s.typography_preset, "");
        // Off by default, because whether `->` should render as an arrow is a
        // genuine disagreement and the conservative answer is the plain one.
        assert!(!s.ligatures_in_code);
        // On by default, because proportional figures in a table are one of the
        // few typographic choices with a right answer.
        assert!(s.tabular_figures);
        assert!(!s.oldstyle_figures);
        assert!(!s.slashed_zero);
        // Rich paste is on, and remote images are downloaded unless the reader
        // changes that one select.
        assert!(s.rich_paste);
        assert_eq!(s.rich_paste_images, "download");
        // The delimiters a writer types most: both are on, matching Typora.
        assert!(s.auto_close_pairs);
        assert!(s.auto_close_tags);
    }

    #[test]
    fn auto_close_settings_round_trip() {
        let settings = Settings {
            auto_close_pairs: false,
            auto_close_tags: false,
            ..Settings::default()
        };
        let json = serde_json::to_string(&settings).unwrap();
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert!(!back.auto_close_pairs);
        assert!(!back.auto_close_tags);
    }

    #[test]
    fn rich_paste_settings_round_trip() {
        let settings = Settings {
            rich_paste: false,
            rich_paste_images: "url".into(),
            ..Settings::default()
        };
        let json = serde_json::to_string(&settings).unwrap();
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert!(!back.rich_paste);
        assert_eq!(back.rich_paste_images, "url");
    }

    #[test]
    fn preview_line_height_round_trips_per_preset() {
        for value in ["compact", "1.7", "2.0"] {
            let mut settings = Settings::default();
            settings.preset_overrides.insert(
                "renaissance".into(),
                PresetOverride {
                    preview_line_height: Some(value.into()),
                    ..PresetOverride::default()
                },
            );
            let json = serde_json::to_value(&settings).unwrap();
            assert_eq!(
                json["presetOverrides"]["renaissance"]["previewLineHeight"],
                value
            );
            let back: Settings = serde_json::from_value(json).unwrap();
            assert_eq!(
                back.preset_overrides["renaissance"]
                    .preview_line_height
                    .as_deref(),
                Some(value)
            );
        }
    }

    #[test]
    fn preset_override_without_preview_line_height_still_loads() {
        // A file written before the field existed, plus a hand-edited name this
        // build does not know: both load, and the absent one is not written back.
        let json = r#"{"presetOverrides":{"system":{"bodyFontSize":18},"notebook":{"previewLineHeight":"airy"}}}"#;
        let parsed: Settings = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.preset_overrides["system"].body_font_size, Some(18));
        assert_eq!(parsed.preset_overrides["system"].preview_line_height, None);
        assert_eq!(
            parsed.preset_overrides["notebook"]
                .preview_line_height
                .as_deref(),
            Some("airy")
        );
        let out = serde_json::to_string(&parsed.preset_overrides["system"]).unwrap();
        assert!(!out.contains("previewLineHeight"));
    }

    #[test]
    fn editor_line_height_round_trips_as_a_name() {
        let settings = Settings {
            editor_line_height: "compact".into(),
            ..Settings::default()
        };
        let json = serde_json::to_string(&settings).unwrap();
        assert!(json.contains(r#""editorLineHeight":"compact""#));
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(back.editor_line_height, "compact");
    }

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let parsed: Settings = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(parsed.theme, "dark");
        assert_eq!(parsed.view_mode, "split");
        assert!(parsed.sidebar_visible);
        // Settings written by an older build must still load, and the fields it
        // never wrote come back with the current defaults.
        assert_eq!(parsed.on_launch, "tabs");
        assert_eq!(parsed.editor_line_height, "normal");
        assert!(parsed.enable_math);
        assert!(!parsed.auto_save);
        assert_eq!(parsed.image_rule, "assetsFolder");
        assert!(parsed.image_apply_online);
        assert!(!parsed.image_auto_escape);
        assert!(parsed.rich_paste);
        assert_eq!(parsed.rich_paste_images, "download");
        assert!(parsed.auto_close_pairs);
        assert!(parsed.auto_close_tags);
        assert_eq!(parsed.code_font_scale, 100);
        assert!(parsed.preset_overrides.is_empty());
        assert_eq!(parsed.typography_preset, "");
    }

    #[test]
    fn a_settings_file_written_before_typography_existed_still_loads() {
        // Every typography field is new, so this is the case that matters: a
        // reader upgrading must not lose their settings or see the application
        // refuse to start. The font fields default to empty rather than to a
        // stack, which is what makes "unset" distinguishable from "chosen".
        let parsed: Settings =
            serde_json::from_str(r#"{"theme":"dark","editorFontSize":21}"#).unwrap();
        assert_eq!(parsed.theme, "dark");
        assert_eq!(parsed.editor_font_size, 21);
        assert_eq!(parsed.body_font, "");
        assert_eq!(parsed.body_font_size, 16);
        assert_eq!(parsed.math_font_scale, 95);
        assert_eq!(parsed.code_font_scale, 100);
        assert!(parsed.preset_overrides.is_empty());
        assert_eq!(parsed.typography_preset, "");
        assert!(parsed.html_preview_scripts);
        // `tabular_figures` is `#[serde(default = "default_true")]`, so the
        // serde default and the struct default have to agree or an upgrade would
        // silently change how tables render.
        assert_eq!(
            parsed.tabular_figures,
            Settings::default().tabular_figures,
            "the serde default for tabular_figures disagrees with Settings::default()"
        );
    }

    #[test]
    fn preset_overrides_round_trip_and_may_be_partial() {
        // A preset may remember only a subset of the four sizes; the others
        // must stay absent so the preset's default continues to apply.
        let parsed: Settings = serde_json::from_str(
            r#"{"presetOverrides":{"superfamily":{"editorFontSize":18,"bodyFontSize":19,"mathFontScale":83,"codeFontScale":116},"system":{"bodyFontSize":18}}}"#,
        )
        .unwrap();
        assert_eq!(
            parsed.preset_overrides["superfamily"].editor_font_size,
            Some(18)
        );
        assert_eq!(
            parsed.preset_overrides["superfamily"].body_font_size,
            Some(19)
        );
        assert_eq!(
            parsed.preset_overrides["superfamily"].math_font_scale,
            Some(83)
        );
        assert_eq!(
            parsed.preset_overrides["superfamily"].code_font_scale,
            Some(116)
        );
        assert_eq!(parsed.preset_overrides["system"].editor_font_size, None);
        assert_eq!(parsed.preset_overrides["system"].body_font_size, Some(18));
        assert_eq!(parsed.preset_overrides["system"].math_font_scale, None);
        assert_eq!(parsed.preset_overrides["system"].code_font_scale, None);

        let json = serde_json::to_value(&parsed).unwrap();
        assert_eq!(json["presetOverrides"]["superfamily"]["editorFontSize"], 18);
        assert_eq!(json["presetOverrides"]["superfamily"]["mathFontScale"], 83);
        assert_eq!(json["presetOverrides"]["superfamily"]["codeFontScale"], 116);
        assert!(
            json["presetOverrides"]["system"]
                .get("editorFontSize")
                .is_none(),
            "a missing size must stay absent rather than serialising as null"
        );
        assert!(
            json["presetOverrides"]["system"]
                .get("mathFontScale")
                .is_none(),
            "a missing size must stay absent rather than serialising as null"
        );
        assert!(
            json["presetOverrides"]["system"]
                .get("codeFontScale")
                .is_none(),
            "a missing size must stay absent rather than serialising as null"
        );
    }

    #[test]
    fn typography_preset_and_full_overrides_round_trip() {
        // The preset id is stored, not inferred. Faces and OpenType switches are
        // diffs from the preset's built-ins; fields that were not changed must
        // stay absent so a later build can still improve the rest of the preset.
        let parsed: Settings = serde_json::from_str(
            r#"{
                "typographyPreset":"custom",
                "presetOverrides":{"custom":{
                    "sourceFont":"\"Arial\", monospace",
                    "bodyFont":"\"Georgia\", serif",
                    "headingFont":"\"Georgia\", serif",
                    "codeFont":"\"Consolas\", monospace",
                    "ligaturesInCode":true,
                    "tabularFigures":false,
                    "oldstyleFigures":true,
                    "slashedZero":true
                }}
            }"#,
        )
        .unwrap();
        assert_eq!(parsed.typography_preset, "custom");
        let entry = &parsed.preset_overrides["custom"];
        assert_eq!(entry.source_font.as_deref(), Some("\"Arial\", monospace"));
        assert_eq!(entry.body_font.as_deref(), Some("\"Georgia\", serif"));
        assert_eq!(entry.heading_font.as_deref(), Some("\"Georgia\", serif"));
        assert_eq!(entry.code_font.as_deref(), Some("\"Consolas\", monospace"));
        assert_eq!(entry.ligatures_in_code, Some(true));
        assert_eq!(entry.tabular_figures, Some(false));
        assert_eq!(entry.oldstyle_figures, Some(true));
        assert_eq!(entry.slashed_zero, Some(true));
        assert_eq!(entry.editor_font_size, None);

        let json = serde_json::to_value(&parsed).unwrap();
        assert_eq!(json["typographyPreset"], "custom");
        assert_eq!(
            json["presetOverrides"]["custom"]["sourceFont"],
            "\"Arial\", monospace"
        );
        assert_eq!(json["presetOverrides"]["custom"]["tabularFigures"], false);
        assert!(
            json["presetOverrides"]["custom"]
                .get("editorFontSize")
                .is_none(),
            "an unadjusted size must stay absent, not serialise as null"
        );
    }

    #[test]
    fn favorites_start_empty_and_round_trip_in_order() {
        let settings = Settings::default();
        assert!(settings.favorites.is_empty());

        let settings = Settings {
            favorites: vec![
                "C:/Docs/a.md".into(),
                "C:/Docs/b.md".into(),
                "C:/Docs/c.md".into(),
            ],
            ..Settings::default()
        };
        let json = serde_json::to_string(&settings).unwrap();
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(
            back.favorites,
            vec!["C:/Docs/a.md", "C:/Docs/b.md", "C:/Docs/c.md"]
        );
    }

    #[test]
    fn adding_a_favorite_appends_in_order_and_deduplicates() {
        let mut settings = Settings::default();
        assert!(add_favorite_path(&mut settings, "C:/Docs/a.md").unwrap());
        assert!(add_favorite_path(&mut settings, "C:/Docs/b.md").unwrap());
        assert_eq!(settings.favorites, vec!["C:/Docs/a.md", "C:/Docs/b.md"]);

        // A repeat, including the platform's other spelling of the same path,
        // is a no-op and must not move the entry.
        assert!(!add_favorite_path(&mut settings, "C:/Docs/a.md").unwrap());
        #[cfg(windows)]
        assert!(!add_favorite_path(&mut settings, r"c:\docs\A.MD").unwrap());
        assert_eq!(settings.favorites, vec!["C:/Docs/a.md", "C:/Docs/b.md"]);
    }

    #[test]
    fn adding_at_the_cap_is_refused_without_evicting() {
        let mut settings = Settings::default();
        for index in 0..MAX_FAVORITES {
            assert!(add_favorite_path(&mut settings, &format!("C:/Docs/file{index}.md")).unwrap());
        }
        let first = settings.favorites[0].clone();
        let error = add_favorite_path(&mut settings, "C:/Docs/one-too-many.md").unwrap_err();
        assert!(error.contains(&MAX_FAVORITES.to_string()));
        assert_eq!(settings.favorites.len(), MAX_FAVORITES);
        assert_eq!(settings.favorites[0], first);
        assert!(
            !settings
                .favorites
                .iter()
                .any(|path| path.ends_with("one-too-many.md"))
        );

        // Removing one makes room again, and the new entry goes to the end.
        assert!(remove_favorite_path(&mut settings, "C:/Docs/file0.md"));
        assert!(add_favorite_path(&mut settings, "C:/Docs/one-too-many.md").unwrap());
        assert_eq!(settings.favorites.len(), MAX_FAVORITES);
        assert_eq!(
            settings.favorites.last().unwrap(),
            "C:/Docs/one-too-many.md"
        );
    }

    #[test]
    fn removing_one_favorite_leaves_the_others() {
        let mut settings = Settings {
            favorites: vec![
                "C:/Docs/a.md".into(),
                "C:/Docs/b.md".into(),
                "C:/Docs/c.md".into(),
            ],
            ..Settings::default()
        };
        assert!(remove_favorite_path(&mut settings, "C:/Docs/b.md"));
        assert_eq!(settings.favorites, vec!["C:/Docs/a.md", "C:/Docs/c.md"]);
        // Removing an absent path changes nothing.
        assert!(!remove_favorite_path(&mut settings, "C:/Docs/missing.md"));
        assert_eq!(settings.favorites.len(), 2);
    }

    #[test]
    fn favorites_are_deduplicated_and_capped_on_load() {
        let mut paths = vec![
            "C:/Docs/a.md".to_string(),
            "C:/Docs/a.md".to_string(),
            "C:/Docs/b.md".to_string(),
        ];
        for index in 0..MAX_FAVORITES {
            paths.push(format!("C:/Docs/file{index}.md"));
        }
        let raw = serde_json::json!({ "favorites": paths }).to_string();

        let parsed = parse_settings(&raw).expect("a favorites list is still settings");
        assert_eq!(parsed.favorites.len(), MAX_FAVORITES);
        assert_eq!(parsed.favorites[0], "C:/Docs/a.md");
        assert_eq!(parsed.favorites[1], "C:/Docs/b.md");
        assert_eq!(
            parsed
                .favorites
                .iter()
                .filter(|path| path.ends_with("a.md"))
                .count(),
            1
        );
    }

    #[test]
    fn an_old_files_sidebar_tab_migrates_to_favorites() {
        let parsed = parse_settings(r#"{"sidebarTab":"files"}"#).expect("old settings load");
        assert_eq!(parsed.sidebar_tab, "favorites");
        let parsed = parse_settings(r#"{"sidebarTab":"recent"}"#).expect("old settings load");
        assert_eq!(parsed.sidebar_tab, "recent");
        let parsed = parse_settings(r#"{"sidebarTab":"favorites"}"#).expect("new settings load");
        assert_eq!(parsed.sidebar_tab, "favorites");
    }

    #[test]
    fn the_explorer_tab_and_workspace_load_and_old_files_get_no_workspace() {
        // "explorer" is a new value, not the retired "files": it must survive.
        let parsed = parse_settings(
            r#"{"sidebarTab":"explorer","workspaceFolder":"C:\\thesis","explorerShowAll":true}"#,
        )
        .expect("workspace settings load");
        assert_eq!(parsed.sidebar_tab, "explorer");
        assert_eq!(parsed.workspace_folder.as_deref(), Some("C:\\thesis"));
        assert!(parsed.explorer_show_all);
        let old = parse_settings(r#"{"theme":"dark"}"#).expect("old settings load");
        assert_eq!(old.workspace_folder, None);
        assert!(!old.explorer_show_all);
    }

    #[test]
    fn engine_choices_load_old_files_keep_lualatex_and_unknown_names_are_dropped() {
        let fresh = Settings::default();
        assert_eq!(fresh.latex_bundled_engine, "xelatex");
        assert!(fresh.latex_native_prefers_xelatex);
        let old = parse_settings(r#"{"theme":"dark"}"#).expect("old settings load");
        assert_eq!(old.latex_bundled_engine, "lualatex");
        assert!(!old.latex_native_prefers_xelatex);
        assert!(old.latex_project_engines.is_empty());
        let parsed = parse_settings(
            r#"{"latexBundledEngine":"auto","latexProjectEngines":[
                {"main":"C:\\a\\main.tex","engine":"pdflatex"},
                {"main":"C:\\b\\main.tex","engine":"context"},
                {"main":"","engine":"xelatex"}]}"#,
        )
        .expect("engine settings load");
        assert_eq!(parsed.latex_bundled_engine, "auto");
        assert_eq!(
            parsed.latex_project_engines,
            vec![ProjectEngine {
                main: "C:\\a\\main.tex".into(),
                engine: "pdflatex".into()
            }]
        );
        let unknown =
            parse_settings(r#"{"latexBundledEngine":"tectonic"}"#).expect("settings load");
        assert_eq!(unknown.latex_bundled_engine, "xelatex");
    }

    #[test]
    fn a_settings_file_without_favorites_loads_with_an_empty_list() {
        let parsed = parse_settings(r#"{"theme":"dark"}"#).expect("old settings load");
        assert!(parsed.favorites.is_empty());
    }

    #[test]
    fn the_removed_show_hidden_preference_is_ignored_and_not_serialized() {
        let parsed =
            parse_settings(r#"{"showHiddenFiles":true}"#).expect("old settings still load");
        let json = serde_json::to_value(&parsed).unwrap();
        assert!(json.get("showHiddenFiles").is_none());
        assert!(json.get("favorites").is_some());
    }

    #[test]
    fn same_path_ignores_separators() {
        assert!(same_path(r"C:\Docs\a.md", "C:/Docs/a.md"));
        #[cfg(windows)]
        assert!(same_path(r"C:\Docs\a.md", r"c:\docs\A.MD"));
        #[cfg(not(windows))]
        assert!(!same_path("/Docs/a.md", "/docs/a.md"));
    }

    #[test]
    fn remembered_tabs_default_to_empty_and_come_back_from_old_files() {
        let s = Settings::default();
        assert!(s.last_tabs.is_empty());
        assert_eq!(s.last_active_tab, None);

        // A file written before the feature existed has neither key. It must
        // load, with the preference untouched and the list empty.
        let parsed: Settings =
            serde_json::from_str(r#"{"theme":"dark","onLaunch":"last"}"#).unwrap();
        assert_eq!(parsed.on_launch, "last");
        assert!(parsed.last_tabs.is_empty());
        assert_eq!(parsed.last_active_tab, None);
    }

    #[test]
    fn remembered_tabs_round_trip() {
        let settings = Settings {
            on_launch: "tabs".into(),
            last_tabs: vec![
                "C:/Docs/a.md".into(),
                "C:/Docs/b.md".into(),
                "C:/Docs/c.md".into(),
            ],
            last_active_tab: Some("C:/Docs/b.md".into()),
            ..Settings::default()
        };

        let json = serde_json::to_string(&settings).unwrap();
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(back.on_launch, "tabs");
        assert_eq!(
            back.last_tabs,
            vec!["C:/Docs/a.md", "C:/Docs/b.md", "C:/Docs/c.md"]
        );
        assert_eq!(back.last_active_tab.as_deref(), Some("C:/Docs/b.md"));
    }

    #[test]
    fn settings_load_caps_an_overlong_remembered_tab_list() {
        // Same guard as the recent list: a hand-edited file must not make the
        // next launch open hundreds of documents.
        let paths: Vec<String> = (0..=MAX_LAST_TABS)
            .map(|index| format!("C:/Docs/file{index}.md"))
            .collect();
        let raw = serde_json::json!({ "lastTabs": paths }).to_string();

        let parsed = parse_settings(&raw).expect("a tab list is still settings");
        assert_eq!(parsed.last_tabs.len(), MAX_LAST_TABS);
        assert_eq!(parsed.last_tabs[0], "C:/Docs/file0.md");
        assert_eq!(
            parsed.last_tabs[MAX_LAST_TABS - 1],
            format!("C:/Docs/file{}.md", MAX_LAST_TABS - 1)
        );
    }

    #[test]
    fn settings_load_caps_an_overlong_recent_list() {
        // A hand-edited file (or a future import) must not grow the sidebar
        // history without bound. The native submenu caps itself at 20
        // separately, so this test is about the store, not the menu.
        let paths: Vec<String> = (0..=MAX_RECENT)
            .map(|index| format!("C:/Docs/file{index}.md"))
            .collect();
        let raw = serde_json::json!({ "recentFiles": paths }).to_string();

        let parsed = parse_settings(&raw).expect("a recent list is still settings");
        assert_eq!(parsed.recent_files.len(), MAX_RECENT);
        assert_eq!(parsed.recent_files[0], "C:/Docs/file0.md");
        assert_eq!(
            parsed.recent_files[MAX_RECENT - 1],
            format!("C:/Docs/file{}.md", MAX_RECENT - 1)
        );
    }

    #[test]
    fn recent_files_are_newest_first_deduplicated_and_capped() {
        let mut settings = Settings::default();
        // One more than the limit, so the oldest entries must fall off.
        for index in 0..=MAX_RECENT {
            record_recent(&mut settings, &format!("C:/Docs/file{index}.md"));
        }

        assert_eq!(settings.recent_files.len(), MAX_RECENT);
        assert_eq!(
            settings.recent_files[0],
            format!("C:/Docs/file{MAX_RECENT}.md")
        );
        assert_eq!(settings.recent_files[MAX_RECENT - 1], "C:/Docs/file1.md");
        assert_eq!(settings.last_directory.as_deref(), Some("C:/Docs"));

        // Reopening an existing file moves it to the front instead of adding a
        // second copy, and the list stays at the cap.
        record_recent(&mut settings, "C:/Docs/file10.md");
        assert_eq!(settings.recent_files.len(), MAX_RECENT);
        assert_eq!(settings.recent_files[0], "C:/Docs/file10.md");
        assert_eq!(
            settings
                .recent_files
                .iter()
                .filter(|path| path.ends_with("file10.md"))
                .count(),
            1
        );

        // The same path under the platform's own identity is the same entry.
        #[cfg(windows)]
        {
            record_recent(&mut settings, r"c:\docs\FILE10.MD");
            assert_eq!(settings.recent_files.len(), MAX_RECENT);
            assert_eq!(settings.recent_files[0], r"c:\docs\FILE10.MD");
            assert_eq!(
                settings
                    .recent_files
                    .iter()
                    .filter(|path| path.to_lowercase().ends_with("file10.md"))
                    .count(),
                1
            );
        }
    }

    #[test]
    fn legacy_per_format_after_export_flags_become_global() {
        // The shape written by every release before the options moved out of
        // the format editor: the flags are on the formats, and no top-level
        // `afterOpenLocation` exists. The OR is deliberate — a user who ticked
        // one box on Word and another on PDF meant both actions.
        let legacy = r#"{
            "theme": "dark",
            "exportFormats": [
                {
                    "id": "docx", "label": "Word (.docx)", "extension": "docx",
                    "arguments": "-s -o ${outputPath}", "extraArguments": "",
                    "styleReference": "",
                    "afterOpenLocation": true, "afterOpenFile": true,
                    "afterRunCommand": false, "afterCommand": ""
                },
                {
                    "id": "pdf", "label": "PDF", "extension": "pdf",
                    "arguments": "-s -o ${outputPath}", "extraArguments": "",
                    "styleReference": "",
                    "afterOpenLocation": false, "afterOpenFile": false,
                    "afterRunCommand": true, "afterCommand": "echo ${outputPath}"
                }
            ]
        }"#;
        let parsed = parse_settings(legacy).expect("legacy settings should load");
        assert_eq!(parsed.theme, "dark");
        assert!(parsed.after_open_location);
        assert!(parsed.after_open_file);
        assert!(parsed.after_run_command);
        assert_eq!(parsed.after_command, "echo ${outputPath}");
        // The old keys are gone from the formats in memory, so saving cannot
        // bring them back for an older build to read.
        let json = serde_json::to_value(&parsed).unwrap();
        let formats = json["exportFormats"].as_array().unwrap();
        assert!(formats.iter().all(|f| f.get("afterOpenLocation").is_none()));
        assert!(formats.iter().all(|f| f.get("afterCommand").is_none()));
        // But the format itself survives untouched.
        assert_eq!(parsed.export_formats[0].id, "docx");
        assert_eq!(parsed.export_formats[0].label, "Word (.docx)");
    }

    #[test]
    fn explicit_global_after_export_flags_are_not_overwritten_by_legacy_ones() {
        // Once the file has a top-level key it belongs to the new shape. If the
        // user unticks the global box, the stale per-format true values must not
        // silently turn it back on at the next start.
        let current = r#"{
            "afterOpenLocation": false,
            "afterOpenFile": false,
            "afterRunCommand": false,
            "afterCommand": "",
            "exportFormats": [
                {
                    "id": "docx", "label": "Word (.docx)", "extension": "docx",
                    "arguments": "-s -o ${outputPath}", "extraArguments": "",
                    "styleReference": "",
                    "afterOpenLocation": true, "afterOpenFile": true,
                    "afterRunCommand": true, "afterCommand": "rm -rf /"
                }
            ]
        }"#;
        let parsed = parse_settings(current).expect("current settings should load");
        assert!(!parsed.after_open_location);
        assert!(!parsed.after_open_file);
        assert!(!parsed.after_run_command);
        assert_eq!(parsed.after_command, "");
    }

    #[test]
    fn after_export_defaults_reveal_the_folder_only() {
        // Revealing where the file landed is the useful default; launching the
        // file in another application and an arbitrary command are opt-ins.
        let settings = Settings::default();
        assert!(settings.after_open_location);
        assert!(!settings.after_open_file);
        assert!(!settings.after_run_command);
        assert!(settings.after_command.is_empty());
        // An older file that has no after-export keys at all gets the same
        // answers, not the struct's serde defaults by accident.
        let parsed = parse_settings(r#"{"theme":"dark"}"#).expect("old settings load");
        assert!(parsed.after_open_location);
        assert!(!parsed.after_open_file);
        assert!(!parsed.after_run_command);
    }

    #[test]
    fn a_default_profile_from_the_old_shape_gets_the_new_after_export_default() {
        // This is the shape every release before the options became global
        // actually wrote: the flags are on each format, and a reader who never
        // touched them has all of them `false`. The presence of the keys must
        // not be read as a choice, or upgrading would silently keep the folder
        // unopened and deny the new default to every existing install.
        let untouched = r#"{
            "theme": "dark",
            "exportFormats": [
                {
                    "id": "docx", "label": "Word (.docx)", "extension": "docx",
                    "arguments": "-s -o ${outputPath}", "extraArguments": "",
                    "styleReference": "",
                    "afterOpenLocation": false, "afterOpenFile": false,
                    "afterRunCommand": false, "afterCommand": ""
                }
            ]
        }"#;
        let parsed = parse_settings(untouched).expect("an untouched old profile loads");
        assert!(
            parsed.after_open_location,
            "an untouched old profile must get the shipped default, not a false nobody chose"
        );
        assert!(!parsed.after_open_file);
        assert!(!parsed.after_run_command);
        assert_eq!(parsed.after_command, "");

        // A reader who did choose something keeps exactly that choice.
        let chose = r#"{
            "exportFormats": [
                {
                    "id": "docx", "label": "Word (.docx)", "extension": "docx",
                    "arguments": "-s -o ${outputPath}", "extraArguments": "",
                    "styleReference": "",
                    "afterOpenLocation": false, "afterOpenFile": true,
                    "afterRunCommand": false, "afterCommand": ""
                }
            ]
        }"#;
        let parsed = parse_settings(chose).expect("a profile with a choice loads");
        assert!(!parsed.after_open_location);
        assert!(
            parsed.after_open_file,
            "an explicit choice is carried forward, not replaced by the new default"
        );
    }

    #[test]
    fn launch_defaults_to_the_working_set_and_autosave_stays_opt_in() {
        // A fresh profile reopens the documents that were open. Auto Save is
        // deliberately still off: it writes the reader's file in the background,
        // which is a change they have to ask for.
        let settings = Settings::default();
        assert_eq!(settings.on_launch, "tabs");
        assert!(!settings.auto_save);
        // Nothing has been shown yet, so the first launch still introduces the
        // application before "tabs" has anything to restore.
        assert!(!settings.welcome_seen);

        let parsed = parse_settings(r#"{"theme":"dark"}"#).expect("old settings load");
        assert_eq!(parsed.on_launch, "tabs");
        assert!(!parsed.auto_save);
        // An existing profile has already been introduced: it must not be shown
        // the welcome document again just because this field is new.
        assert!(!parsed.welcome_seen);

        // An explicit choice still wins over the default.
        let chosen = parse_settings(r#"{"onLaunch":"welcome","autoSave":true}"#)
            .expect("an explicit choice loads");
        assert_eq!(chosen.on_launch, "welcome");
        assert!(chosen.auto_save);

        // The flag round-trips, so the second launch takes the "tabs" path.
        let seen = parse_settings(r#"{"welcomeSeen":true}"#).expect("the flag loads");
        assert!(seen.welcome_seen);
    }

    #[test]
    fn inline_markdown_extensions_default_on_and_an_older_file_keeps_them_on() {
        let fresh = Settings::default();
        assert!(fresh.enable_highlight && fresh.enable_subscript && fresh.enable_superscript);
        // A file written before the three preferences existed turns them on.
        let older = parse_settings(r#"{"enableMath":false}"#).expect("an older file loads");
        assert!(older.enable_highlight && older.enable_subscript && older.enable_superscript);
        let off = parse_settings(
            r#"{"enableHighlight":false,"enableSubscript":false,"enableSuperscript":false}"#,
        )
        .expect("the preferences load");
        assert!(!off.enable_highlight && !off.enable_subscript && !off.enable_superscript);
        let json = serde_json::to_string(&off).unwrap();
        assert!(json.contains(r#""enableSubscript":false"#));
    }
}
