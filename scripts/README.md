# Script catalog

Use npm and Node 24. The shipped application does not execute these tools.
Run the cheapest relevant check first; `npm test -- --list` lists the functional
layers in their execution order. Build before the UI layers unless testing an
already-built isolated binary. On Windows invoke every cargo/Tauri command through
`scripts/with-msvc.cmd` or `scripts/cargo-vcvars.cmd`.

## Publication safeguards

| Command | Purpose |
| --- | --- |
| `npm run repo:hygiene` | Inspect the staged Git snapshot, private/artifact paths, public inventory and synthetic user paths |
| `npm run repo:hygiene:history` | Also inspect all reachable HEAD trees and commit identities |
| `npm run repo:hygiene:test` | Real temporary-Git regressions, including forced additions and historical exposure |
| `npm run security:scan` | Scan staged blob contents with SHA-256-pinned Gitleaks; source lines/secrets are not printed |
| `npm run security:history` | Scan the staged snapshot, complete reachable text blobs, diffs and commit/tag metadata |
| `npm run security:self-test` | Confirm that a temporary synthetic credential is rejected |
| `npm run security:hooks` | Install pre-commit/pre-push without replacing a custom hook configuration |
| `npm run format:staged` | Prettier and rustfmt checks on the staged files; pre-commit runs it so a formatting-only CI failure cannot be committed |

The scanner is downloaded to the OS cache only by an explicit development check,
verified before extraction and verified again as an executable on every run. Git
snapshots/reports are temporary and removed after scanning. Hooks inspect the
index at commit and every outgoing ref at push; `git add -f` cannot bypass policy.
CI reports a failed publication after a push, so keep local hooks and GitHub push
protection enabled. Changing the policy/scanner/workflows needs owner review.

Fixtures and public images/documents are listed with purposes in
[public-assets.json](fixtures/public-assets.json). Image hashes require an explicit inventory update when image bytes change;
review pixels and metadata before updating them. Preserve include trees and
license files. Private records and source captures must remain outside this tree.

## Capture, image and probe helpers

| Script | Usage and purpose |
| --- | --- |
| `screenshot.mjs` | `[port] [output.png] [setupExpression]`; captures an explicitly running window; defaults to a new OS temporary directory |
| `math-render-check.mjs` | `[port]`; checks the synthetic math corpus and saves diagnostic captures outside the checkout |
| `optimize-site-images.py` | `--check` validates canonical public WebP sizes/container metadata using Python only; `--write --source <private-captures>` needs Pillow; `MDRAFT_CAPTURE_DIR` can provide that explicit source |
| `preview-group-prototype.mjs` | Test-only grouping helpers imported by the performance suite; never application code |
| `preview-native-compare.mjs` | `[port]`; CDP/native preview comparison run by the isolated test harness |
| `latex-texpresso-test.mjs` | `[port]`; opt-in isolated TeXpresso layer (needs `MDRAFT_TEXPRESSO_MIRROR` and `MDRAFT_TEXPRESSO_ENGINE`): frame boot, the book's TeX Live font found by family name under XeLaTeX, correspondence, export, an unchanged return drawing its stored PDF without starting another frame, followed by a real edit that starts live rendering, the split Compile menu's Recompile from Scratch (new session, cleared logs, status), links followed instead of mapped (a destination scrolls the preview, a web address reaches a stubbed opener), privacy and the switch back |
| `latex-texpresso-limits-test.mjs` | `[port]`; opt-in isolated layer `latex-texpresso-limits` (needs `MDRAFT_TEXPRESSO_MIRROR` and `MDRAFT_TEXPRESSO_ENGINE`): the XeLaTeX preview draws virtual fonts (T1 Times and Charter: no font warning, inked pixels on the page canvas); a build the engine abandons (the frame's `Failed after …: The engine ran out of memory`, forced at the export) reads PDF with errors with a partial PDF, Export › PDF and Print off and the installed-TeX route in Logs; that verdict releases the frame and draws the partial PDF with PDF.js, an edit then starts no build, and Compile starts a new frame that reads PDF ready again, after which edits build again |
| `latex-pdf-image-test.mjs` | `[port]`; opt-in isolated layer `latex-pdf-image` (needs `MDRAFT_TEXPRESSO_MIRROR` and `MDRAFT_TEXPRESSO_ENGINE`): the TeXpresso preview draws a PDF figure with pdf.js (no `renderer: cannot load image`, the figure's pixels on the page) and the frame's own export carries it |
| `latex-pdf-image-fixture.mjs` | No arguments; writes the git-ignored `samples/latex-pdf-image/figures/swatch.pdf` that the `latex-pdf-image` layer includes (the runner calls it as the layer's `prepare` step, because the repository refuses committed PDFs) |
| `latex-perf-baseline.mjs` | `<runs-dir> [--out=path]`; combines performance results, defaulting to an OS temporary output folder |
| `build-icons.mjs` | `--source <master.png> [--out src-tauri/icons]`; regenerate public installer/window icons from an explicitly selected master |
| `fetch-fonts.ps1` | Refresh pinned font assets; requires Python/fonttools/brotli and is not needed for ordinary builds |
| `build-linux.sh` | Linux-only build/staging; runs in WSL/container/Linux, not cross-compilation from Windows |
| `with-msvc.cmd`, `cargo-vcvars.cmd` | Load the Windows C++ toolchain before cargo or Tauri |
| `texpresso-patch.mjs` | `<upstream ocaml-worker.js\|ocaml.js> <output\|--check>`; produces the patched TeXpresso worker, which resolves on-demand project files from the folder listings and local TEXMF libraries in TeX's search order and reports a full trail arena instead of restarting from scratch, and the patched `ocaml.js`, whose page renderer finds images and fonts through the same resolver (verifies the upstream hash, that each edit's anchor matches once and that the result parses); `--check` compares the result with the pin in `src-tauri/texpresso.json` |
| `texpresso-pdfjs-assets.mjs` | `<engine release dir> [--write]`; copies pdf.js 6.4.299's worker and its `cmaps/`, `standard_fonts/`, `wasm/` and `iccs/` data from `pdfjs-dist` into the engine's `vendor/pdfjs/` and prints their pins (`--write` replaces the `vendor/pdfjs/` pins in `src-tauri/texpresso.json`); refuses unless `pdfjs-dist` is that version and its `pdf.min.mjs` equals the release's byte for byte |
| `texpresso-font-families.mjs` | `[--from <origin-url\|data-dir>]... [--check]`; regenerates `src/texpresso/font-families.json` (the TeX Live family table the XeLaTeX preview turns into `<Family>.fontspec` files) from luaotfload's names database in the pinned `.luatex-cache` and the pinned bundle list, verified against `src-tauri/texpresso.json`; each file comes from the first `--from` that has it (default: the pinned origin); `--check` compares instead of writing. Rerun after a snapshot bump: `npm run texpresso:unit` fails until the table's recorded pins match |
| `texpresso-origin-server.mjs` | `--mount /prefix=<dir>` (repeatable) `[--port 8717] [--record <file>] [--latency <ms>] [--fail <text>=<status>] [--corrupt <text>] [--truncate <text>]`; loopback-only stand-in for the production origin with the bucket's object layout and headers |
| `texpresso-archive.mjs` | `--engine <dir> --data <dir> [--fetch [origin]] [--write]`; builds the two reproducible install archives (`install/engine-<sha16>.zip` with every engine asset, `install/core-<sha16>.zip` with the bundle list, digest table and formats) from the pinned files and prints their pins (`--write` replaces `archives` in `src-tauri/texpresso.json`); refuses any input that differs from its pin; `--fetch` copies missing pinned files from the origin, verified |
| `texpresso-origin-check.mjs` | `[origin] [--all] [--sample <n>] [--concurrency <n>]`; read-only proof that an origin serves exactly the pinned engine, bundle, digest table and install archives (every archive member against its pin; `--all` fetches all 163,011 bundle files, otherwise an evenly spread sample); one PASS/FAIL line per check, non-zero exit on any FAIL |
| `texpresso-r2-upload.mjs` | `--bucket <name> [--data <mirror>] [--engine <dir>] [--phitex <archive>] [--snapshot <id>] [--release <id>] [--dry-run] [--verify] [--digests-only] [--archives-only] [--force]`; uploads the mirror, engine files, a pinned PhiTeX archive or the pinned install archives to Cloudflare R2 with `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, skipping keys already there at the right size; `--phitex` verifies the archive against `src-tauri/phitex.json` and uploads it to `phitex/<archive.path>`; `--archives-only` sends just the archives; `--verify` compares the bucket without uploading |
| `optional-tools-test.mjs` | `npm test -- --only optional-tools`; isolated first-run offer, context setup, background progress and the Preferences › Export pandoc button checks |
| `backup-test.mjs` | `npm test -- --only backup`; isolated Data controls, ZIP creation, safety backup, cancellation and headless restore/restart with synthetic text |
| `typst-service-install-test.mjs` | `[port]`; opt-in isolated install test for the published Typst companion service (`MDRAFT_TYPST_SERVICE_E2E=1 npm test -- --only typst-service-install`); verifies the pinned release archive, unpacked binary and an in-process service compile |

GUI/CDP tests require an isolated test app and the fixture the harness selects.
They must not reset a user's settings/profile. Node's WebSocket CDP scripts enable
Runtime, await promises, check exceptionDetails and exit nonzero on failed checks.

The opt-in `latex-tab-cache` layer runs twenty warm tab switches, a manual
return to a different LaTeX root, and a switch away from a live compile. It logs
tab and preview latency, title IPC, snapshot timings and renderer long tasks.
It uses the local TeXpresso mirror and temporary synthetic documents by default.
For a read-only benchmark of existing projects, pass
`MDRAFT_LATEX_TAB_PROBE_FILES` as a JSON array containing the book and parent
document paths in that order.

## Rich paste regression corpus

Run the app-free paste checks under Node 24 in increasing cost:

1. `npm run paste:convert` — unit and regression assertions for clipboard MIME selection, HTML fragment bounds, visibility, tables, lists, contextual escaping, all five readers/writers, and formula preservation.
2. `npm run paste:semantics` — generated inline emphasis/spacing/boundary matrix (2,310 cases across Markdown and AsciiDoc), generated `rowspan`/`colspan` coordinate grids (140 cases), all 25 direct reader-to-writer routes, and real CodeMirror `EditorState` insertion boundaries. Both suites run in Quality CI (`App-free safety`).
3. `npm run preview:dom` — isolated headless Chromium verification of sanitized preview output, including contextual rich-paste cases.
4. `npm test -- --only paste` — isolated native Tauri/WebView2 UI suite (`scripts/rich-paste-test.mjs`) for `Ctrl+V`, `Ctrl+Shift+V`, undo, saved/inferred destinations, multiple selections, Find/Replace isolation, and async image paste.

To add a producer-agnostic generated test case:

- Build the input synthetically in `scripts/paste-semantics-test.mjs` (no captured user content or external URLs) by extending a dimension array or adding an invariant section.
- Assert against an independent oracle (rendered DOM text + style signature, expanded coordinate grid, target parser tree, or real CodeMirror transaction) rather than round-tripping through the reader under test.
- When a generated case fails, reduce it to a minimal targeted regression in `scripts/paste-convert-test.mjs` alongside the fix.

## npm command inventory

The command names below correspond directly to `package.json`. Scripts also carry
usage comments; use those for optional arguments. Any new script must be added
here with its public purpose and, for owner sessions, to the private catalog.

| Command | Runs |
| --- | --- |
| `npm run dev` | `vite` |
| `npm run build` | `tsc --noEmit && vite build` |
| `npm run format` | `prettier --write "src/**/*.{ts,js,css}" "site/**/*.{html,css,js}" "scripts/**/*.mjs" "*.{json,ts,html}"` |
| `npm run format:check` | `prettier --check "src/**/*.{ts,js,css}" "site/**/*.{html,css,js}" "scripts/**/*.mjs" "*.{json,ts,html}"` |
| `npm run format:staged` | `node scripts/format-staged.mjs` |
| `npm run lint` | `eslint src` |
| `npm run knip` | `knip --include dependencies,unlisted` |
| `npm run preview` | `vite preview` |
| `npm run tauri` | `tauri` |
| `npm run dist` | `node scripts/dist.mjs` |
| `npm run stage` | `node scripts/stage-artifacts.mjs` |
| `npm run check:version` | `node scripts/check-version.mjs` |
| `npm run icons` | `node scripts/build-icons.mjs` |
| `npm run smoke` | `node scripts/dom-smoke.mjs` |
| `npm run sync` | `node scripts/scroll-sync-test.mjs` |
| `npm run sync:unit` | `node scripts/scroll-sync-unit.mjs` |
| `npm run encoding:unit` | `node scripts/encoding-unit.mjs` |
| `npm run encoding:dialog` | `node scripts/encoding-dialog-test.mjs` |
| `npm run editor:tools:unit` | `node scripts/editor-tools-unit.mjs` |
| `npm run word-sync` | `node scripts/word-sync-test.mjs` |
| `npm run autoclose` | `node scripts/autoclose-test.mjs` |
| `npm run emmet` | `node scripts/emmet-test.mjs` |
| `npm run emmet:unit` | `node scripts/emmet-unit.mjs` |
| `npm run autoclose:unit` | `node scripts/autoclose-unit.mjs` |
| `npm run fuzzy:unit` | `node scripts/fuzzy-unit.mjs`; the Explorer filter's fuzzy path matcher: ranking, accents, highlight positions and a 50 000-path speed bound |
| `npm run completion:unit` | `node scripts/completion-unit.mjs` |
| `npm run completion:latex:unit` | `node scripts/completion-latex-unit.mjs` |
| `npm run latex:references:unit` | `node scripts/latex-references-unit.mjs` |
| `npm run latex:diagnostics:unit` | `node scripts/latex-diagnostics-unit.mjs` |
| `npm run latex:native:unit` | `node scripts/latex-native-unit.mjs` |
| `npm run latex:outline:unit` | `node scripts/latex-outline-unit.mjs` |
| `npm run latex:word-map:unit` | `node scripts/latex-word-map-unit.mjs` |
| `npm run reflow:unit` | `node scripts/reflow-unit.mjs` |
| `npm run reflow` | `node scripts/reflow-test.mjs` |
| `npm run pdf:map-worker:unit` | `node scripts/pdf-page-worker-unit.mjs` |
| `npm run pdf:map:perf` | `node scripts/pdf-map-performance.mjs` |
| `npm run pdf:map:webview` | `node scripts/pdf-webview-performance.mjs` |
| `npm run test:harness:unit` | `node scripts/test-harness-ownership-unit.mjs`; test-process ownership and test-profile engine-link preservation |
| `npm run texpresso:unit` | `node scripts/texpresso-unit.mjs`; selection, fallbacks, protocol, pins, local libraries and the XeLaTeX font family files |
| `npm run build:phitex` | rebuild `src-tauri/phitex-shell/bundles/` from the vendored viewer and a pinned `engine-worker.js` |
| `npm run phitex:frame` | Linux-only WebKitWebDriver check of the PhiTeX frame: page, gestures, marks, logs and PDF; set `MDRAFT_PHITEX_TEST_TEX`/`MDRAFT_PHITEX_SKIP_GESTURES`/`MDRAFT_PHITEX_PDF_OUT` for a link or minted fixture |
| `npm run latex:texmf:unit` | `node scripts/latex-texmf-unit.mjs` |
| `npm run latex:correspondence:unit` | `node scripts/latex-correspondence-unit.mjs` |
| `npm run latex:perf` | `node scripts/latex-performance-test.mjs` |
| `npm run latex:perf:baseline` | `node scripts/latex-perf-baseline.mjs` |
| `npm run latex:perf:book` | `node scripts/latex-perf-book.mjs` |
| `npm run latex:perf:native` | `node scripts/latex-perf-native.mjs` |
| `npm run latex:scheduler:unit` | `node scripts/latex-scheduler-unit.mjs` |
| `npm run latex:outline:project:unit` | `node scripts/latex-outline-project-unit.mjs` |
| `npm run latex:root` | `node scripts/latex-root-test.mjs` |
| `npm run latex:format:unit` | `node scripts/latex-format-unit.mjs` |
| `npm run web:format:unit` | `node scripts/web-format-unit.mjs` |
| `npm run plaintext:unit` | `node scripts/plaintext-preview-unit.mjs` |
| `npm run yaml:unit` | `node scripts/yaml-preview-unit.mjs` |
| `npm run json:unit` | `node scripts/json-preview-unit.mjs` |
| `npm run audit` | `node scripts/audit-document.mjs` |
| `npm run math` | `node scripts/math-render-check.mjs` |
| `npm run syntax` | `node scripts/syntax-theme-test.mjs` |
| `npm run html` | `node scripts/html-preview-test.mjs` |
| `npm run export` | `node scripts/export-test.mjs` |
| `npm run export:paths:unit` | `node scripts/export-paths-unit.mjs` |
| `npm run optional-tools:unit` | `node scripts/optional-tools-unit.mjs` |
| `npm run export:browser` | `node scripts/export-browser-test.mjs` |
| `npm run pdf:visual` | `node scripts/pdf-visual-check.mjs` |
| `npm run pdf:native` | `node scripts/pdf-native-test.mjs` |
| `npm run typography` | `node scripts/typography-test.mjs` |
| `npm run typography:unit` | `node scripts/typography-unit.mjs` |
| `npm run shortcuts` | `node scripts/shortcut-test.mjs` |
| `npm run menu` | `node scripts/menu-test.mjs` |
| `npm run tabs` | `node scripts/document-tabs-test.mjs` |
| `npm run favorites` | `node scripts/favorites-test.mjs` |
| `npm run tabs:restore:unit` | `node scripts/tabs-restore-unit.mjs` |
| `npm run typst:map:unit` | `node scripts/typst-page-map-unit.mjs` |
| `npm run latex:sync:unit` | `node scripts/latex-sync-unit.mjs` |
| `npm run latex:native` | `node scripts/latex-native-test.mjs` |
| `npm run latex:ondemand` | `node scripts/latex-on-demand-test.mjs` |
| `npm run latex:texmf:image` | `node scripts/latex-texmf-image-test.mjs` — opt-in layer `latex-texmf-image`: a generated image only a local TEXMF library class names, under XeLaTeX and LuaLaTeX, and a project image of the same name, measured on the preview's canvas, in the frame's console and in the export |
| `npm run html:map:unit` | `node scripts/html-source-map-unit.mjs` |
| `npm run block:map:unit` | `node scripts/block-map-unit.mjs` |
| `npm run widgets:unit` | `node scripts/widgets-unit.mjs` — chat-assistant figure fences: fixtures in `samples/chat-figures.md`, expression evaluation, and hostile markup that must stay a code block. |
| `npm run ai` | `node scripts/ai-assistant-test.mjs` |
| `npm run ai:unit` | `node scripts/ai-unit.mjs` |
| `npm run ai:live` | `node scripts/ai-live-test.mjs` |
| `npm run read-aloud` | `node scripts/read-aloud-test.mjs` |
| `npm run read-aloud:unit` | `node scripts/read-aloud-unit.mjs` |
| `npm run recent` | `node scripts/recent-menu-test.mjs` |
| `npm run test:sessions` | `node scripts/sessions-test.mjs` |
| `npm run backup:unit` | `node scripts/backup-unit.mjs` — bounded capture, Unicode and acknowledgement checks for unsaved text. |
| `npm run p0:unit` | `node scripts/p0-unit.mjs` |
| `npm run filename:unit` | `node scripts/filename-unit.mjs` |
| `npm run p0:lifecycle` | `node scripts/p0-lifecycle-test.mjs` |
| `npm run single:instance` | `node scripts/single-instance-test.mjs` |
| `npm run preview:zoom` | `node scripts/preview-zoom-test.mjs` |
| `npm run data-files` | `node scripts/data-files-gui-test.mjs` — harness layer `data-files`: plain text, YAML and JSON previews in the running app (as-written text, structured tree, clicks to source, scroll sync, lint, Format Document) on `samples/data-files/notes.txt` and `config.yaml` and `catalog.json`; edits are never saved. |
| `npm run preview:unit` | `node scripts/preview-render-unit.mjs` |
| `npm run md-extensions:unit` | `node scripts/markdown-extensions-unit.mjs` — footnotes, highlight/subscript/superscript and ```` ```math ```` fences in the preview pipeline, including incremental re-renders of `samples/markdown-extensions.md`. |
| `npm run preview:worker:unit` | `node scripts/preview-worker-unit.mjs` |
| `npm run preview-owner:unit` | `node scripts/preview-owner-unit.mjs` |
| `npm run preview-freshness:unit` | `node scripts/preview-freshness-unit.mjs` |
| `npm run preview-store:unit` | `node scripts/preview-store-unit.mjs` |
| `npm run preview:dom` | `node scripts/preview-dom-test.mjs` |
| `npm run preview:perf` | `node scripts/preview-performance-test.mjs` |
| `npm run preview:bench` | `node scripts/prose-render-bench.mjs --verify-equivalence` |
| `npm run prose:phase:unit` | `node scripts/prose-phase-unit.mjs` |
| `npm run typewriter` | `node scripts/typewriter-test.mjs` |
| `npm run paste:convert` | `node scripts/paste-convert-test.mjs` |
| `npm run paste:semantics` | `node scripts/paste-semantics-test.mjs` — generated inline emphasis/spacing matrix (2,310 cases), table coordinate grids (140 cases), 25 direct routes, and real CodeMirror insertion boundaries |
| `npm run paste` | `node scripts/rich-paste-test.mjs` |
| `npm run asciidoc` | `node scripts/asciidoc-test.mjs` |
| `npm run asciidoc:export:unit` | `node scripts/asciidoc-export-unit.mjs` |
| `npm run image:syntax` | `node scripts/image-syntax-test.mjs` |
| `npm run image:rules` | `node scripts/image-rules-test.mjs` |
| `npm run links` | `node scripts/link-navigation-test.mjs` |
| `npm run links:unit` | `node scripts/link-target-unit.mjs` |
| `npm run typst:preview` | `node scripts/typst-preview-test.mjs` |
| `npm run typst:perf` | `node scripts/typst-performance-test.mjs` |
| `npm run typst:scheduler:unit` | `node scripts/typst-scheduler-unit.mjs` |
| `npm run licence` | `node scripts/licence-test.mjs` |
| `npm run spellcheck` | `node scripts/spellcheck-test.mjs` |
| `npm run spellcheck:unit` | `node scripts/spellcheck-unit.mjs` |
| `npm run format:document` | `node scripts/format-document-test.mjs` |
| `npm run images` | `node scripts/image-paste-test.mjs` |
| `npm run screenshot` | `node scripts/screenshot.mjs` |
| `npm run site` | `node scripts/build-site.mjs` |
| `npm run site:serve` | `node scripts/build-site.mjs --serve` |
| `npm run site:images` | `python scripts/optimize-site-images.py --write` |
| `npm run site:images:check` | `python scripts/optimize-site-images.py --check` |
| `npm run check:rust` | `cargo check --manifest-path src-tauri/Cargo.toml` |
| `npm run test` | `node scripts/test-all.mjs` |
| `npm run test:rust` | `cargo test --manifest-path src-tauri/Cargo.toml` |
| `npm run repo:hygiene` | `node scripts/repo-hygiene.mjs` |
| `npm run repo:hygiene:history` | `node scripts/repo-hygiene.mjs --history` |
| `npm run repo:hygiene:test` | `node scripts/repo-hygiene-test.mjs` |
| `npm run security:scan` | `node scripts/security-scan.mjs --staged` |
| `npm run security:history` | `node scripts/security-scan.mjs --history` |
| `npm run security:self-test` | `node scripts/security-scan.mjs --self-test` |
| `npm run security:hooks` | `node scripts/install-security-hooks.mjs` |
