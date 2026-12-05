# The TeXpresso shell

The page MDraft loads in the preview frame of the TeXpresso backend. Everything
here is embedded in the executable and served by
`src-tauri/src/latex_texpresso.rs` at `mdraft-tex://…/texpresso/`. Decision:
[the production ADR](../../docs/architecture.md).

## What is ours and what is not

| File | Origin |
| --- | --- |
| `index.html`, `texpresso.css`, `theme.js` | The markup, styles and theme script of the TeXpresso web application's page, build `log-based-completion-2-ga271257`. The inline scripts and styles were moved into files so the frame's Content-Security-Policy needs no `'unsafe-inline'` for scripts. |
| `config.js` | TeXpresso's `config.js`, rewritten: the `tt2026` bundle only, data from `/texpresso-data/`, and every optional service (`feedback`, `crashes`, `mailbox`, `dropbox`, `github`, `movedFrom`, ICE servers) switched off. |
| `worker.js` | TeXpresso's worker entry, reduced to the two imports it needs. |
| `mdraft-pre.js`, `mdraft-boot.js`, `mdraft-bridge.js`, `mdraft-embedded.css` | MDraft's: dialog suppression and the service-worker shadow, engine selection before start, the `postMessage` bridge, and the styles that hide the application's own editor and toolbar. |
| `mdraft-files.js` | MDraft's: the folder listings, the project route and the library index, read by the worker for the engine and by the bridge for the page renderer, so both resolve a name the same way. |

Not here, on purpose: `sw.js`, the web manifest, icons and the manual.

The application itself (`ocaml.js`, `ocaml-worker.js`, the engines, `xdvipdfmx`
and `vendor/`) is **not in this repository**. It is downloaded on demand from
the origin named in `src-tauri/texpresso.json`, and each file is refused unless
it matches the SHA-256 pinned there. The pins were taken from the copy captured
on 2026-11-20 and compared, byte for byte, with the files the release serves.
`vendor/codemirror/vim.js` is not pinned: the embedded preview never asks for
it. `vendor/pdfjs/pdf.min.mjs` is pinned with the rest of pdf.js.

## What the bridge reads from the app

Besides `window.texpresso`, `mdraft-bridge.js` relies on two things the pinned
app shows but does not expose as API. A new release must be checked for both
(`scripts/latex-texpresso-limits-test.mjs` fails when either changes):

- **The status title of `#status`.** When the worker gives up (out of memory,
  after its one restart from scratch) it reads
  `Failed after <time>: The engine ran out of memory`, and the export still
  returns the pages typeset before that. The bridge reads it after each export
  and sends it as the `pdf` message's `failure`. Errors in the document read
  `… with errors: …` or `Stopped after …; waiting for an edit`; those are not
  a failure verdict.
- **The renderer's console lines.** `renderer: missing font file <name>.pfb`
  (under XeLaTeX, a virtual font) and `renderer: missing native font <name>`
  are written with `console.warn`, which the app calls by name at each use. The
  bridge wraps it and reports each font as a warning problem.

## Licence

- The TeXpresso web application, build `log-based-completion-2-ga271257` (Frédéric
  Bour), is licensed under the **GNU AGPL v3**, as its author confirmed on
  2026-11-18. The earlier `release-0-133-g454f1bc` was MIT; those terms do not
  carry over. MDraft modifies `ocaml-worker.js` and `ocaml.js`, through
  `scripts/texpresso-patch.mjs`.
- `let-def/texpresso`, the native tool, is MIT licensed.
- The engines are modified XeTeX and LuaTeX. Upstream LuaTeX and `xdvipdfmx`
  are GPL (version 2 or later) and upstream XeTeX carries an MIT-style licence;
  the GPL source offer and the component notices stay with the distribution.
- The TeX Live files of the bundle keep their own licences, as they do for the
  compatibility preview engine.

Its AGPLv3 terms require the corresponding source of the web application to
accompany a distribution of MDraft that includes it.
