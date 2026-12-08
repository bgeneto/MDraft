//! YAML and JSON parse problems as editor diagnostics.
//!
//! Loaded with the grammar, never by the entry chunk. The diagnostics come from
//! the same parse the preview tree uses (`yaml-view.ts`, `json-view.ts`), so the
//! gutter and the preview never disagree about what is wrong.

import { linter, lintGutter, type Diagnostic } from "@codemirror/lint";
import type { Extension } from "@codemirror/state";
import type { DataProblem } from "./data-tree.ts";

/** Parse after typing pauses, like the preview's debounce. */
const LINT_DELAY_MS = 400;

export function dataLint(problems: (source: string) => DataProblem[], label: string): Extension {
  return [
    linter(
      (view): Diagnostic[] => {
        const length = view.state.doc.length;
        return problems(view.state.doc.toString()).map((problem) => {
          const from = Math.min(problem.from, length);
          // A zero-width error (an unexpected end of file) still needs a mark.
          const to = Math.min(Math.max(problem.to, from + 1), length);
          return {
            from: to > from ? from : Math.max(0, from - 1),
            to: to > from ? to : from,
            severity: problem.severity,
            message: problem.message,
            source: label,
          };
        });
      },
      { delay: LINT_DELAY_MS },
    ),
    lintGutter(),
  ];
}
