//! Mathematics carried through the paste pipeline.
//!
//! Markdown, HTML, AsciiDoc and LaTeX expose TeX; Typst has its own math
//! syntax. Translators report whether the translation is covered by the proven
//! subset (`exact`) so writers can preserve the original expression when
//! equivalence cannot be guaranteed.

import type { Inline } from "./ir.ts";
import { analyzeMath } from "../math-delimiters.ts";

export interface MathTranslation {
  text: string;
  /** True when every construct in the formula belongs to the proven subset. */
  exact: boolean;
}

const GREEK: Record<string, string> = {
  alpha: "alpha",
  beta: "beta",
  gamma: "gamma",
  delta: "delta",
  epsilon: "epsilon",
  varepsilon: "epsilon.alt",
  zeta: "zeta",
  eta: "eta",
  theta: "theta",
  vartheta: "theta.alt",
  iota: "iota",
  kappa: "kappa",
  lambda: "lambda",
  mu: "mu",
  nu: "nu",
  xi: "xi",
  pi: "pi",
  rho: "rho",
  sigma: "sigma",
  tau: "tau",
  upsilon: "upsilon",
  phi: "phi",
  varphi: "phi.alt",
  chi: "chi",
  psi: "psi",
  omega: "omega",
  Gamma: "Gamma",
  Delta: "Delta",
  Theta: "Theta",
  Lambda: "Lambda",
  Xi: "Xi",
  Pi: "Pi",
  Sigma: "Sigma",
  Phi: "Phi",
  Psi: "Psi",
  Omega: "Omega",
};

const OPERATORS: Record<string, string> = {
  cdot: "dot",
  times: "times",
  div: "div",
  pm: "plus.minus",
  mp: "minus.plus",
  le: "<=",
  leq: "<=",
  ge: ">=",
  geq: ">=",
  neq: "!=",
  ne: "!=",
  approx: "approx",
  equiv: "equiv",
  sim: "tilde.op",
  simeq: "tilde.eq",
  cong: "tilde.equiv",
  propto: "prop",
  infty: "infinity",
  sum: "sum",
  prod: "product",
  int: "integral",
  to: "arrow.r",
  rightarrow: "arrow.r",
  leftarrow: "arrow.l",
  leftrightarrow: "arrow.l.r",
  Rightarrow: "arrow.r.double",
  Leftarrow: "arrow.l.double",
  Leftrightarrow: "arrow.l.r.double",
  implies: "arrow.r.double",
  iff: "arrow.l.r.double",
  in: "in",
  notin: "in.not",
  subset: "subset",
  subseteq: "subset.eq",
  supset: "supset",
  supseteq: "supset.eq",
  cup: "union",
  cap: "sect",
  emptyset: "emptyset",
  varnothing: "emptyset",
  forall: "forall",
  exists: "exists",
  partial: "diff",
  nabla: "nabla",
  ldots: "dots.h",
  cdots: "dots.c",
  dots: "dots",
  ell: "ell",
  hbar: "planck.reduce",
  sin: "sin",
  cos: "cos",
  tan: "tan",
  sec: "sec",
  csc: "csc",
  cot: "cot",
  sinh: "sinh",
  cosh: "cosh",
  tanh: "tanh",
  arcsin: "arcsin",
  arccos: "arccos",
  arctan: "arctan",
  log: "log",
  ln: "ln",
  lg: "lg",
  exp: "exp",
  lim: "lim",
  max: "max",
  min: "min",
  sup: "sup",
  inf: "inf",
  det: "det",
  dim: "dim",
  gcd: "gcd",
  ker: "ker",
  arg: "arg",
  deg: "deg",
  hom: "hom",
  Pr: 'op("Pr")',
  quad: "quad",
  qquad: "wide",
};

const UNARY_ACCENTS: Record<string, string> = {
  hat: "hat",
  bar: "macron",
  vec: "arrow",
  tilde: "tilde",
  dot: "dot",
  ddot: "dot.double",
  overline: "overline",
  underline: "underline",
};

const TYPST_TO_TEX_SYMBOLS: Record<string, string> = {
  "plus.minus": "\\pm",
  "minus.plus": "\\mp",
  "arrow.r.double": "\\Rightarrow",
  "arrow.l.double": "\\Leftarrow",
  "arrow.l.r.double": "\\Leftrightarrow",
  "arrow.l.r": "\\leftrightarrow",
  "arrow.r": "\\rightarrow",
  "arrow.l": "\\leftarrow",
  "in.not": "\\notin",
  "subset.eq": "\\subseteq",
  "supset.eq": "\\supseteq",
  "epsilon.alt": "\\varepsilon",
  "theta.alt": "\\vartheta",
  "phi.alt": "\\varphi",
  "tilde.op": "\\sim",
  "tilde.eq": "\\simeq",
  "tilde.equiv": "\\cong",
  "dots.h": "\\ldots",
  "dots.c": "\\cdots",
  "planck.reduce": "\\hbar",
  infinity: "\\infty",
  product: "\\prod",
  integral: "\\int",
  diff: "\\partial",
  dot: "\\cdot",
  union: "\\cup",
  sect: "\\cap",
};

/** Read a balanced `{...}` group starting at `open`, or null. */
function group(tex: string, open: number): { body: string; end: number } | null {
  if (tex[open] !== "{") return null;
  let depth = 0;
  for (let i = open; i < tex.length; i += 1) {
    if (tex[i] === "\\") {
      i += 1;
      continue;
    }
    if (tex[i] === "{") depth += 1;
    else if (tex[i] === "}") {
      depth -= 1;
      if (depth === 0) return { body: tex.slice(open + 1, i), end: i + 1 };
    }
  }
  return null;
}

/** Read a balanced `[...]` group starting at `open`, or null. */
function bracketGroup(tex: string, open: number): { body: string; end: number } | null {
  if (tex[open] !== "[") return null;
  let depth = 0;
  for (let i = open; i < tex.length; i += 1) {
    if (tex[i] === "\\") {
      i += 1;
      continue;
    }
    if (tex[i] === "[") depth += 1;
    else if (tex[i] === "]") {
      depth -= 1;
      if (depth === 0) return { body: tex.slice(open + 1, i), end: i + 1 };
    }
  }
  return null;
}

/** Read balanced `(...)` arguments starting at `open`, split on top-level commas. */
function parenArgs(source: string, open: number): { args: string[]; end: number } | null {
  if (source[open] !== "(") return null;
  let depth = 0;
  let inString = false;
  const args: string[] = [];
  let start = open + 1;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        args.push(source.slice(start, i).trim());
        return { args, end: i + 1 };
      }
    } else if (ch === "," && depth === 1) {
      args.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  return null;
}

function escapeTypstMathString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Translate a TeX expression into Typst math, reporting whether every construct
 * belonged to the proven subset (`exact`).
 */
export function translateTexToTypst(tex: string): MathTranslation {
  let out = tex.trim();
  let exact = true;

  // Environments such as matrices or aligned blocks cannot be proven equivalent
  // by this bounded string translator.
  if (/\\(?:begin|end)\s*\{/.test(out)) {
    return { text: out, exact: false };
  }

  // Protect quoted text replacements so later regexes do not alter string contents.
  const strings: string[] = [];
  const stashString = (literal: string): string => {
    const index = strings.length;
    strings.push(literal);
    return `\uE002STR${index}\uE003`;
  };

  // `\text{...}` (with balanced braces and escaped quotes)
  let guard = 0;
  while (guard < 50) {
    const match = /\\(?:text|textrm|textnormal)\s*\{/.exec(out);
    if (!match) break;
    const braceAt = match.index + match[0].length - 1;
    const body = group(out, braceAt);
    if (!body) {
      exact = false;
      break;
    }
    out =
      out.slice(0, match.index) +
      stashString(`"${escapeTypstMathString(body.body)}"`) +
      out.slice(body.end);
    guard += 1;
  }

  // `\frac{a}{b}`
  out = out.replace(/\\(?:d|t)?frac\s*/g, "\\frac");
  guard = 0;
  while (guard < 50) {
    const at = out.indexOf("\\frac");
    if (at < 0) break;
    let i = at + 5;
    while (/\s/.test(out[i] ?? "")) i += 1;
    const a = group(out, i);
    if (!a) {
      exact = false;
      break;
    }
    let j = a.end;
    while (/\s/.test(out[j] ?? "")) j += 1;
    const b = group(out, j);
    if (!b) {
      exact = false;
      break;
    }
    const left = translateTexToTypst(a.body);
    const right = translateTexToTypst(b.body);
    exact &&= left.exact && right.exact;
    out = `${out.slice(0, at)}frac(${left.text}, ${right.text})${out.slice(b.end)}`;
    guard += 1;
  }

  // `\sqrt[n]{x}` and `\sqrt{x}`
  guard = 0;
  while (guard < 50) {
    const at = out.indexOf("\\sqrt");
    if (at < 0) break;
    let i = at + 5;
    while (/\s/.test(out[i] ?? "")) i += 1;
    let degree: MathTranslation | null = null;
    if (out[i] === "[") {
      const opt = bracketGroup(out, i);
      if (!opt) {
        exact = false;
        break;
      }
      degree = translateTexToTypst(opt.body);
      exact &&= degree.exact;
      i = opt.end;
      while (/\s/.test(out[i] ?? "")) i += 1;
    }
    const a = group(out, i);
    if (!a) {
      exact = false;
      break;
    }
    const body = translateTexToTypst(a.body);
    exact &&= body.exact;
    const replacement = degree ? `root(${degree.text}, ${body.text})` : `sqrt(${body.text})`;
    out = `${out.slice(0, at)}${replacement}${out.slice(a.end)}`;
    guard += 1;
  }

  // Unary accents and font wrappers with balanced `{...}` arguments.
  const styleWrappers: Record<string, string> = {
    mathrm: "upright",
    mathbf: "bold",
    mathit: "italic",
    mathbb: "bb",
    mathcal: "cal",
  };
  guard = 0;
  while (guard < 50) {
    const match =
      /\\(mathrm|mathbf|mathit|mathbb|mathcal|hat|bar|vec|tilde|dot|ddot|overline|underline)\s*\{/.exec(
        out,
      );
    if (!match) break;
    const braceAt = match.index + match[0].length - 1;
    const body = group(out, braceAt);
    if (!body) {
      exact = false;
      break;
    }
    const inner = translateTexToTypst(body.body);
    exact &&= inner.exact;
    const fn = styleWrappers[match[1]] ?? UNARY_ACCENTS[match[1]];
    out = `${out.slice(0, match.index)}${fn}(${inner.text})${out.slice(body.end)}`;
    guard += 1;
  }

  out = out.replace(/\\left|\\right/g, "");
  out = out.replace(/\\[,;:! ]/g, " ");
  out = out.replace(/\\%/g, "%");
  out = out.replace(/\\\|/g, "||");
  out = out.replace(/\\\{/g, "\\{").replace(/\\\}/g, "\\}");
  out = out.replace(/\\[A-Za-z]+/g, (command) => {
    const name = command.slice(1);
    const mapped = GREEK[name] ?? OPERATORS[name];
    if (mapped) {
      return mapped.includes('"') ? stashString(mapped) : mapped;
    }
    exact = false;
    return name;
  });

  // Unbalanced quotes outside stashed strings indicate invalid Typst math.
  if (out.includes('"')) exact = false;

  // Typst groups with parentheses, not braces.
  out = out.replace(/\{([^{}]*)\}/g, (_whole, body: string) => `(${body})`);
  out = out.replace(/\^\s*\(([^()]*)\)/g, "^($1)");
  out = out.replace(/_\s*\(([^()]*)\)/g, "_($1)");
  // TeX `\\` is a line break; Typst uses a backslash at the end of a line.
  out = out.replace(/\\\\/g, " \\ ");
  out = out.replace(/\s+/g, " ").trim();
  out = out.replace(
    /\uE002STR(\d+)\uE003/g,
    (_whole, index: string) => strings[Number(index)] ?? "",
  );
  return { text: out, exact };
}

/** Translate a TeX expression into Typst math, best-effort and bounded. */
export function texToTypstMath(tex: string): string {
  return translateTexToTypst(tex).text;
}

/**
 * Translate Typst math into TeX, reporting whether every construct belonged to
 * the proven subset (`exact`).
 */
export function translateTypstToTex(source: string): MathTranslation {
  let out = source.trim();
  let exact = true;

  // Stash quoted text literals as `\text{...}`.
  const strings: string[] = [];
  out = out.replace(/"((?:\\.|[^"\\])*)"/g, (_whole, raw: string) => {
    const unescaped = raw.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    const index = strings.length;
    strings.push(`\\text{${unescaped}}`);
    return `\uE004STR${index}\uE005`;
  });

  // `frac(a, b)`, `root(n, x)`, `sqrt(x)`, `op("...")`, and common wrappers.
  let guard = 0;
  while (guard < 50) {
    const match = /\b(frac|root|sqrt|upright|bold|italic|bb|cal|overline|underline)\s*\(/.exec(out);
    if (!match) break;
    const openAt = match.index + match[0].length - 1;
    const parsed = parenArgs(out, openAt);
    if (!parsed) {
      exact = false;
      break;
    }
    const name = match[1];
    let replacement: string;
    if (name === "frac" && parsed.args.length === 2) {
      const a = translateTypstToTex(parsed.args[0]);
      const b = translateTypstToTex(parsed.args[1]);
      exact &&= a.exact && b.exact;
      replacement = `\\frac{${a.text}}{${b.text}}`;
    } else if (name === "root" && parsed.args.length === 2) {
      const n = translateTypstToTex(parsed.args[0]);
      const x = translateTypstToTex(parsed.args[1]);
      exact &&= n.exact && x.exact;
      replacement = `\\sqrt[${n.text}]{${x.text}}`;
    } else if (name === "sqrt" && parsed.args.length === 1) {
      const x = translateTypstToTex(parsed.args[0]);
      exact &&= x.exact;
      replacement = `\\sqrt{${x.text}}`;
    } else if (parsed.args.length === 1) {
      const inner = translateTypstToTex(parsed.args[0]);
      exact &&= inner.exact;
      const map: Record<string, string> = {
        upright: "mathrm",
        bold: "mathbf",
        italic: "mathit",
        bb: "mathbb",
        cal: "mathcal",
        overline: "overline",
        underline: "underline",
      };
      replacement = `\\${map[name]}{${inner.text}}`;
    } else {
      exact = false;
      break;
    }
    out = `${out.slice(0, match.index)}${replacement}${out.slice(parsed.end)}`;
    guard += 1;
  }

  // Flag unknown Typst function calls such as `mat(...)` or `cases(...)`.
  if (/\b[A-Za-z][A-Za-z0-9.]*\s*\(/.test(out.replace(/\\[A-Za-z]+/g, ""))) {
    // Allow ordinary function application like `f(x)` or `sin(x)` with 1-letter
    // names or known math operators; flag multi-letter unknown calls with commas/semicolons.
    const calls = out.matchAll(/(?<!\\)\b([A-Za-z][A-Za-z0-9.]*)\s*\(([^()]*)\)/g);
    for (const match of calls) {
      const fn = match[1];
      const args = match[2];
      if (fn.length > 1 && !(fn in OPERATORS) && !(fn in GREEK) && /[;,]/.test(args)) {
        exact = false;
      }
    }
  }

  // Dotted and named Typst symbols -> TeX commands.
  out = out.replace(/(?<!\\)\b([A-Za-z]+(?:\.[A-Za-z]+)+)\b/g, (whole) => {
    const mapped = TYPST_TO_TEX_SYMBOLS[whole];
    if (mapped) return mapped;
    exact = false;
    return whole;
  });

  out = out.replace(/(?<!\\)\b([A-Za-z]{2,})\b/g, (whole) => {
    if (whole in TYPST_TO_TEX_SYMBOLS) return TYPST_TO_TEX_SYMBOLS[whole];
    if (whole in GREEK) return `\\${whole}`;
    if (whole in OPERATORS && !OPERATORS[whole].includes('"')) return `\\${whole}`;
    return whole;
  });

  out = out.replace(/<=/g, "\\le ").replace(/>=/g, "\\ge ").replace(/!=/g, "\\neq ");
  out = out.replace(
    /\uE004STR(\d+)\uE005/g,
    (_whole, index: string) => strings[Number(index)] ?? "",
  );
  return { text: out.replace(/\s+/g, " ").trim(), exact };
}

/** Split decoded HTML text; backslashes are visible characters, not Markdown escapes. */
export function splitMath(value: string): Inline[] {
  const out: Inline[] = [];
  let from = 0;
  for (const range of analyzeMath(value, false).math) {
    if (range.from > from) out.push({ kind: "text", value: value.slice(from, range.from) });
    out.push({ kind: "math", tex: range.body, display: range.display });
    from = range.to;
  }
  if (from < value.length) out.push({ kind: "text", value: value.slice(from) });
  return out;
}
