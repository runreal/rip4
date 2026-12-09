/**
 * Fast, zero-dependency, single-line lexical syntax highlighter for the TUI diff pane.
 *
 * Computed lazily per visible row and memoized in a bounded cache so 50,000-line diffs
 * pay zero upfront parse cost and render well under 1 ms per frame.
 */

export type SyntaxTokenKind =
  | "keyword"
  | "type"
  | "string"
  | "number"
  | "comment"
  | "function"
  | "preprocessor";

/** Half-open UTF-16 character range `[start, end)` with its syntax token class. */
export type SyntaxToken = readonly [start: number, end: number, kind: SyntaxTokenKind];

export type SyntaxLang =
  | "cpp"
  | "ts"
  | "py"
  | "rs"
  | "go"
  | "cs"
  | "json"
  | "yaml"
  | "sh"
  | "sql"
  | "md"
  | "markup"
  | "plain";

const EXT_TO_LANG: Readonly<Record<string, SyntaxLang>> = {
  // C / C++ / Shaders
  c: "cpp",
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  inl: "cpp",
  m: "cpp",
  mm: "cpp",
  hlsl: "cpp",
  hlsli: "cpp",
  glsl: "cpp",
  vert: "cpp",
  frag: "cpp",
  comp: "cpp",
  metal: "cpp",
  wgsl: "cpp",
  cu: "cpp",
  cuh: "cpp",
  // TypeScript / JavaScript
  ts: "ts",
  tsx: "ts",
  mts: "ts",
  cts: "ts",
  js: "ts",
  jsx: "ts",
  mjs: "ts",
  cjs: "ts",
  // Python
  py: "py",
  pyi: "py",
  pyw: "py",
  bzl: "py",
  star: "py",
  // Rust
  rs: "rs",
  // Go
  go: "go",
  // C# / Java / Kotlin / Swift
  cs: "cs",
  java: "cs",
  kt: "cs",
  kts: "cs",
  swift: "cs",
  // JSON
  json: "json",
  jsonc: "json",
  // YAML / TOML / INI
  yml: "yaml",
  yaml: "yaml",
  toml: "yaml",
  ini: "yaml",
  cfg: "yaml",
  // Shell
  sh: "sh",
  bash: "sh",
  zsh: "sh",
  fish: "sh",
  ps1: "sh",
  // SQL
  sql: "sql",
  // Markdown
  md: "md",
  mdx: "md",
  // Markup / CSS
  html: "markup",
  htm: "markup",
  xml: "markup",
  svg: "markup",
  css: "markup",
  scss: "markup",
};

const BASENAME_TO_LANG: Readonly<Record<string, SyntaxLang>> = {
  makefile: "sh",
  dockerfile: "sh",
  cmakelists: "sh",
  build: "py",
  workspace: "py",
  jenkinsfile: "cs",
};

export function detectSyntaxLang(path: string | undefined): SyntaxLang {
  if (!path) return "plain";
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  // Strip P4 revision suffix like #42 if present
  const hash = base.indexOf("#");
  const clean = (hash >= 0 ? base.slice(0, hash) : base).toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot > 0 && dot < clean.length - 1) {
    const ext = clean.slice(dot + 1);
    const mapped = EXT_TO_LANG[ext];
    if (mapped) return mapped;
  }
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  return BASENAME_TO_LANG[stem] ?? "plain";
}

const KEYWORDS: Readonly<Record<SyntaxLang, ReadonlySet<string>>> = {
  cpp: new Set([
    "alignas",
    "alignof",
    "auto",
    "break",
    "case",
    "catch",
    "class",
    "co_await",
    "co_return",
    "co_yield",
    "concept",
    "const",
    "consteval",
    "constexpr",
    "constinit",
    "continue",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "explicit",
    "export",
    "extern",
    "false",
    "final",
    "for",
    "friend",
    "goto",
    "if",
    "inline",
    "mutable",
    "namespace",
    "new",
    "noexcept",
    "nullptr",
    "operator",
    "override",
    "private",
    "protected",
    "public",
    "register",
    "requires",
    "return",
    "sizeof",
    "static",
    "static_assert",
    "static_cast",
    "reinterpret_cast",
    "const_cast",
    "dynamic_cast",
    "struct",
    "switch",
    "template",
    "this",
    "throw",
    "true",
    "try",
    "typedef",
    "typename",
    "union",
    "using",
    "virtual",
    "volatile",
    "while",
    // HLSL/GLSL qualifiers
    "in",
    "out",
    "inout",
    "uniform",
    "cbuffer",
    "tbuffer",
    "discard",
  ]),
  ts: new Set([
    "abstract",
    "as",
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "declare",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "from",
    "function",
    "get",
    "if",
    "implements",
    "import",
    "in",
    "infer",
    "instanceof",
    "interface",
    "is",
    "keyof",
    "let",
    "module",
    "namespace",
    "new",
    "null",
    "of",
    "override",
    "private",
    "protected",
    "public",
    "readonly",
    "return",
    "satisfies",
    "set",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "type",
    "typeof",
    "undefined",
    "var",
    "void",
    "while",
    "with",
    "yield",
  ]),
  py: new Set([
    "False",
    "None",
    "True",
    "and",
    "as",
    "assert",
    "async",
    "await",
    "break",
    "case",
    "class",
    "continue",
    "def",
    "del",
    "elif",
    "else",
    "except",
    "finally",
    "for",
    "from",
    "global",
    "if",
    "import",
    "in",
    "is",
    "lambda",
    "match",
    "nonlocal",
    "not",
    "or",
    "pass",
    "raise",
    "return",
    "self",
    "try",
    "while",
    "with",
    "yield",
  ]),
  rs: new Set([
    "as",
    "async",
    "await",
    "break",
    "const",
    "continue",
    "crate",
    "dyn",
    "else",
    "enum",
    "extern",
    "false",
    "fn",
    "for",
    "if",
    "impl",
    "in",
    "let",
    "loop",
    "match",
    "mod",
    "move",
    "mut",
    "pub",
    "ref",
    "return",
    "self",
    "Self",
    "static",
    "struct",
    "super",
    "trait",
    "true",
    "type",
    "unsafe",
    "use",
    "where",
    "while",
  ]),
  go: new Set([
    "break",
    "case",
    "chan",
    "const",
    "continue",
    "default",
    "defer",
    "else",
    "fallthrough",
    "false",
    "for",
    "func",
    "go",
    "goto",
    "if",
    "import",
    "interface",
    "iota",
    "map",
    "nil",
    "package",
    "range",
    "return",
    "select",
    "struct",
    "switch",
    "true",
    "type",
    "var",
  ]),
  cs: new Set([
    "abstract",
    "as",
    "async",
    "await",
    "base",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "default",
    "do",
    "else",
    "enum",
    "extends",
    "false",
    "final",
    "finally",
    "for",
    "foreach",
    "fun",
    "func",
    "guard",
    "if",
    "implements",
    "import",
    "in",
    "init",
    "interface",
    "internal",
    "is",
    "let",
    "namespace",
    "new",
    "nil",
    "null",
    "object",
    "open",
    "out",
    "override",
    "package",
    "private",
    "protected",
    "public",
    "readonly",
    "record",
    "ref",
    "return",
    "sealed",
    "self",
    "static",
    "struct",
    "super",
    "switch",
    "this",
    "throw",
    "throws",
    "true",
    "try",
    "using",
    "val",
    "var",
    "virtual",
    "void",
    "where",
    "while",
    "yield",
  ]),
  json: new Set(["true", "false", "null"]),
  yaml: new Set(["true", "false", "null", "yes", "no"]),
  sh: new Set([
    "if",
    "then",
    "else",
    "elif",
    "fi",
    "for",
    "in",
    "do",
    "done",
    "while",
    "until",
    "case",
    "esac",
    "function",
    "return",
    "exit",
    "export",
    "local",
    "readonly",
    "set",
    "unset",
    "true",
    "false",
    "echo",
  ]),
  sql: new Set([
    "select",
    "from",
    "where",
    "join",
    "left",
    "right",
    "inner",
    "outer",
    "on",
    "as",
    "and",
    "or",
    "not",
    "in",
    "is",
    "null",
    "insert",
    "into",
    "values",
    "update",
    "set",
    "delete",
    "create",
    "table",
    "index",
    "drop",
    "alter",
    "group",
    "by",
    "order",
    "limit",
    "having",
    "distinct",
    "union",
    "case",
    "when",
    "then",
    "else",
    "end",
    "true",
    "false",
  ]),
  md: new Set(),
  markup: new Set(),
  plain: new Set(),
};

const BUILTIN_TYPES: Readonly<Record<SyntaxLang, ReadonlySet<string>>> = {
  cpp: new Set([
    "bool",
    "char",
    "char8_t",
    "char16_t",
    "char32_t",
    "double",
    "float",
    "float2",
    "float3",
    "float4",
    "float4x4",
    "half",
    "int",
    "int8_t",
    "int16_t",
    "int32_t",
    "int64_t",
    "long",
    "ptrdiff_t",
    "short",
    "signed",
    "size_t",
    "ssize_t",
    "uint",
    "uint8_t",
    "uint16_t",
    "uint32_t",
    "uint64_t",
    "uintptr_t",
    "unsigned",
    "void",
    "wchar_t",
    "vec2",
    "vec3",
    "vec4",
    "mat4",
  ]),
  ts: new Set([
    "any",
    "bigint",
    "boolean",
    "never",
    "number",
    "object",
    "string",
    "symbol",
    "unknown",
  ]),
  py: new Set(["bool", "bytes", "dict", "float", "int", "list", "set", "str", "tuple", "object"]),
  rs: new Set([
    "bool",
    "char",
    "f32",
    "f64",
    "i8",
    "i16",
    "i32",
    "i64",
    "i128",
    "isize",
    "str",
    "u8",
    "u16",
    "u32",
    "u64",
    "u128",
    "usize",
  ]),
  go: new Set([
    "any",
    "bool",
    "byte",
    "comparable",
    "error",
    "float32",
    "float64",
    "int",
    "int8",
    "int16",
    "int32",
    "int64",
    "rune",
    "string",
    "uint",
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "uintptr",
  ]),
  cs: new Set([
    "bool",
    "boolean",
    "byte",
    "char",
    "decimal",
    "double",
    "float",
    "int",
    "long",
    "sbyte",
    "short",
    "string",
    "uint",
    "ulong",
    "ushort",
  ]),
  json: new Set(),
  yaml: new Set(),
  sh: new Set(),
  sql: new Set(["int", "integer", "bigint", "text", "varchar", "boolean", "timestamp", "jsonb"]),
  md: new Set(),
  markup: new Set(),
  plain: new Set(),
};

const EMPTY_TOKENS: readonly SyntaxToken[] = [];
const MAX_LINE_LEN = 1024;
const MAX_CACHE_ENTRIES = 4096;
const tokenCache = new Map<string, readonly SyntaxToken[]>();

function isIdentStart(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 97 && ch <= 122) || // a-z
    ch === 95 || // _
    ch === 36 // $
  );
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function isHexDigit(ch: number): boolean {
  return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102);
}

function isPascalCaseType(word: string): boolean {
  if (word.length < 2) return false;
  const first = word.charCodeAt(0);
  if (first < 65 || first > 90) return false;
  for (let i = 1; i < word.length; i++) {
    const c = word.charCodeAt(i);
    if (c >= 97 && c <= 122) return true;
  }
  return false;
}

function scanQuoted(line: string, start: number, quote: number): number {
  const len = line.length;
  let i = start + 1;
  while (i < len) {
    const c = line.charCodeAt(i);
    if (c === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    i++;
  }
  return len;
}

function tokenizeLineUncached(line: string, lang: SyntaxLang): readonly SyntaxToken[] {
  const len = line.length;
  if (len === 0 || len > MAX_LINE_LEN || lang === "plain") return EMPTY_TOKENS;

  const tokens: SyntaxToken[] = [];

  if (lang === "md") {
    let i = 0;
    while (i < len && line.charCodeAt(i) === 32) i++;
    if (i < len && line.charCodeAt(i) === 35 /* # */) {
      tokens.push([i, len, "keyword"]);
      return tokens;
    }
    while (i < len) {
      if (line.charCodeAt(i) === 96 /* ` */) {
        const end = scanQuoted(line, i, 96);
        tokens.push([i, end, "string"]);
        i = end;
      } else {
        i++;
      }
    }
    return tokens;
  }

  const hashComment = lang === "py" || lang === "sh" || lang === "yaml";
  const slashComment =
    lang === "cpp" ||
    lang === "ts" ||
    lang === "rs" ||
    lang === "go" ||
    lang === "cs" ||
    lang === "json" ||
    lang === "markup";
  const dashComment = lang === "sql";
  const keywords = KEYWORDS[lang];
  const types = BUILTIN_TYPES[lang];

  let i = 0;
  // Leading whitespace
  while (i < len && line.charCodeAt(i) === 32) i++;

  // C/C++ preprocessor directives (#include, #define, #pragma, ...)
  if (lang === "cpp" && i < len && line.charCodeAt(i) === 35 /* # */) {
    let end = i + 1;
    while (end < len && line.charCodeAt(end) === 32) end++;
    while (end < len && isIdentPart(line.charCodeAt(end))) end++;
    tokens.push([i, end, "preprocessor"]);
    i = end;
    // Highlight <header.h> after #include
    while (i < len && line.charCodeAt(i) === 32) i++;
    if (i < len && line.charCodeAt(i) === 60 /* < */) {
      const close = line.indexOf(">", i + 1);
      if (close > i) {
        tokens.push([i, close + 1, "string"]);
        i = close + 1;
      }
    }
  }

  // YAML key: value at line start
  if (lang === "yaml" && i < len && line.charCodeAt(i) !== 35 && line.charCodeAt(i) !== 45) {
    const colon = line.indexOf(":", i);
    if (colon > i && (colon + 1 === len || line.charCodeAt(colon + 1) === 32)) {
      tokens.push([i, colon, "type"]);
      i = colon + 1;
    }
  }

  while (i < len) {
    const ch = line.charCodeAt(i);

    // Whitespace
    if (ch === 32 || ch === 9) {
      i++;
      continue;
    }

    // Line comments
    if (slashComment && ch === 47 /* / */ && i + 1 < len) {
      const next = line.charCodeAt(i + 1);
      if (next === 47 /* // */) {
        tokens.push([i, len, "comment"]);
        break;
      }
      if (next === 42 /* /* */) {
        const close = line.indexOf("*/", i + 2);
        const end = close >= 0 ? close + 2 : len;
        tokens.push([i, end, "comment"]);
        i = end;
        continue;
      }
    }
    if (hashComment && ch === 35 /* # */) {
      tokens.push([i, len, "comment"]);
      break;
    }
    if (dashComment && ch === 45 /* - */ && i + 1 < len && line.charCodeAt(i + 1) === 45) {
      tokens.push([i, len, "comment"]);
      break;
    }

    // Decorators / attributes (@decorator, #[attr])
    if (
      (lang === "ts" || lang === "py" || lang === "cs") &&
      ch === 64 /* @ */ &&
      i + 1 < len &&
      isIdentStart(line.charCodeAt(i + 1))
    ) {
      let end = i + 2;
      while (end < len && isIdentPart(line.charCodeAt(end))) end++;
      tokens.push([i, end, "preprocessor"]);
      i = end;
      continue;
    }
    if (
      lang === "rs" &&
      ch === 35 /* # */ &&
      i + 1 < len &&
      line.charCodeAt(i + 1) === 91 /* [ */
    ) {
      const close = line.indexOf("]", i + 2);
      const end = close >= 0 ? close + 1 : len;
      tokens.push([i, end, "preprocessor"]);
      i = end;
      continue;
    }

    // Strings
    if (
      ch === 34 /* " */ ||
      (ch === 39 /* ' */ && lang !== "rs") ||
      (ch === 96 /* ` */ && (lang === "ts" || lang === "go" || lang === "sh"))
    ) {
      const end = scanQuoted(line, i, ch);
      if (lang === "json") {
        // Distinguish JSON property key ("key":) from string value
        let probe = end;
        while (probe < len && line.charCodeAt(probe) === 32) probe++;
        tokens.push([i, end, probe < len && line.charCodeAt(probe) === 58 ? "type" : "string"]);
      } else {
        tokens.push([i, end, "string"]);
      }
      i = end;
      continue;
    }

    // Markup tags (<tagName ...>)
    if (lang === "markup" && ch === 60 /* < */) {
      let end = i + 1;
      if (end < len && line.charCodeAt(end) === 47 /* / */) end++;
      const nameStart = end;
      while (end < len && (isIdentPart(line.charCodeAt(end)) || line.charCodeAt(end) === 45)) {
        end++;
      }
      if (end > nameStart) {
        tokens.push([i, end, "keyword"]);
        i = end;
        continue;
      }
    }

    // Numbers
    if (isDigit(ch)) {
      let end = i + 1;
      if (ch === 48 /* 0 */ && end < len) {
        const next = line.charCodeAt(end);
        if (next === 120 || next === 88 /* x/X */) {
          end++;
          while (end < len && (isHexDigit(line.charCodeAt(end)) || line.charCodeAt(end) === 95)) {
            end++;
          }
        } else if (next === 98 || next === 66 /* b/B */) {
          end++;
          while (
            end < len &&
            (line.charCodeAt(end) === 48 ||
              line.charCodeAt(end) === 49 ||
              line.charCodeAt(end) === 95)
          ) {
            end++;
          }
        }
      }
      while (end < len && (isDigit(line.charCodeAt(end)) || line.charCodeAt(end) === 95)) end++;
      if (
        end < len &&
        line.charCodeAt(end) === 46 /* . */ &&
        end + 1 < len &&
        isDigit(line.charCodeAt(end + 1))
      ) {
        end++;
        while (end < len && (isDigit(line.charCodeAt(end)) || line.charCodeAt(end) === 95)) end++;
      }
      if (end < len && (line.charCodeAt(end) === 101 || line.charCodeAt(end) === 69) /* e/E */) {
        let exp = end + 1;
        if (exp < len && (line.charCodeAt(exp) === 43 || line.charCodeAt(exp) === 45)) exp++;
        if (exp < len && isDigit(line.charCodeAt(exp))) {
          end = exp + 1;
          while (end < len && isDigit(line.charCodeAt(end))) end++;
        }
      }
      // Numeric suffixes like u, ul, ull, f, l
      while (
        end < len &&
        (line.charCodeAt(end) === 117 ||
          line.charCodeAt(end) === 85 ||
          line.charCodeAt(end) === 108 ||
          line.charCodeAt(end) === 76 ||
          line.charCodeAt(end) === 102 ||
          line.charCodeAt(end) === 70)
      ) {
        end++;
      }
      tokens.push([i, end, "number"]);
      i = end;
      continue;
    }

    // Identifiers, keywords, types, function calls
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentPart(line.charCodeAt(end))) end++;
      const word = line.slice(i, end);
      const lookup = lang === "sql" ? word.toLowerCase() : word;
      if (keywords.has(lookup)) {
        tokens.push([i, end, "keyword"]);
      } else if (types.has(lookup)) {
        tokens.push([i, end, "type"]);
      } else if (end < len && line.charCodeAt(end) === 40 /* ( */) {
        tokens.push([i, end, "function"]);
      } else if (isPascalCaseType(word)) {
        tokens.push([i, end, "type"]);
      }
      i = end;
      continue;
    }

    i++;
  }

  return tokens.length ? tokens : EMPTY_TOKENS;
}

/**
 * Lazily tokenize a single source line with a bounded memoization cache.
 * Safe to call per visible row during frame rendering.
 */
export function tokenizeLine(line: string, lang: SyntaxLang): readonly SyntaxToken[] {
  if (!line || lang === "plain" || line.length > MAX_LINE_LEN) return EMPTY_TOKENS;
  const key = `${lang}\0${line}`;
  const cached = tokenCache.get(key);
  if (cached !== undefined) return cached;
  const tokens = tokenizeLineUncached(line, lang);
  if (tokenCache.size >= MAX_CACHE_ENTRIES) {
    tokenCache.clear();
  }
  tokenCache.set(key, tokens);
  return tokens;
}

/** Clear the syntax token cache (useful in tests/benchmarks). */
export function clearSyntaxCache(): void {
  tokenCache.clear();
}
