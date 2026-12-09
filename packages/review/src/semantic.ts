// Structural / symbol-aware diff analysis shared by TUI and Web UI.
// Inspired by plannotator's semDiffChanges & sem-jiff's block classification
// (MIT / Apache-2.0), implemented cleanly with
// zero external dependencies and strict size/time bounds for instant fallback.
import { parsePatch, type DiffLine, type ParsedDiff } from "./diff-model.ts";

export type SemanticLanguage =
  | "typescript"
  | "javascript"
  | "cpp"
  | "python"
  | "rust"
  | "go"
  | "java"
  | "csharp";

export type SemanticChangeKind =
  | "logic-edit"
  | "added"
  | "deleted"
  | "moved"
  | "moved-edited"
  | "renamed"
  | "reformatted";

export type SemanticFallbackReason = "unsupported-language" | "oversized-file" | "empty-diff";

export interface SemanticLineAnnotation {
  readonly kind: SemanticChangeKind;
  readonly label: string;
  readonly relatedLine?: number;
  readonly oldName?: string;
  readonly newName?: string;
}

export interface SemanticSymbolGroup {
  readonly symbolName: string;
  readonly changeKind: SemanticChangeKind;
  readonly badge: string;
  readonly structuralOnly: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly hunkIndices: readonly number[];
  readonly relatedLine?: number;
  readonly oldName?: string;
  readonly newName?: string;
}

export interface SemanticDiffSummary {
  readonly logicEdits: number;
  readonly added: number;
  readonly deleted: number;
  readonly moved: number;
  readonly movedEdited: number;
  readonly renamed: number;
  readonly reformatted: number;
}

export interface SemanticDiffResult {
  readonly supported: boolean;
  readonly fallbackReason?: SemanticFallbackReason;
  readonly language?: SemanticLanguage;
  readonly parsed: ParsedDiff;
  readonly summary: SemanticDiffSummary;
  readonly groups: readonly SemanticSymbolGroup[];
  /** Per-line annotation keyed by index in `parsed.lines`. */
  readonly lineAnnotations: ReadonlyMap<number, SemanticLineAnnotation>;
}

export interface SemanticDiffOptions {
  /** Max patch byte length before falling back to plain diff. Default: 512 KiB. */
  readonly maxBytes?: number;
  /** Max parsed diff lines before falling back to plain diff. Default: 8,000. */
  readonly maxLines?: number;
}

export const DEFAULT_MAX_SEMANTIC_BYTES = 512 * 1024;
export const DEFAULT_MAX_SEMANTIC_LINES = 8_000;

const EXT_TO_LANG: Readonly<Record<string, SemanticLanguage>> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  c: "cpp",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  inl: "cpp",
  hlsl: "cpp",
  hlsli: "cpp",
  glsl: "cpp",
  py: "python",
  pyi: "python",
  rs: "rust",
  go: "go",
  java: "java",
  cs: "csharp",
};

export function detectSemanticLanguage(filePath: string | undefined): SemanticLanguage | undefined {
  if (!filePath) return undefined;
  const base = filePath.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_TO_LANG[ext];
}

const EMPTY_SUMMARY: SemanticDiffSummary = Object.freeze({
  logicEdits: 0,
  added: 0,
  deleted: 0,
  moved: 0,
  movedEdited: 0,
  renamed: 0,
  reformatted: 0,
});

const NOT_A_SYMBOL = new Set([
  "if",
  "else",
  "elif",
  "for",
  "while",
  "switch",
  "case",
  "catch",
  "except",
  "finally",
  "try",
  "return",
  "throw",
  "raise",
  "new",
  "delete",
  "typeof",
  "sizeof",
  "instanceof",
  "await",
  "yield",
  "match",
  "loop",
  "do",
  "with",
  "default",
  "break",
  "continue",
  "goto",
  "fallthrough",
  "defer",
  "go",
  "import",
  "from",
  "export",
  "assert",
  "pass",
]);

/**
 * Words that begin or introduce executable statements/expressions rather than
 * return types in C++/Java/C# declarations.
 */
const STATEMENT_PREFIX_WORDS = new Set([
  ...NOT_A_SYMBOL,
  "in",
  "is",
  "not",
  "and",
  "or",
  "as",
  "of",
  "using",
  "use",
  "package",
  "lambda",
  "print",
  "co_return",
  "co_await",
  "co_yield",
]);

/**
 * Language keywords and built-in literal constants that must never be treated
 * as renameable user identifiers.
 */
const KEYWORDS_AND_LITERALS = new Set([
  ...STATEMENT_PREFIX_WORDS,
  "true",
  "false",
  "True",
  "False",
  "null",
  "NULL",
  "nullptr",
  "nil",
  "None",
  "undefined",
  "NaN",
  "Infinity",
  "void",
  "this",
  "self",
  "super",
  "base",
  "const",
  "let",
  "var",
  "val",
  "mut",
  "ref",
  "out",
  "pub",
  "public",
  "private",
  "protected",
  "internal",
  "static",
  "final",
  "abstract",
  "virtual",
  "override",
  "sealed",
  "async",
  "sync",
  "fn",
  "func",
  "function",
  "def",
  "class",
  "struct",
  "enum",
  "interface",
  "type",
  "trait",
  "impl",
  "namespace",
  "module",
  "mod",
  "crate",
  "dyn",
  "extends",
  "implements",
  "where",
  "readonly",
  "extern",
  "inline",
  "constexpr",
  "consteval",
  "volatile",
  "mutable",
  "noexcept",
  "synchronized",
  "unsafe",
  "move",
  "chan",
  "select",
  "range",
  "map",
  "keyof",
  "infer",
  "declare",
  "auto",
  "unsigned",
  "signed",
  "int",
  "long",
  "short",
  "char",
  "bool",
  "boolean",
  "byte",
  "float",
  "double",
  "string",
  "number",
  "bigint",
  "symbol",
  "any",
  "unknown",
  "never",
  "object",
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "usize",
  "i8",
  "i16",
  "i32",
  "i64",
  "i128",
  "isize",
  "f32",
  "f64",
  "str",
  "Some",
  "Ok",
  "Err",
]);

/**
 * Keywords whose trailing newline is syntactically significant (JS/TS
 * restricted productions, Go semicolon insertion, Python statements).
 */
const LINE_SENSITIVE_KEYWORDS = new Set([
  "return",
  "throw",
  "break",
  "continue",
  "yield",
  "fallthrough",
  "raise",
]);

const DECL_PATTERNS: readonly RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|mod)\s+([A-Za-z_]\w*)/,
  /^\s*impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_]\w*)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /^\s*(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^=;{}]+)?\{\s*$/,
];

const TYPED_METHOD_DECL_RE =
  /^\s*((?:(?:public|private|protected|internal|static|virtual|override|readonly|final|inline|constexpr|extern|async|synchronized)\s+)*)((?:[\w:<>,[\]*&?]+\s+)+)([A-Za-z_~][\w:~]*)\s*\(/;

const CONTAINER_DECL_PATTERNS: readonly RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|namespace|module)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|trait|mod)\s+([A-Za-z_]\w*)/,
  /^\s*impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_]\w*)/,
  /^\s*(?:(?:public|private|protected|internal|static|abstract|sealed|final|partial)\s+)*(?:class|struct|interface|record|namespace)\s+([A-Za-z_]\w*)/,
];

const GO_METHOD_RE = /^\s*func\s+\(\s*[A-Za-z_]\w*\s+\*?([A-Za-z_]\w*)\s*\)\s*([A-Za-z_]\w*)/;

function extractContainerName(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) {
    return undefined;
  }
  for (const re of CONTAINER_DECL_PATTERNS) {
    const m = re.exec(trimmed);
    const name = m?.[1];
    if (name && !NOT_A_SYMBOL.has(name)) return name;
  }
  return undefined;
}

export function extractSymbolName(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) {
    return undefined;
  }
  const goMethod = GO_METHOD_RE.exec(trimmed);
  if (goMethod?.[1] && goMethod?.[2]) {
    return `${goMethod[1]}.${goMethod[2]}`;
  }
  for (const re of DECL_PATTERNS) {
    const m = re.exec(trimmed);
    const name = m?.[1];
    if (name && !NOT_A_SYMBOL.has(name)) return name;
  }
  const typed = TYPED_METHOD_DECL_RE.exec(trimmed);
  if (typed?.[2] && typed?.[3]) {
    const name = typed[3];
    if (NOT_A_SYMBOL.has(name)) return undefined;
    // Reject executable statements like `return foo(x);` or `throw new Error(msg);`
    const prefixWords = typed[2].trim().split(/\s+/);
    for (const rawWord of prefixWords) {
      const bare = rawWord.replace(/[<>*&?[\],:]+/g, "");
      if (STATEMENT_PREFIX_WORDS.has(bare)) return undefined;
    }
    return name;
  }
  return undefined;
}

const HUNK_CONTEXT_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@\s*(.+)$/;

function hunkHeaderText(header: string): string | undefined {
  const m = HUNK_CONTEXT_RE.exec(header);
  return m?.[1];
}

function hunkHeaderSymbol(header: string): string | undefined {
  const ctx = hunkHeaderText(header);
  if (!ctx) return undefined;
  return extractSymbolName(ctx) ?? undefined;
}

function leadingIndent(line: string): string {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  return line.slice(0, i);
}

type LexTokenKind = "ident" | "keyword" | "number" | "string" | "comment" | "punct";

interface LexToken {
  readonly kind: LexTokenKind;
  readonly text: string;
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

const STRUCTURAL_PUNCT = new Set(["{", "}", "(", ")", "[", "]", ";", ",", ":"]);

function lexLine(line: string, language: SemanticLanguage): LexToken[] {
  const tokens: LexToken[] = [];
  const len = line.length;
  let i = 0;

  while (i < len) {
    const code = line.charCodeAt(i);
    // Whitespace
    if (code === 32 || code === 9 || code === 13 || code === 10) {
      i++;
      continue;
    }

    // Comments
    if (language === "python" && code === 35 /* # */) {
      tokens.push({ kind: "comment", text: line.slice(i).trimEnd() });
      break;
    }
    if (language !== "python" && code === 47 /* / */ && i + 1 < len) {
      const next = line.charCodeAt(i + 1);
      if (next === 47 /* // */) {
        tokens.push({ kind: "comment", text: line.slice(i).trimEnd() });
        break;
      }
      if (next === 42 /* /* */) {
        const end = line.indexOf("*/", i + 2);
        const stop = end >= 0 ? end + 2 : len;
        tokens.push({ kind: "comment", text: line.slice(i, stop) });
        i = stop;
        continue;
      }
    }

    // Python prefixed string literals: r"...", f'...', rb"""..."""
    if (
      language === "python" &&
      (code === 114 ||
        code === 82 ||
        code === 102 ||
        code === 70 ||
        code === 98 ||
        code === 66 ||
        code === 117 ||
        code === 85)
    ) {
      let q = i + 1;
      if (
        q < len &&
        (line[q] === "r" ||
          line[q] === "R" ||
          line[q] === "b" ||
          line[q] === "B" ||
          line[q] === "f" ||
          line[q] === "F")
      ) {
        q++;
      }
      if (q < len && (line[q] === '"' || line[q] === "'")) {
        const quote = line[q]!;
        const triple = line[q + 1] === quote && line[q + 2] === quote;
        let j = q + (triple ? 3 : 1);
        while (j < len) {
          if (line[j] === "\\") {
            j += 2;
            continue;
          }
          if (triple) {
            if (line[j] === quote && line[j + 1] === quote && line[j + 2] === quote) {
              j += 3;
              break;
            }
          } else if (line[j] === quote) {
            j++;
            break;
          }
          j++;
        }
        tokens.push({ kind: "string", text: line.slice(i, j) });
        i = j;
        continue;
      }
    }

    // String / char / template literals
    if (
      code === 34 /* " */ ||
      code === 39 /* ' */ ||
      (code === 96 /* ` */ &&
        (language === "typescript" || language === "javascript" || language === "go"))
    ) {
      // In Rust, `'a` is a lifetime unless it is a char literal `'x'` or `'\n'`.
      if (language === "rust" && code === 39) {
        const isChar =
          (i + 2 < len && line[i + 1] !== "\\" && line[i + 2] === "'") ||
          (i + 3 < len && line[i + 1] === "\\");
        if (!isChar) {
          tokens.push({ kind: "punct", text: "'" });
          i++;
          continue;
        }
      }
      const quote = line[i]!;
      const triple =
        language === "python" &&
        (quote === '"' || quote === "'") &&
        line[i + 1] === quote &&
        line[i + 2] === quote;
      const rawNoEscape = language === "go" && quote === "`";
      let j = i + (triple ? 3 : 1);
      while (j < len) {
        if (!rawNoEscape && line[j] === "\\") {
          j += 2;
          continue;
        }
        if (triple) {
          if (line[j] === quote && line[j + 1] === quote && line[j + 2] === quote) {
            j += 3;
            break;
          }
        } else if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ kind: "string", text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Numeric literals (decimal, hex 0x..., binary 0b..., octal 0o..., scientific, suffixes)
    if (isDigit(code) || (code === 46 /* . */ && i + 1 < len && isDigit(line.charCodeAt(i + 1)))) {
      let j = i;
      if (
        code === 48 /* 0 */ &&
        i + 1 < len &&
        (line[i + 1] === "x" ||
          line[i + 1] === "X" ||
          line[i + 1] === "b" ||
          line[i + 1] === "B" ||
          line[i + 1] === "o" ||
          line[i + 1] === "O")
      ) {
        j += 2;
        while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      } else {
        while (j < len && (isDigit(line.charCodeAt(j)) || line[j] === "_")) j++;
        if (j < len && line[j] === "." && j + 1 < len && isDigit(line.charCodeAt(j + 1))) {
          j++;
          while (j < len && (isDigit(line.charCodeAt(j)) || line[j] === "_")) j++;
        }
        if (j < len && (line[j] === "e" || line[j] === "E")) {
          j++;
          if (j < len && (line[j] === "+" || line[j] === "-")) j++;
          while (j < len && (isDigit(line.charCodeAt(j)) || line[j] === "_")) j++;
        }
        while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      }
      tokens.push({ kind: "number", text: line.slice(i, j) });
      i = j;
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < len && isIdentPart(line.charCodeAt(j))) j++;
      const text = line.slice(i, j);
      tokens.push({ kind: KEYWORDS_AND_LITERALS.has(text) ? "keyword" : "ident", text });
      i = j;
      continue;
    }

    // Structural single-char punctuation
    const ch = line[i]!;
    if (STRUCTURAL_PUNCT.has(ch) || ch === ".") {
      tokens.push({ kind: "punct", text: ch });
      i++;
      continue;
    }

    // Operators (group adjacent operator chars so `++`, `===`, `=>`, `::`, `:=` stay distinct)
    let j = i + 1;
    while (j < len) {
      const c = line.charCodeAt(j);
      if (
        c <= 32 ||
        isIdentStart(c) ||
        isDigit(c) ||
        c === 34 ||
        c === 39 ||
        c === 96 ||
        STRUCTURAL_PUNCT.has(line[j]!) ||
        line[j] === "." ||
        (language === "python" && c === 35) ||
        (language !== "python" &&
          c === 47 &&
          j + 1 < len &&
          (line[j + 1] === "/" || line[j + 1] === "*"))
      ) {
        break;
      }
      j++;
    }
    tokens.push({ kind: "punct", text: line.slice(i, j) });
    i = j;
  }

  return tokens;
}

function formatLineTokens(tokens: readonly LexToken[]): string {
  let out = "";
  let prevTight = true;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const tight = tok.kind === "punct" && STRUCTURAL_PUNCT.has(tok.text);
    if (out.length > 0 && !prevTight && !tight) {
      out += " ";
    }
    out += tok.text;
    prevTight = tight;
  }
  return out;
}

/**
 * Normalize insignificant formatting while preserving:
 * - String literal contents verbatim
 * - Leading indentation and line breaks in indentation-sensitive languages (Python)
 * - Statement-breaking newlines (e.g. `return\nx` vs `return x`, line comments, preprocessor lines)
 */
function normalizeFormatting(lines: readonly string[], language: SemanticLanguage): string {
  const parts: string[] = [];
  const preserveIndent = language === "python";

  for (let li = 0; li < lines.length; li++) {
    const raw = lines[li]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (language === "cpp" && trimmed.startsWith("#")) {
      const toks = lexLine(trimmed, language);
      parts.push(formatLineTokens(toks) + "\n");
      continue;
    }

    const toks = lexLine(raw, language);
    if (toks.length === 0) continue;

    const formatted = formatLineTokens(toks);
    if (preserveIndent) {
      parts.push(leadingIndent(raw) + formatted + "\n");
      continue;
    }

    // Preserve newline after line comments and restricted-production keywords
    // (e.g. `return\nx` vs `return x`, `// comment\nfoo()` vs `// comment foo()`).
    const last = toks[toks.length - 1]!;
    let lastCode: LexToken | undefined;
    for (let k = toks.length - 1; k >= 0; k--) {
      if (toks[k]!.kind !== "comment") {
        lastCode = toks[k];
        break;
      }
    }
    const needsNewline =
      (last.kind === "comment" && (last.text.startsWith("//") || last.text.startsWith("#"))) ||
      (lastCode !== undefined &&
        ((lastCode.kind === "keyword" && LINE_SENSITIVE_KEYWORDS.has(lastCode.text)) ||
          (lastCode.kind === "punct" && (lastCode.text === "++" || lastCode.text === "--"))));

    parts.push(needsNewline ? formatted + "\n" : formatted);
  }

  let joined = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (joined.length === 0) {
      joined = part;
    } else if (joined.endsWith("\n")) {
      joined += part;
    } else {
      const prevChar = joined[joined.length - 1]!;
      const nextChar = part[0]!;
      if (STRUCTURAL_PUNCT.has(prevChar) || STRUCTURAL_PUNCT.has(nextChar)) {
        joined += part;
      } else {
        joined += " " + part;
      }
    }
  }

  // Strip optional trailing semicolons at the end of a non-Python block.
  if (!preserveIndent) {
    joined = joined.replace(/;+$/g, "");
  }
  return joined.trimEnd();
}

function extractTokens(lines: readonly string[], language: SemanticLanguage): string[] {
  const tokens: string[] = [];
  for (const line of lines) {
    for (const tok of lexLine(line, language)) {
      if (tok.kind === "comment") continue;
      tokens.push(tok.text);
    }
  }
  return tokens;
}

function buildTokenCounts(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const tok of tokens) {
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
  }
  return counts;
}

function tokenDiceSimilarityCounts(
  aCounts: ReadonlyMap<string, number>,
  aLen: number,
  bCounts: ReadonlyMap<string, number>,
  bLen: number,
): number {
  if (aLen === 0 || bLen === 0) return 0;
  const [small, large] = aCounts.size <= bCounts.size ? [aCounts, bCounts] : [bCounts, aCounts];
  let overlap = 0;
  for (const [tok, countA] of small) {
    const countB = large.get(tok);
    if (countB !== undefined) {
      overlap += countA < countB ? countA : countB;
    }
  }
  return (2 * overlap) / (aLen + bLen);
}

const VAR_DECL_PATTERNS: readonly RegExp[] = [
  /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:let\s+(?:mut\s+)?|const\s+|static\s+(?:mut\s+)?)([A-Za-z_]\w*)\b/,
  /^\s*(?:var|const)\s+([A-Za-z_]\w*)\b/,
  /^\s*([A-Za-z_]\w*)\s*:=/,
  /^\s*(?:(?:public|private|protected|internal|static|readonly|final|const|constexpr|volatile|mutable|extern|override)\s+)+([A-Za-z_$][\w$]*)\s*[?!]?\s*(?::|=|;)/,
];

const TYPED_VAR_DECL_RE =
  /^\s*(?:(?:public|private|protected|internal|static|readonly|final|const|constexpr|volatile|mutable|extern|auto)\s+)*((?:[\w:<>,[\]*&?]+\s+)+)([A-Za-z_]\w*)\s*(?:=|;)/;

const PY_ANNOTATED_VAR_RE = /^\s*([A-Za-z_]\w*)\s*:\s*[^=]+=/;
const PY_ASSIGN_VAR_RE = /^\s*([A-Za-z_]\w*)\s*=(?!=)/;

function extractDeclaredVarName(
  line: string,
  language: SemanticLanguage,
  changedCount: number,
): string | undefined {
  const trimmed = line.trim();
  for (const re of VAR_DECL_PATTERNS) {
    const m = re.exec(trimmed);
    if (m?.[1] && !KEYWORDS_AND_LITERALS.has(m[1])) return m[1];
  }
  if (language === "python") {
    const ann = PY_ANNOTATED_VAR_RE.exec(trimmed);
    if (ann?.[1] && !KEYWORDS_AND_LITERALS.has(ann[1])) return ann[1];
    if (changedCount >= 2) {
      const assign = PY_ASSIGN_VAR_RE.exec(trimmed);
      if (assign?.[1] && !KEYWORDS_AND_LITERALS.has(assign[1])) return assign[1];
    }
    return undefined;
  }
  if (language === "cpp" || language === "java" || language === "csharp") {
    const typed = TYPED_VAR_DECL_RE.exec(trimmed);
    if (typed?.[1] && typed?.[2] && !KEYWORDS_AND_LITERALS.has(typed[2])) {
      const prefixWords = typed[1].trim().split(/\s+/);
      for (const rawWord of prefixWords) {
        const bare = rawWord.replace(/[<>*&?[\],:]+/g, "");
        if (STATEMENT_PREFIX_WORDS.has(bare)) return undefined;
      }
      return typed[2];
    }
  }
  return undefined;
}

function isParamRenameOnLine(
  delLine: string,
  addLine: string,
  oldName: string,
  newName: string,
): boolean {
  const isSignature =
    extractSymbolName(delLine) !== undefined || (delLine.includes("=>") && addLine.includes("=>"));
  if (!isSignature) return false;
  const openDel = delLine.indexOf("(");
  const closeDel = delLine.indexOf(")", openDel + 1);
  if (openDel < 0 || closeDel < 0) return false;
  const paramsDel = delLine.slice(openDel + 1, closeDel);
  const openAdd = addLine.indexOf("(");
  const closeAdd = addLine.indexOf(")", openAdd + 1);
  if (openAdd < 0 || closeAdd < 0) return false;
  const paramsAdd = addLine.slice(openAdd + 1, closeAdd);
  // Check that oldName/newName appear as parameter names (not types after `:`)
  const paramNames = (params: string): string[] =>
    params
      .split(",")
      .map((seg) => {
        const beforeDefault = seg.split("=")[0] ?? "";
        const beforeType = beforeDefault.split(":")[0] ?? "";
        const words = beforeType.match(/[A-Za-z_$][\w$]*/g);
        return words ? words[words.length - 1]! : "";
      })
      .filter(Boolean);
  const delParams = paramNames(paramsDel);
  const addParams = paramNames(paramsAdd);
  if (delParams.length !== addParams.length) return false;
  for (let i = 0; i < delParams.length; i++) {
    if (delParams[i] === oldName && addParams[i] === newName) return true;
  }
  return false;
}

function matchesDeclaredSymbolRename(
  delSym: string | undefined,
  addSym: string | undefined,
  oldName: string,
  newName: string,
): boolean {
  if (!delSym || !addSym) return false;
  if (delSym === oldName && addSym === newName) return true;
  // Qualified C++ `Class::method` or Go `Recv.Method`
  const sep = delSym.includes("::") ? "::" : delSym.includes(".") ? "." : undefined;
  if (!sep) return false;
  const delParts = delSym.split(sep);
  const addParts = addSym.split(sep);
  if (delParts.length !== addParts.length) return false;
  return (
    delParts[delParts.length - 1] === oldName &&
    addParts[addParts.length - 1] === newName &&
    delParts.slice(0, -1).join(sep) === addParts.slice(0, -1).join(sep)
  );
}

/**
 * Detect a pure consistent identifier rename between deleted and added lines
 * (e.g. renaming a declared function, parameter, or variable without changing structure).
 * Excludes keywords, literals, string contents, numeric literals, and non-declaration
 * behavior-changing substitutions like `return allow(user)` -> `return deny(user)`.
 */
function detectRename(
  delLines: readonly string[],
  addLines: readonly string[],
  language: SemanticLanguage,
): { oldName: string; newName: string } | undefined {
  if (delLines.length === 0 || delLines.length !== addLines.length) return undefined;

  let oldName: string | undefined;
  let newName: string | undefined;
  let changedCount = 0;
  const delTokenRows: LexToken[][] = [];
  const addTokenRows: LexToken[][] = [];

  for (let i = 0; i < delLines.length; i++) {
    const rawA = delLines[i]!;
    const rawB = addLines[i]!;
    if (language === "python" && leadingIndent(rawA) !== leadingIndent(rawB)) {
      return undefined;
    }
    const toksA = lexLine(rawA, language);
    const toksB = lexLine(rawB, language);
    delTokenRows.push(toksA);
    addTokenRows.push(toksB);
    if (toksA.length !== toksB.length) return undefined;

    for (let j = 0; j < toksA.length; j++) {
      const a = toksA[j]!;
      const b = toksB[j]!;
      if (a.kind === b.kind && a.text === b.text) continue;
      if (a.kind !== "ident" || b.kind !== "ident") return undefined;
      changedCount++;
      if (oldName === undefined) {
        oldName = a.text;
        newName = b.text;
      } else if (oldName !== a.text || newName !== b.text) {
        return undefined;
      }
    }
  }

  if (!oldName || !newName || oldName === newName || changedCount === 0) return undefined;
  if (KEYWORDS_AND_LITERALS.has(oldName) || KEYWORDS_AND_LITERALS.has(newName)) return undefined;

  // Ensure the rename is bijective within the block (oldName does not linger in addLines,
  // and newName did not already exist in delLines).
  for (let i = 0; i < delTokenRows.length; i++) {
    for (const tok of delTokenRows[i]!) {
      if (tok.kind === "ident" && tok.text === newName) return undefined;
    }
    for (const tok of addTokenRows[i]!) {
      if (tok.kind === "ident" && tok.text === oldName) return undefined;
    }
  }

  // Require at least one declaration/binding of oldName -> newName in the block
  // so call-site substitutions (`return allow(user)` -> `return deny(user)`) stay logic-edit.
  let hasDeclaration = false;
  for (let i = 0; i < delLines.length; i++) {
    const delLine = delLines[i]!;
    const addLine = addLines[i]!;
    if (delLine === addLine) continue;
    if (
      matchesDeclaredSymbolRename(
        extractSymbolName(delLine),
        extractSymbolName(addLine),
        oldName,
        newName,
      )
    ) {
      hasDeclaration = true;
      break;
    }
    const delVar = extractDeclaredVarName(delLine, language, changedCount);
    const addVar = extractDeclaredVarName(addLine, language, changedCount);
    if (delVar === oldName && addVar === newName) {
      hasDeclaration = true;
      break;
    }
    if (isParamRenameOnLine(delLine, addLine, oldName, newName)) {
      hasDeclaration = true;
      break;
    }
  }

  if (!hasDeclaration) return undefined;
  return { oldName, newName };
}

interface ChangeBlock {
  readonly id: number;
  readonly hunkIndex: number;
  readonly delIndices: number[];
  readonly addIndices: number[];
  readonly delLines: string[];
  readonly addLines: string[];
  readonly firstOldLine?: number;
  readonly firstNewLine?: number;
  kind: SemanticChangeKind;
  relatedLine?: number;
  relatedBlockId?: number;
  oldName?: string;
  newName?: string;
}

function isStructuralOnly(kind: SemanticChangeKind): boolean {
  return kind === "moved" || kind === "renamed" || kind === "reformatted";
}

const KIND_PRIORITY: Readonly<Record<SemanticChangeKind, number>> = {
  "logic-edit": 6,
  added: 5,
  deleted: 4,
  "moved-edited": 3,
  renamed: 2,
  moved: 1,
  reformatted: 0,
};

function badgeFor(
  kind: SemanticChangeKind,
  extra?: { relatedLine?: number; oldName?: string; newName?: string; isSource?: boolean },
): string {
  switch (kind) {
    case "logic-edit":
      return "LOGIC EDIT";
    case "added":
      return "ADDED";
    case "deleted":
      return "DELETED";
    case "reformatted":
      return "REFORMATTED";
    case "renamed":
      return extra?.oldName && extra?.newName
        ? `RENAMED ${extra.oldName} → ${extra.newName}`
        : "RENAMED";
    case "moved":
      return extra?.relatedLine
        ? extra.isSource
          ? `MOVED → L${extra.relatedLine}`
          : `MOVED ← L${extra.relatedLine}`
        : "MOVED";
    case "moved-edited":
      return extra?.relatedLine
        ? extra.isSource
          ? `MOVED+EDITED → L${extra.relatedLine}`
          : `MOVED+EDITED ← L${extra.relatedLine}`
        : "MOVED+EDITED";
  }
}

const FUZZY_THRESHOLD = 0.72;
// Minimum length ratio min(|A|, |B|) / max(|A|, |B|) required for Dice >= FUZZY_THRESHOLD.
const FUZZY_MIN_LEN_RATIO = FUZZY_THRESHOLD / (2 - FUZZY_THRESHOLD);
const MAX_FUZZY_CANDIDATES_PER_BLOCK = 64;
const MAX_TOTAL_FUZZY_COMPARISONS = 50_000;

interface MoveCandidate {
  readonly block: ChangeBlock;
  readonly nonTrivial: number;
  readonly hasDecl: boolean;
  readonly norm: string;
  readonly tokens: string[];
  tokenCounts?: Map<string, number>;
}

/**
 * Analyze a unified patch structurally: group hunks by enclosing symbol and
 * classify logic edits vs. moved, renamed, and reformatted code blocks.
 * Falls back gracefully for unsupported languages or oversized files.
 */
export function analyzeSemanticDiff(
  patch: string | undefined,
  filePath: string,
  options: SemanticDiffOptions = {},
): SemanticDiffResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SEMANTIC_BYTES;
  const maxLines = options.maxLines ?? DEFAULT_MAX_SEMANTIC_LINES;
  const language = detectSemanticLanguage(filePath);

  const emptyParsed: ParsedDiff = Object.freeze({ hunks: [], lines: [] });
  if (!patch) {
    return {
      supported: false,
      fallbackReason: "empty-diff",
      ...(language ? { language } : {}),
      parsed: emptyParsed,
      summary: EMPTY_SUMMARY,
      groups: [],
      lineAnnotations: new Map(),
    };
  }
  if (!language) {
    return {
      supported: false,
      fallbackReason: "unsupported-language",
      parsed: emptyParsed,
      summary: EMPTY_SUMMARY,
      groups: [],
      lineAnnotations: new Map(),
    };
  }
  if (patch.length > maxBytes) {
    return {
      supported: false,
      fallbackReason: "oversized-file",
      language,
      parsed: emptyParsed,
      summary: EMPTY_SUMMARY,
      groups: [],
      lineAnnotations: new Map(),
    };
  }

  const parsed = parsePatch(patch);
  if (parsed.lines.length > maxLines) {
    return {
      supported: false,
      fallbackReason: "oversized-file",
      language,
      parsed,
      summary: EMPTY_SUMMARY,
      groups: [],
      lineAnnotations: new Map(),
    };
  }
  if (!parsed.hunks.length) {
    return {
      supported: false,
      fallbackReason: "empty-diff",
      language,
      parsed,
      summary: EMPTY_SUMMARY,
      groups: [],
      lineAnnotations: new Map(),
    };
  }

  // 1. Collect contiguous change blocks across all hunks.
  // Skip `\ No newline at end of file` markers inside a delete+add block so they
  // do not split a single replacement (or trailing-newline-only change) in two.
  const blocks: ChangeBlock[] = [];
  for (let hi = 0; hi < parsed.hunks.length; hi++) {
    const hunk = parsed.hunks[hi]!;
    let idx = hunk.start;
    while (idx < hunk.end) {
      const line = parsed.lines[idx]!;
      if (line.kind !== "delete" && line.kind !== "add") {
        idx++;
        continue;
      }
      const delIndices: number[] = [];
      const delLines: string[] = [];
      const addIndices: number[] = [];
      const addLines: string[] = [];
      while (idx < hunk.end && parsed.lines[idx]!.kind === "delete") {
        delIndices.push(idx);
        delLines.push(parsed.lines[idx]!.text);
        idx++;
      }
      while (idx < hunk.end && parsed.lines[idx]!.kind === "marker") {
        idx++;
      }
      while (idx < hunk.end && parsed.lines[idx]!.kind === "add") {
        addIndices.push(idx);
        addLines.push(parsed.lines[idx]!.text);
        idx++;
      }
      while (idx < hunk.end && parsed.lines[idx]!.kind === "marker") {
        idx++;
      }
      const firstOld = delIndices.length > 0 ? parsed.lines[delIndices[0]!]?.oldLine : undefined;
      const firstNew = addIndices.length > 0 ? parsed.lines[addIndices[0]!]?.newLine : undefined;
      const initialKind: SemanticChangeKind =
        delIndices.length > 0 && addIndices.length > 0
          ? "logic-edit"
          : addIndices.length > 0
            ? "added"
            : "deleted";
      blocks.push({
        id: blocks.length,
        hunkIndex: hi,
        delIndices,
        addIndices,
        delLines,
        addLines,
        ...(firstOld !== undefined ? { firstOldLine: firstOld } : {}),
        ...(firstNew !== undefined ? { firstNewLine: firstNew } : {}),
        kind: initialKind,
      });
    }
  }

  // 2. Classify in-place reformatted and renamed blocks.
  for (const block of blocks) {
    if (block.delLines.length > 0 && block.addLines.length > 0) {
      const normDel = normalizeFormatting(block.delLines, language);
      const normAdd = normalizeFormatting(block.addLines, language);
      if (
        (normDel.length > 0 && normDel === normAdd) ||
        block.delLines.join("\n") === block.addLines.join("\n")
      ) {
        block.kind = "reformatted";
        continue;
      }
      const renamed = detectRename(block.delLines, block.addLines, language);
      if (renamed) {
        block.kind = "renamed";
        block.oldName = renamed.oldName;
        block.newName = renamed.newName;
      }
    }
  }

  // 3. Cross-hunk moved / moved-edited block matching between pure-delete and pure-add blocks.
  // Precompute normalized text and tokens once per candidate, resolve all exact matches in O(N)
  // before any fuzzy matching (so fuzzy matches never steal exact matches), and use an inverted
  // token index with prefix filtering + length bounds for fuzzy matching.
  const nonTrivialCount = (lines: readonly string[]) =>
    lines.filter((l) => l.trim().length > 1 && !/^[{}()[\];,]+$/.test(l.trim())).length;

  const delCandidates: MoveCandidate[] = [];
  const addCandidates: MoveCandidate[] = [];

  for (const block of blocks) {
    if (block.kind === "deleted") {
      const nonTrivial = nonTrivialCount(block.delLines);
      const hasDecl = block.delLines.some((l) => extractSymbolName(l) !== undefined);
      if (nonTrivial < 2 && !hasDecl) continue;
      const tokens = extractTokens(block.delLines, language);
      if (tokens.length < 3) continue;
      delCandidates.push({
        block,
        nonTrivial,
        hasDecl,
        norm: normalizeFormatting(block.delLines, language),
        tokens,
      });
    } else if (block.kind === "added") {
      const nonTrivial = nonTrivialCount(block.addLines);
      const hasDecl = block.addLines.some((l) => extractSymbolName(l) !== undefined);
      const tokens = extractTokens(block.addLines, language);
      if (tokens.length < 3) continue;
      addCandidates.push({
        block,
        nonTrivial,
        hasDecl,
        norm: normalizeFormatting(block.addLines, language),
        tokens,
      });
    }
  }

  const matchedDel = new Uint8Array(delCandidates.length);
  const matchedAdd = new Uint8Array(addCandidates.length);

  const linkMove = (
    delCand: MoveCandidate,
    addCand: MoveCandidate,
    kind: "moved" | "moved-edited",
  ) => {
    delCand.block.kind = kind;
    addCand.block.kind = kind;
    delCand.block.relatedBlockId = addCand.block.id;
    addCand.block.relatedBlockId = delCand.block.id;
    if (addCand.block.firstNewLine !== undefined) {
      delCand.block.relatedLine = addCand.block.firstNewLine;
    }
    if (delCand.block.firstOldLine !== undefined) {
      addCand.block.relatedLine = delCand.block.firstOldLine;
    }
  };

  // Pass 3a: Exact move matches first (O(N) via hash map).
  if (delCandidates.length > 0 && addCandidates.length > 0) {
    const exactAddBuckets = new Map<string, number[]>();
    const exactAddCursor = new Map<string, number>();
    for (let ai = 0; ai < addCandidates.length; ai++) {
      const norm = addCandidates[ai]!.norm;
      if (norm.length === 0) continue;
      let bucket = exactAddBuckets.get(norm);
      if (!bucket) {
        bucket = [];
        exactAddBuckets.set(norm, bucket);
      }
      bucket.push(ai);
    }

    for (let di = 0; di < delCandidates.length; di++) {
      const delCand = delCandidates[di]!;
      if (delCand.norm.length === 0) continue;
      const bucket = exactAddBuckets.get(delCand.norm);
      if (!bucket) continue;
      let cursor = exactAddCursor.get(delCand.norm) ?? 0;
      while (cursor < bucket.length && matchedAdd[bucket[cursor]!] === 1) {
        cursor++;
      }
      if (cursor < bucket.length) {
        const ai = bucket[cursor]!;
        exactAddCursor.set(delCand.norm, cursor + 1);
        matchedDel[di] = 1;
        matchedAdd[ai] = 1;
        linkMove(delCand, addCandidates[ai]!, "moved");
      }
    }
  }

  // Pass 3b: Fuzzy moved-edited matching for remaining unmatched blocks.
  const remDelIndices: number[] = [];
  for (let di = 0; di < delCandidates.length; di++) {
    if (matchedDel[di] === 0 && delCandidates[di]!.nonTrivial >= 2) {
      remDelIndices.push(di);
    }
  }
  const remAddIndices: number[] = [];
  for (let ai = 0; ai < addCandidates.length; ai++) {
    if (matchedAdd[ai] === 0) {
      remAddIndices.push(ai);
    }
  }

  if (remDelIndices.length > 0 && remAddIndices.length > 0) {
    const invertedIndex = new Map<string, number[]>();
    for (let r = 0; r < remAddIndices.length; r++) {
      const ai = remAddIndices[r]!;
      const addCand = addCandidates[ai]!;
      const counts = buildTokenCounts(addCand.tokens);
      addCand.tokenCounts = counts;
      for (const tok of counts.keys()) {
        let posting = invertedIndex.get(tok);
        if (!posting) {
          posting = [];
          invertedIndex.set(tok, posting);
        }
        posting.push(ai);
      }
    }

    const seenStamp = new Int32Array(addCandidates.length);
    let stamp = 0;
    let totalComparisons = 0;

    for (let ri = 0; ri < remDelIndices.length; ri++) {
      if (totalComparisons >= MAX_TOTAL_FUZZY_COMPARISONS) break;
      const di = remDelIndices[ri]!;
      const delCand = delCandidates[di]!;
      const delLen = delCand.tokens.length;
      const delCounts = buildTokenCounts(delCand.tokens);
      delCand.tokenCounts = delCounts;

      // Exact prefix filter: any addBlock with Dice >= 0.72 must share at least one
      // token in the rarest prefix whose cumulative multiplicity exceeds maxUnmatched.
      const entries = [...delCounts.entries()].sort(
        (a, b) => (invertedIndex.get(a[0])?.length ?? 0) - (invertedIndex.get(b[0])?.length ?? 0),
      );
      const maxUnmatched = Math.floor((1 - FUZZY_MIN_LEN_RATIO) * delLen);

      stamp++;
      let acc = 0;
      let candidateCount = 0;
      let bestAi = -1;
      let bestScore = 0;

      for (let ei = 0; ei < entries.length; ei++) {
        const [tok, count] = entries[ei]!;
        const posting = invertedIndex.get(tok);
        if (posting) {
          for (let pi = 0; pi < posting.length; pi++) {
            const ai = posting[pi]!;
            if (matchedAdd[ai] === 1 || seenStamp[ai] === stamp) continue;
            seenStamp[ai] = stamp;

            const addCand = addCandidates[ai]!;
            const addLen = addCand.tokens.length;
            const minLen = delLen < addLen ? delLen : addLen;
            const maxLen = delLen > addLen ? delLen : addLen;
            if (minLen < FUZZY_MIN_LEN_RATIO * maxLen) continue;

            totalComparisons++;
            candidateCount++;
            const sim = tokenDiceSimilarityCounts(delCounts, delLen, addCand.tokenCounts!, addLen);
            if (sim >= FUZZY_THRESHOLD && sim > bestScore) {
              bestScore = sim;
              bestAi = ai;
            }
            if (
              candidateCount >= MAX_FUZZY_CANDIDATES_PER_BLOCK ||
              totalComparisons >= MAX_TOTAL_FUZZY_COMPARISONS
            ) {
              break;
            }
          }
        }
        acc += count;
        if (
          acc > maxUnmatched ||
          candidateCount >= MAX_FUZZY_CANDIDATES_PER_BLOCK ||
          totalComparisons >= MAX_TOTAL_FUZZY_COMPARISONS
        ) {
          break;
        }
      }

      if (bestAi >= 0) {
        matchedDel[di] = 1;
        matchedAdd[bestAi] = 1;
        linkMove(delCand, addCandidates[bestAi]!, "moved-edited");
      }
    }
  }

  // 4. Build per-line annotations and summary counts.
  const lineAnnotations = new Map<number, SemanticLineAnnotation>();
  let logicEdits = 0;
  let added = 0;
  let deleted = 0;
  let moved = 0;
  let movedEdited = 0;
  let renamed = 0;
  let reformatted = 0;

  for (const block of blocks) {
    if (block.kind === "logic-edit") logicEdits++;
    else if (block.kind === "added") added++;
    else if (block.kind === "deleted") deleted++;
    else if (block.kind === "moved") {
      if (block.addIndices.length > 0) moved++;
    } else if (block.kind === "moved-edited") {
      if (block.addIndices.length > 0) movedEdited++;
    } else if (block.kind === "renamed") renamed++;
    else if (block.kind === "reformatted") reformatted++;

    const isSource = block.delIndices.length > 0 && block.addIndices.length === 0;
    const annotation: SemanticLineAnnotation = {
      kind: block.kind,
      label: badgeFor(block.kind, {
        ...(block.relatedLine !== undefined ? { relatedLine: block.relatedLine } : {}),
        ...(block.oldName ? { oldName: block.oldName } : {}),
        ...(block.newName ? { newName: block.newName } : {}),
        isSource,
      }),
      ...(block.relatedLine !== undefined ? { relatedLine: block.relatedLine } : {}),
      ...(block.oldName ? { oldName: block.oldName } : {}),
      ...(block.newName ? { newName: block.newName } : {}),
    };
    for (const i of block.delIndices) lineAnnotations.set(i, annotation);
    for (const i of block.addIndices) lineAnnotations.set(i, annotation);
  }

  // 5. Group hunks by enclosing or declared symbol, preferring the hunk header
  // and scoping group keys so same-named methods in different classes do not merge.
  const blocksByHunk = new Map<number, ChangeBlock[]>();
  const blockById = new Map<number, ChangeBlock>();
  for (const block of blocks) {
    blockById.set(block.id, block);
    const list = blocksByHunk.get(block.hunkIndex) ?? [];
    list.push(block);
    blocksByHunk.set(block.hunkIndex, list);
  }

  interface HunkSymbolInfo {
    readonly key: string;
    readonly displayName: string;
    readonly declaredInBody: boolean;
  }

  // Track the most recently seen container (class/struct/impl/namespace) across hunks
  // and per-hunk symbol info so move pairs share a group key while distinct declarations
  // of same-named methods in different classes stay separate.
  let activeContainer: string | undefined;
  const hunkInfos: HunkSymbolInfo[] = [];
  const declaredGroupCount = new Map<string, number>();

  for (let hi = 0; hi < parsed.hunks.length; hi++) {
    const hunk = parsed.hunks[hi]!;
    const hBlocks = blocksByHunk.get(hi) ?? [];
    const headerCtx = hunkHeaderText(hunk.header);
    const headerContainer = headerCtx ? extractContainerName(headerCtx) : undefined;
    const headerSym = hunkHeaderSymbol(hunk.header);

    if (headerContainer) {
      activeContainer = headerContainer;
    } else if (headerCtx && leadingIndent(headerCtx).length === 0 && headerSym) {
      // Top-level non-container function in header clears previous class container.
      activeContainer = undefined;
    }

    // Scan hunk body for container declarations and top-level / member symbol declarations.
    let bodyContainer: string | undefined;
    let bodyChangedTopDecl: string | undefined;
    let bodyChangedDecl: string | undefined;
    let bodyAnyDecl: string | undefined;
    let bodyDeclIndent = Number.POSITIVE_INFINITY;

    for (let i = hunk.start; i < hunk.end; i++) {
      const line: DiffLine = parsed.lines[i]!;
      const indentLen = leadingIndent(line.text).length;
      const cName = extractContainerName(line.text);
      if (cName) {
        bodyContainer = cName;
        activeContainer = cName;
      }
      const sym = extractSymbolName(line.text);
      if (sym) {
        if (!bodyAnyDecl && sym !== cName) {
          bodyAnyDecl = sym;
          bodyDeclIndent = indentLen;
        }
        if (line.kind === "add" || line.kind === "delete") {
          if (!bodyChangedDecl && sym !== cName) {
            bodyChangedDecl = sym;
          }
          if (indentLen === 0 && !bodyChangedTopDecl) {
            bodyChangedTopDecl = sym;
          }
        }
      }
    }

    const container =
      headerContainer ?? bodyContainer ?? (bodyDeclIndent > 0 ? activeContainer : undefined);

    let sym: string;
    let declaredInBody = false;

    if (bodyChangedTopDecl) {
      // A whole top-level symbol is being added/deleted/moved/renamed at indent 0.
      sym = bodyChangedTopDecl;
      declaredInBody = true;
    } else if (headerContainer && (bodyChangedDecl || bodyAnyDecl)) {
      // Hunk header names the enclosing class/struct; body declares/edits a member method.
      sym = bodyChangedDecl ?? bodyAnyDecl!;
      declaredInBody = true;
    } else if (headerSym) {
      // Prefer the hunk header over incidental declarations inside the function body.
      sym = headerSym;
    } else if (bodyChangedDecl) {
      sym = bodyChangedDecl;
      declaredInBody = true;
    } else if (bodyAnyDecl) {
      sym = bodyAnyDecl;
      declaredInBody = true;
    } else if (bodyContainer) {
      sym = bodyContainer;
      declaredInBody = true;
    } else {
      sym = "(top-level)";
    }

    // Check if this hunk is the destination of a move whose source hunk already has a key.
    let moveSourceKey: string | undefined;
    for (const b of hBlocks) {
      if (b.relatedBlockId !== undefined) {
        const partner = blockById.get(b.relatedBlockId);
        if (partner && partner.hunkIndex < hi) {
          const partnerInfo = hunkInfos[partner.hunkIndex];
          if (partnerInfo && partnerInfo.displayName === sym) {
            moveSourceKey = partnerInfo.key;
            break;
          }
        }
      }
    }

    const qualified =
      container &&
      sym !== "(top-level)" &&
      sym !== container &&
      !sym.includes(".") &&
      !sym.includes("::")
        ? `${container}.${sym}`
        : sym;

    let key: string;
    if (moveSourceKey) {
      key = moveSourceKey;
    } else if (declaredInBody && qualified !== "(top-level)") {
      // If a second hunk declares a method with the same bare name (not a move pair),
      // give it a distinct key so same-named methods in different classes do not merge.
      const prevCount = declaredGroupCount.get(qualified) ?? 0;
      declaredGroupCount.set(qualified, prevCount + 1);
      key = prevCount === 0 ? qualified : `${qualified}#${prevCount + 1}`;
    } else {
      key = qualified;
    }

    hunkInfos.push({ key, displayName: qualified, declaredInBody });
  }

  const groupMap = new Map<
    string,
    {
      symbolName: string;
      hunkIndices: number[];
      additions: number;
      deletions: number;
      bestBlock?: ChangeBlock;
      structuralOnly: boolean;
      order: number;
    }
  >();

  for (let hi = 0; hi < parsed.hunks.length; hi++) {
    const hunk = parsed.hunks[hi]!;
    const info = hunkInfos[hi]!;
    const hBlocks = blocksByHunk.get(hi) ?? [];
    let adds = 0;
    let dels = 0;
    for (let i = hunk.start; i < hunk.end; i++) {
      const k = parsed.lines[i]!.kind;
      if (k === "add") adds++;
      else if (k === "delete") dels++;
    }

    let group = groupMap.get(info.key);
    if (!group) {
      group = {
        symbolName: info.displayName,
        hunkIndices: [],
        additions: 0,
        deletions: 0,
        structuralOnly: true,
        order: groupMap.size,
      };
      groupMap.set(info.key, group);
    }
    group.hunkIndices.push(hi);
    group.additions += adds;
    group.deletions += dels;
    for (const b of hBlocks) {
      if (!isStructuralOnly(b.kind)) group.structuralOnly = false;
      if (!group.bestBlock || KIND_PRIORITY[b.kind] > KIND_PRIORITY[group.bestBlock.kind]) {
        group.bestBlock = b;
      }
    }
  }

  const groups: SemanticSymbolGroup[] = [...groupMap.values()]
    .sort((a, b) => Number(a.structuralOnly) - Number(b.structuralOnly) || a.order - b.order)
    .map((g) => {
      const best = g.bestBlock;
      const changeKind: SemanticChangeKind = best?.kind ?? "logic-edit";
      const isSource = !!best && best.delIndices.length > 0 && best.addIndices.length === 0;
      return {
        symbolName: g.symbolName,
        changeKind,
        badge: badgeFor(changeKind, {
          ...(best?.relatedLine !== undefined ? { relatedLine: best.relatedLine } : {}),
          ...(best?.oldName ? { oldName: best.oldName } : {}),
          ...(best?.newName ? { newName: best.newName } : {}),
          isSource,
        }),
        structuralOnly: g.structuralOnly,
        additions: g.additions,
        deletions: g.deletions,
        hunkIndices: g.hunkIndices,
        ...(best?.relatedLine !== undefined ? { relatedLine: best.relatedLine } : {}),
        ...(best?.oldName ? { oldName: best.oldName } : {}),
        ...(best?.newName ? { newName: best.newName } : {}),
      };
    });

  return {
    supported: true,
    language,
    parsed,
    summary: {
      logicEdits,
      added,
      deleted,
      moved,
      movedEdited,
      renamed,
      reformatted,
    },
    groups,
    lineAnnotations,
  };
}
