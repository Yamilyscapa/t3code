/**
 * A fast, heuristic outline of one source file: its declarations (with line ranges) and imports.
 * It reads text the way a reviewer skims it, without a compiler, so it covers many languages at
 * the cost of missing unusual syntax.
 */

export type OutlineLanguage = "script" | "python" | "go" | "brace";

export type SymbolKind = "function" | "method" | "class" | "type";

export interface OutlineSymbol {
  readonly name: string;
  readonly kind: SymbolKind;
  /** 1-based, inclusive. */
  readonly startLine: number;
  /** 1-based, inclusive. */
  readonly endLine: number;
  /** The enclosing class or receiver type, for methods. */
  readonly container: string | null;
}

export interface OutlineImport {
  /** The module as written, such as `./util`, `react`, `os.path` or `github.com/x/y`. */
  readonly specifier: string;
  readonly line: number;
}

export interface FileOutline {
  readonly language: OutlineLanguage;
  readonly symbols: ReadonlyArray<OutlineSymbol>;
  readonly imports: ReadonlyArray<OutlineImport>;
  /** The file with strings and comments blanked, one entry per line; for finding calls. */
  readonly codeLines: ReadonlyArray<string>;
}

const SCRIPT_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "vue",
  "svelte",
]);
const BRACE_EXTENSIONS = new Set([
  "java",
  "kt",
  "kts",
  "scala",
  "groovy",
  "swift",
  "rs",
  "cs",
  "php",
  "dart",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "m",
  "mm",
]);

export function outlineLanguage(path: string): OutlineLanguage | null {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (SCRIPT_EXTENSIONS.has(extension)) return "script";
  if (extension === "py" || extension === "pyi") return "python";
  if (extension === "go") return "go";
  if (BRACE_EXTENSIONS.has(extension)) return "brace";
  return null;
}

/**
 * Blanks string contents and comments so brackets and names inside them are not read as code.
 * Line count and column positions are kept.
 */
export function blankStringsAndComments(
  contents: string,
  language: OutlineLanguage,
): ReadonlyArray<string> {
  const out: string[] = [];
  let line = "";
  let state:
    | { kind: "code" }
    | { kind: "line-comment" }
    | { kind: "block-comment" }
    | { kind: "string"; quote: string } = { kind: "code" };
  const hashComments = language === "python";
  const slashComments = language !== "python";
  for (let index = 0; index < contents.length; index++) {
    const char = contents[index] ?? "";
    const next = contents[index + 1] ?? "";
    if (char === "\n") {
      out.push(line);
      line = "";
      if (state.kind === "line-comment") state = { kind: "code" };
      // Single-quoted strings end at a line break; template, raw and triple-quoted ones carry on.
      if (state.kind === "string" && (state.quote === '"' || state.quote === "'")) {
        state = { kind: "code" };
      }
      continue;
    }
    if (char === "\r") continue;
    switch (state.kind) {
      case "line-comment":
        line += " ";
        break;
      case "block-comment":
        if (char === "*" && next === "/") {
          line += "  ";
          index++;
          state = { kind: "code" };
        } else {
          line += " ";
        }
        break;
      case "string": {
        const { quote } = state;
        // Go's backtick strings are raw: a backslash there is just a character.
        if (char === "\\" && !(language === "go" && quote === "`")) {
          line += "  ";
          if (next !== "\n") index++;
          break;
        }
        if (quote.length === 3 ? contents.startsWith(quote, index) : char === quote) {
          line += quote.length === 3 ? quote : char;
          index += quote.length - 1;
          state = { kind: "code" };
        } else {
          line += " ";
        }
        break;
      }
      case "code": {
        if (slashComments && char === "/" && next === "/") {
          state = { kind: "line-comment" };
          line += "  ";
          index++;
        } else if (slashComments && char === "/" && next === "*") {
          state = { kind: "block-comment" };
          line += "  ";
          index++;
        } else if (hashComments && char === "#") {
          state = { kind: "line-comment" };
          line += " ";
        } else if (
          language === "python" &&
          (contents.startsWith('"""', index) || contents.startsWith("'''", index))
        ) {
          const quote = contents.slice(index, index + 3);
          state = { kind: "string", quote };
          line += quote;
          index += 2;
        } else if (char === '"' || char === "`") {
          state = { kind: "string", quote: char };
          line += char;
        } else if (char === "'") {
          // Rust lifetimes and Swift/Kotlin generics use a lone quote; only a closed one is a string.
          if (
            language === "brace" &&
            !/^'(\\.|[^\\'\n]){1,4}'/.test(contents.slice(index, index + 8))
          ) {
            line += char;
          } else {
            state = { kind: "string", quote: char };
            line += char;
          }
        } else {
          line += char;
        }
        break;
      }
    }
  }
  out.push(line);
  return out;
}

/**
 * The last line (0-based) of the block a declaration on `startIndex` opens: its `{ ... }` body,
 * or the statement when it ends with `;` before any body.
 */
export function findBlockEnd(codeLines: ReadonlyArray<string>, startIndex: number): number {
  let parens = 0;
  let braces = 0;
  let opened = false;
  const limit = Math.min(codeLines.length, startIndex + 5000);
  for (let index = startIndex; index < limit; index++) {
    const text = codeLines[index] ?? "";
    for (const char of text) {
      if (char === "(" || char === "[") parens++;
      else if (char === ")" || char === "]") parens = Math.max(0, parens - 1);
      else if (parens === 0 && char === "{") {
        braces++;
        opened = true;
      } else if (parens === 0 && char === "}") {
        braces--;
        if (opened && braces <= 0) return index;
      } else if (parens === 0 && braces === 0 && !opened && char === ";") {
        return index;
      }
    }
    // An expression-bodied arrow or a one-line declaration without a body ends with its line.
    if (
      !opened &&
      parens === 0 &&
      index > startIndex &&
      /^\s*(export\s|const\s|let\s|function\s|class\s|$)/.test(codeLines[index + 1] ?? "")
    ) {
      return index;
    }
  }
  return startIndex;
}

function findIndentEnd(
  codeLines: ReadonlyArray<string>,
  startIndex: number,
  indent: number,
): number {
  let end = startIndex;
  let parens = 0;
  for (let index = startIndex; index < codeLines.length; index++) {
    const text = codeLines[index] ?? "";
    if (index > startIndex && parens === 0 && text.trim() !== "") {
      const lineIndent = text.length - text.trimStart().length;
      if (lineIndent <= indent) break;
    }
    for (const char of text) {
      if (char === "(" || char === "[" || char === "{") parens++;
      else if (char === ")" || char === "]" || char === "}") parens = Math.max(0, parens - 1);
    }
    if (text.trim() !== "") end = index;
  }
  return end;
}

const NOT_A_NAME = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "function",
  "else",
  "do",
  "try",
  "with",
  "new",
  "typeof",
  "await",
  "yield",
  "super",
  "this",
  "constructor",
  "synchronized",
  "using",
  "lock",
  "foreach",
  "sizeof",
  "elif",
  "guard",
  "when",
  "match",
  "loop",
  "unsafe",
  "defer",
  "go",
  "select",
]);

const SCRIPT_FUNCTION =
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/;
const SCRIPT_ARROW =
  /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:<[^>]*>\s*)?\([^)]*\)?[^=]*=>|[A-Za-z_$][\w$]*\s*=>|(?:React\.)?(?:memo|forwardRef|useCallback|useMemo|useEffectEvent|useStableCallback)\s*\()/;
const SCRIPT_CLASS =
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const SCRIPT_TYPE =
  /^\s*(?:export\s+)?(?:declare\s+)?(?:interface\s+([A-Za-z_$][\w$]*)|type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=|enum\s+([A-Za-z_$][\w$]*))/;
const SCRIPT_METHOD =
  /^\s+(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set|declare)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*$/;
const SCRIPT_IMPORT = [
  /^\s*import\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/,
  /^\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*(?:as\s+\w+\s*)?from\s+["']([^"']+)["']/,
  /\brequire\(\s*["']([^"']+)["']\s*\)/,
  /\bimport\(\s*["']([^"']+)["']\s*\)/,
];

const PYTHON_DEF = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/;
const PYTHON_CLASS = /^(\s*)class\s+([A-Za-z_]\w*)/;
const PYTHON_IMPORT = /^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/;
const PYTHON_FROM = /^\s*from\s+(\.*[\w.]*)\s+import\b/;

const GO_FUNC = /^func\s+(?:\(\s*\w*\s*\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)/;
const GO_TYPE = /^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(?:struct|interface)\b/;
const GO_IMPORT_LINE = /^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/;
const GO_IMPORT_BLOCK_ENTRY = /^\s*(?:[\w.]+\s+)?"([^"]+)"/;

const BRACE_TYPE =
  /\b(?:class|interface|struct|enum|trait|protocol|object|record|extension|impl(?:<[^>]*>)?)\s+([A-Za-z_]\w*)/;
const BRACE_KEYWORD_FUNCTION =
  /\b(?:fun|func|fn|def|function|sub)\s+(?:<[^>]*>\s*)?(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*[<(]/;
const BRACE_TYPED_FUNCTION =
  /^\s*(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|synchronized|native|inline|extern|const|unsafe|open|sealed|partial|default)\s+)*(?:[\w<>[\],.?*&:]+\s+)+([A-Za-z_]\w*)\s*\([^;]*$/;
const BRACE_IMPORT = [
  /^\s*import\s+(?:static\s+)?([\w.*]+)/,
  /^\s*use\s+([\w:]+)/,
  /^\s*#\s*(?:include|import)\s+["<]([^">]+)[">]/,
  /^\s*using\s+(?:static\s+)?([\w.]+)\s*;/,
  /^\s*(?:require|include)(?:_once)?\s*\(?\s*["']([^"']+)["']/,
  /^\s*@?import\s+["']([^"']+)["']/,
];

function firstMatch(patterns: ReadonlyArray<RegExp>, text: string): string | null {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1];
  }
  return null;
}

interface Container {
  readonly name: string;
  readonly endIndex: number;
}

function outlineScript(
  raw: ReadonlyArray<string>,
  code: ReadonlyArray<string>,
): Omit<FileOutline, "language" | "codeLines"> {
  const symbols: OutlineSymbol[] = [];
  const imports: OutlineImport[] = [];
  const containers: Container[] = [];
  for (let index = 0; index < code.length; index++) {
    const text = code[index] ?? "";
    // Import paths are strings, which the blanked copy no longer carries.
    const specifier = firstMatch(SCRIPT_IMPORT, raw[index] ?? "");
    if (specifier && /\b(import|export|require)\b/.test(text))
      imports.push({ specifier, line: index + 1 });
    while (containers.length > 0 && (containers.at(-1)?.endIndex ?? 0) < index) containers.pop();
    const container = containers.at(-1)?.name ?? null;

    const classMatch = SCRIPT_CLASS.exec(text);
    if (classMatch?.[1]) {
      const endIndex = findBlockEnd(code, index);
      symbols.push({
        name: classMatch[1],
        kind: "class",
        startLine: index + 1,
        endLine: endIndex + 1,
        container: null,
      });
      containers.push({ name: classMatch[1], endIndex });
      continue;
    }
    const typeMatch = SCRIPT_TYPE.exec(text);
    const typeName = typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3];
    if (typeName && container === null) {
      symbols.push({
        name: typeName,
        kind: "type",
        startLine: index + 1,
        endLine: findBlockEnd(code, index) + 1,
        container: null,
      });
      continue;
    }
    const functionName = SCRIPT_FUNCTION.exec(text)?.[1] ?? SCRIPT_ARROW.exec(text)?.[1];
    // Nested helpers inside a function body belong to it; only top-level and class members count.
    if (functionName && container === null) {
      const endIndex = findBlockEnd(code, index);
      symbols.push({
        name: functionName,
        kind: "function",
        startLine: index + 1,
        endLine: endIndex + 1,
        container: null,
      });
      containers.push({ name: `${functionName}()`, endIndex });
      continue;
    }
    if (container !== null && !container.endsWith("()")) {
      const methodName = SCRIPT_METHOD.exec(text)?.[1];
      if (methodName && !NOT_A_NAME.has(methodName)) {
        const endIndex = findBlockEnd(code, index);
        symbols.push({
          name: methodName,
          kind: "method",
          startLine: index + 1,
          endLine: endIndex + 1,
          container,
        });
        containers.push({ name: `${container}.${methodName}()`, endIndex });
      }
    }
  }
  return { symbols, imports };
}

function outlinePython(
  raw: ReadonlyArray<string>,
  code: ReadonlyArray<string>,
): Omit<FileOutline, "language" | "codeLines"> {
  const symbols: OutlineSymbol[] = [];
  const imports: OutlineImport[] = [];
  const classes: Array<{ name: string; indent: number; endIndex: number }> = [];
  for (let index = 0; index < code.length; index++) {
    const text = code[index] ?? "";
    const fromMatch = PYTHON_FROM.exec(raw[index] ?? "");
    if (fromMatch?.[1]) imports.push({ specifier: fromMatch[1], line: index + 1 });
    else {
      const importMatch = PYTHON_IMPORT.exec(text);
      for (const specifier of importMatch?.[1]?.split(",") ?? []) {
        const name = specifier.trim().split(/\s+/)[0];
        if (name) imports.push({ specifier: name, line: index + 1 });
      }
    }
    while (classes.length > 0 && (classes.at(-1)?.endIndex ?? 0) < index) classes.pop();
    const classMatch = PYTHON_CLASS.exec(text);
    if (classMatch?.[2] !== undefined) {
      const indent = classMatch[1]?.length ?? 0;
      const endIndex = findIndentEnd(code, index, indent);
      symbols.push({
        name: classMatch[2],
        kind: "class",
        startLine: index + 1,
        endLine: endIndex + 1,
        container: null,
      });
      classes.push({ name: classMatch[2], indent, endIndex });
      continue;
    }
    const defMatch = PYTHON_DEF.exec(text);
    if (defMatch?.[2] !== undefined) {
      const indent = defMatch[1]?.length ?? 0;
      const owner = classes.at(-1);
      const isMethod = owner !== undefined && indent > owner.indent;
      // Functions nested in other functions are part of their parent.
      if (indent > 0 && !isMethod) continue;
      if (isMethod && indent > owner.indent + 8) continue;
      symbols.push({
        name: defMatch[2],
        kind: isMethod ? "method" : "function",
        startLine: index + 1,
        endLine: findIndentEnd(code, index, indent) + 1,
        container: isMethod ? owner.name : null,
      });
    }
  }
  return { symbols, imports };
}

function outlineGo(
  raw: ReadonlyArray<string>,
  code: ReadonlyArray<string>,
): Omit<FileOutline, "language" | "codeLines"> {
  const symbols: OutlineSymbol[] = [];
  const imports: OutlineImport[] = [];
  let inImportBlock = false;
  for (let index = 0; index < code.length; index++) {
    const text = code[index] ?? "";
    const rawText = raw[index] ?? "";
    if (inImportBlock) {
      if (/^\s*\)/.test(text)) inImportBlock = false;
      else {
        const entry = GO_IMPORT_BLOCK_ENTRY.exec(rawText)?.[1];
        if (entry) imports.push({ specifier: entry, line: index + 1 });
      }
      continue;
    }
    if (/^\s*import\s*\(/.test(text)) {
      inImportBlock = true;
      continue;
    }
    const single = GO_IMPORT_LINE.exec(rawText)?.[1];
    if (single) imports.push({ specifier: single, line: index + 1 });
    const funcMatch = GO_FUNC.exec(text);
    if (funcMatch?.[2]) {
      symbols.push({
        name: funcMatch[2],
        kind: funcMatch[1] ? "method" : "function",
        startLine: index + 1,
        endLine: findBlockEnd(code, index) + 1,
        container: funcMatch[1] ?? null,
      });
      continue;
    }
    const typeMatch = GO_TYPE.exec(text);
    if (typeMatch?.[1]) {
      symbols.push({
        name: typeMatch[1],
        kind: "type",
        startLine: index + 1,
        endLine: findBlockEnd(code, index) + 1,
        container: null,
      });
    }
  }
  return { symbols, imports };
}

function outlineBrace(
  raw: ReadonlyArray<string>,
  code: ReadonlyArray<string>,
): Omit<FileOutline, "language" | "codeLines"> {
  const symbols: OutlineSymbol[] = [];
  const imports: OutlineImport[] = [];
  const containers: Container[] = [];
  for (let index = 0; index < code.length; index++) {
    const text = code[index] ?? "";
    const specifier = firstMatch(BRACE_IMPORT, raw[index] ?? "");
    if (specifier) {
      imports.push({ specifier, line: index + 1 });
      continue;
    }
    while (containers.length > 0 && (containers.at(-1)?.endIndex ?? 0) < index) containers.pop();
    const owner = containers.at(-1);
    const insideFunction = owner?.name.endsWith("()") ?? false;
    if (insideFunction) continue;

    const typeMatch = BRACE_TYPE.exec(text);
    if (typeMatch?.[1] && !/^\s*(return|new)\b/.test(text)) {
      const endIndex = findBlockEnd(code, index);
      symbols.push({
        name: typeMatch[1],
        kind: "class",
        startLine: index + 1,
        endLine: endIndex + 1,
        container: owner?.name ?? null,
      });
      containers.push({ name: typeMatch[1], endIndex });
      continue;
    }
    const functionName =
      BRACE_KEYWORD_FUNCTION.exec(text)?.[1] ?? BRACE_TYPED_FUNCTION.exec(text)?.[1];
    if (
      functionName &&
      !NOT_A_NAME.has(functionName) &&
      !/^\s*(return|throw|else|new|case)\b/.test(text) &&
      !/[=!<>]=|[^=!<>]=[^=>]/.test(text.split("(")[0] ?? "")
    ) {
      const endIndex = findBlockEnd(code, index);
      symbols.push({
        name: functionName,
        kind: owner ? "method" : "function",
        startLine: index + 1,
        endLine: endIndex + 1,
        container: owner?.name ?? null,
      });
      containers.push({ name: `${functionName}()`, endIndex });
    }
  }
  return { symbols, imports };
}

export function outlineFile(path: string, contents: string): FileOutline | null {
  const language = outlineLanguage(path);
  if (language === null) return null;
  const codeLines = blankStringsAndComments(contents, language);
  const raw = contents.split(/\r?\n/);
  const outline =
    language === "script"
      ? outlineScript(raw, codeLines)
      : language === "python"
        ? outlinePython(raw, codeLines)
        : language === "go"
          ? outlineGo(raw, codeLines)
          : outlineBrace(raw, codeLines);
  return { language, codeLines, ...outline };
}
