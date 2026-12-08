//! YAML parse errors and warnings as editor diagnostics.
//!
//! Loaded with the YAML grammar, never by the entry chunk. The diagnostics come
//! from the same parse the preview tree uses (`yaml-view.ts`), so the gutter and
//! the preview never disagree about what is wrong.

import { linter, lintGutter, type Diagnostic } from "@codemirror/lint";
import type { Extension } from "@codemirror/state";
import { yamlProblems } from "./yaml-view.ts";

/** Parse after typing pauses, like the preview's debounce. */
const LINT_DELAY_MS = 400;

export function yamlLint(): Extension {
  return [
    linter(
      (view): Diagnostic[] => {
        const length = view.state.doc.length;
        return yamlProblems(view.state.doc.toString()).map((problem) => {
          const from = Math.min(problem.from, length);
          // A zero-width error (an unexpected end of file) still needs a mark.
          const to = Math.min(Math.max(problem.to, from + 1), length);
          return {
            from: to > from ? from : Math.max(0, from - 1),
            to: to > from ? to : from,
            severity: problem.severity,
            message: problem.message,
            source: "YAML",
          };
        });
      },
      { delay: LINT_DELAY_MS },
    ),
    lintGutter(),
  ];
}
