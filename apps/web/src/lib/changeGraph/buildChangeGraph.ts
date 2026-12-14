import { outlineFile, type FileOutline, type OutlineLanguage, type SymbolKind } from "./outline";

export type ChangedFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface ChangedFileInput {
  /** Repository-relative path with `/` separators. */
  readonly path: string;
  readonly status: ChangedFileStatus;
  /** New-side line ranges (1-based, inclusive) the diff added or changed; null when unknown. */
  readonly changedLines: ReadonlyArray<readonly [number, number]> | null;
  readonly additions: number;
  readonly deletions: number;
  /** The file's current contents; null for deleted, binary or unreadable files. */
  readonly contents: string | null;
}

export interface GraphFile {
  readonly path: string;
  readonly domain: string;
  readonly status: ChangedFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly language: OutlineLanguage | null;
}

export interface GraphSymbol {
  readonly id: string;
  readonly name: string;
  readonly kind: SymbolKind;
  readonly container: string | null;
  readonly path: string;
  readonly startLine: number;
  /** The diff touched this symbol's lines. */
  readonly changed: boolean;
}

/** A module the changed files import that is not itself in the diff. */
export interface GraphModule {
  readonly id: string;
  readonly label: string;
  /** Internal modules live in this repository; external ones are packages or the standard library. */
  readonly external: boolean;
  readonly domain: string;
}

export interface GraphEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: "imports" | "calls" | "uses";
}

export interface ChangeGraph {
  readonly files: ReadonlyArray<GraphFile>;
  readonly symbols: ReadonlyArray<GraphSymbol>;
  readonly modules: ReadonlyArray<GraphModule>;
  /** File to file, or file to module. */
  readonly importEdges: ReadonlyArray<GraphEdge>;
  /** Symbol to symbol, where at least one end was changed. */
  readonly symbolEdges: ReadonlyArray<GraphEdge>;
}

const MONOREPO_ROOTS = new Set([
  "apps",
  "packages",
  "libs",
  "services",
  "modules",
  "crates",
  "plugins",
  "tools",
  "extensions",
]);
const SOURCE_ROOTS = new Set(["src", "lib", "app", "source", "sources", "internal", "pkg", "cmd"]);
const JVM_ROOT = /^src\/(main|test)\/(java|kotlin|scala|groovy)\//;
const REVERSE_DOMAIN_TLDS = new Set([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "co",
  "edu",
  "gov",
  "me",
  "app",
]);

/** A readable grouping for a path: its workspace package and the first folder inside it. */
export function domainOf(path: string): string {
  let segments = path.split("/").slice(0, -1);
  const jvm = JVM_ROOT.exec(segments.join("/") + "/");
  if (jvm) {
    segments = segments.slice(3);
    if (segments[0] && REVERSE_DOMAIN_TLDS.has(segments[0])) segments = segments.slice(2);
  }
  if (segments.length === 0) return "(root)";
  const parts: string[] = [];
  if (MONOREPO_ROOTS.has(segments[0] ?? "") && segments.length > 1) {
    parts.push(segments[1] ?? "");
    segments = segments.slice(2);
  }
  if (SOURCE_ROOTS.has(segments[0] ?? "")) {
    // `internal/auth` and `cmd/server` read better whole; `src` alone says nothing.
    if (
      (segments[0] === "internal" || segments[0] === "cmd" || segments[0] === "pkg") &&
      segments.length > 1
    ) {
      parts.push(`${segments[0]}/${segments[1]}`);
      return parts.join(" › ");
    }
    if (segments.length > 1 || parts.length > 0) segments = segments.slice(1);
  }
  if (segments[0]) parts.push(segments[0]);
  return parts.length > 0 ? parts.join(" › ") : "(root)";
}

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

function normalizePath(path: string): string {
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  return out.join("/");
}

function stripExtension(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash ? path.slice(0, dot) : path;
}

const SCRIPT_RESOLVE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
];

type Resolution =
  | { readonly kind: "file"; readonly paths: ReadonlyArray<string> }
  | { readonly kind: "internal"; readonly label: string }
  | { readonly kind: "external"; readonly label: string };

interface PathIndex {
  readonly paths: ReadonlySet<string>;
  /** Paths without extensions, mapped to the real paths. */
  readonly byStem: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly byDir: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly topDirs: ReadonlySet<string>;
}

function indexPaths(paths: ReadonlyArray<string>): PathIndex {
  const byStem = new Map<string, string[]>();
  const byDir = new Map<string, string[]>();
  const topDirs = new Set<string>();
  for (const path of paths) {
    const stem = stripExtension(path);
    byStem.set(stem, [...(byStem.get(stem) ?? []), path]);
    const dir = dirname(path);
    byDir.set(dir, [...(byDir.get(dir) ?? []), path]);
    const top = path.split("/")[0];
    if (top && path.includes("/")) topDirs.add(top);
  }
  return { paths: new Set(paths), byStem, byDir, topDirs };
}

function findByStem(index: PathIndex, stem: string): ReadonlyArray<string> {
  return (
    index.byStem.get(stem) ??
    index.byStem.get(`${stem}/index`) ??
    index.byStem.get(`${stem}/__init__`) ??
    index.byStem.get(`${stem}/mod`) ??
    []
  );
}

function findBySuffix(index: PathIndex, suffix: string): ReadonlyArray<string> {
  const matches: string[] = [];
  for (const [stem, paths] of index.byStem) {
    if (stem === suffix || stem.endsWith(`/${suffix}`) || stem.endsWith(`/${suffix}/index`)) {
      matches.push(...paths);
    }
  }
  return matches;
}

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

function resolveScriptImport(from: string, specifier: string, index: PathIndex): Resolution {
  if (specifier.startsWith(".")) {
    const target = normalizePath(`${dirname(from)}/${specifier}`);
    const stem = SCRIPT_RESOLVE_EXTENSIONS.some((extension) => target.endsWith(extension))
      ? stripExtension(target)
      : target;
    const found = findByStem(index, stem);
    return found.length > 0 ? { kind: "file", paths: found } : { kind: "internal", label: stem };
  }
  // Path aliases such as `~/lib/x` or `@/lib/x` point into the importing package's source.
  const alias = /^(?:~|@|#)\/(.+)$/.exec(specifier)?.[1];
  if (alias) {
    // Anchor the alias at the importing package's source folder when it has one.
    const sourceRoot = /^(.*?\/)?src\//.exec(from)?.[0] ?? "";
    const stem = stripExtension(alias);
    const found = sourceRoot ? findByStem(index, `${sourceRoot}${stem}`) : [];
    const matches = found.length > 0 ? found : findBySuffix(index, stem);
    return matches.length > 0
      ? { kind: "file", paths: matches }
      : { kind: "internal", label: `${sourceRoot}${stem}` };
  }
  if (specifier.startsWith("node:")) return { kind: "external", label: specifier };
  // A workspace package can sit in the diff too, such as `@acme/shared/x` in `packages/shared/src/x.ts`.
  const name = packageName(specifier);
  const bareName = name.split("/").pop() ?? name;
  const rest = specifier.slice(name.length + 1);
  for (const candidate of rest
    ? [`${bareName}/src/${rest}`, `${bareName}/${rest}`]
    : [`${bareName}/src/index`]) {
    const found = findBySuffix(index, stripExtension(candidate));
    if (found.length > 0) return { kind: "file", paths: found };
  }
  return { kind: "external", label: name };
}

function resolvePythonImport(from: string, specifier: string, index: PathIndex): Resolution {
  const dots = /^\.*/.exec(specifier)?.[0].length ?? 0;
  const modulePath = specifier.slice(dots).replaceAll(".", "/");
  if (dots > 0) {
    let base = dirname(from);
    for (let level = 1; level < dots; level++) base = dirname(base);
    const stem = normalizePath(`${base}/${modulePath}`);
    const found = findByStem(index, stem);
    return found.length > 0
      ? { kind: "file", paths: found }
      : { kind: "internal", label: specifier };
  }
  const found = findBySuffix(index, modulePath);
  if (found.length > 0) return { kind: "file", paths: found };
  const top = modulePath.split("/")[0] ?? modulePath;
  return index.topDirs.has(top)
    ? { kind: "internal", label: specifier }
    : { kind: "external", label: top };
}

function resolveGoImport(specifier: string, index: PathIndex): Resolution {
  for (const [dir, paths] of index.byDir) {
    if (dir !== "" && (specifier === dir || specifier.endsWith(`/${dir}`))) {
      return { kind: "file", paths };
    }
  }
  const first = specifier.split("/")[0] ?? specifier;
  if (!first.includes(".")) return { kind: "external", label: "std" };
  return { kind: "external", label: specifier.split("/").slice(0, 3).join("/") };
}

function resolveBraceImport(from: string, specifier: string, index: PathIndex): Resolution {
  if (specifier.includes("/") || /\.(h|hpp|hh)$/.test(specifier)) {
    const relative = findByStem(
      index,
      stripExtension(normalizePath(`${dirname(from)}/${specifier}`)),
    );
    if (relative.length > 0) return { kind: "file", paths: relative };
  }
  const separator = specifier.includes("::") ? "::" : specifier.includes("/") ? "/" : ".";
  const parts = specifier
    .replace(/\.\*$/, "")
    .split(separator)
    .filter((part) => part !== "crate" && part !== "self" && part !== "super");
  const asPath = parts.join("/");
  const found = findBySuffix(index, stripExtension(asPath));
  if (found.length > 0) return { kind: "file", paths: found };
  // `com.acme.billing.Invoice` names a class; its package folder may hold changed files.
  const packageDir = parts.slice(0, -1).join("/");
  for (const [dir, paths] of index.byDir) {
    if (packageDir !== "" && dir.endsWith(packageDir)) return { kind: "file", paths };
  }
  return { kind: "external", label: parts.slice(0, Math.min(2, parts.length)).join(separator) };
}

function resolveImport(
  from: string,
  language: OutlineLanguage,
  specifier: string,
  index: PathIndex,
): Resolution {
  switch (language) {
    case "script":
      return resolveScriptImport(from, specifier, index);
    case "python":
      return resolvePythonImport(from, specifier, index);
    case "go":
      return resolveGoImport(specifier, index);
    case "brace":
      return resolveBraceImport(from, specifier, index);
  }
}

function overlaps(
  start: number,
  end: number,
  ranges: ReadonlyArray<readonly [number, number]>,
): boolean {
  return ranges.some(([from, to]) => from <= end && to >= start);
}

// Member calls with these names are almost always on built-in values, not on the changed code.
const COMMON_MEMBER_NAMES = new Set([
  "map",
  "filter",
  "reduce",
  "forEach",
  "find",
  "some",
  "every",
  "push",
  "pop",
  "shift",
  "slice",
  "splice",
  "join",
  "split",
  "includes",
  "indexOf",
  "get",
  "set",
  "has",
  "delete",
  "add",
  "clear",
  "then",
  "catch",
  "finally",
  "toString",
  "valueOf",
  "keys",
  "values",
  "entries",
  "length",
  "apply",
  "call",
  "bind",
  "replace",
  "trim",
  "match",
  "test",
  "exec",
  "append",
  "extend",
  "update",
  "items",
  "format",
  "close",
  "open",
  "read",
  "write",
  "send",
  "emit",
  "on",
  "off",
  "run",
  "start",
  "stop",
  "init",
  "load",
  "save",
  "next",
  "parse",
  "stringify",
  "log",
  "error",
  "warn",
  "info",
  "debug",
]);

interface AnalyzedFile {
  readonly input: ChangedFileInput;
  readonly outline: FileOutline | null;
  readonly symbols: ReadonlyArray<GraphSymbol>;
  /** Files this one imports, from the diff. */
  readonly importedPaths: ReadonlySet<string>;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

export function buildChangeGraph(inputs: ReadonlyArray<ChangedFileInput>): ChangeGraph {
  const index = indexPaths(inputs.map((input) => input.path));
  const modules = new Map<string, GraphModule>();
  const importEdges: GraphEdge[] = [];
  const importEdgeKeys = new Set<string>();
  const analyzed: AnalyzedFile[] = inputs.map((input) => {
    const outline = input.contents === null ? null : outlineFile(input.path, input.contents);
    const ranges = input.changedLines;
    const wholeFileChanged = input.status === "added" || ranges === null;
    const symbols = (outline?.symbols ?? []).map((symbol): GraphSymbol => {
      const qualified = symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name;
      return {
        id: `${input.path}#${qualified}@${symbol.startLine}`,
        name: symbol.name,
        kind: symbol.kind,
        container: symbol.container,
        path: input.path,
        startLine: symbol.startLine,
        changed: wholeFileChanged || overlaps(symbol.startLine, symbol.endLine, ranges ?? []),
      };
    });
    const importedPaths = new Set<string>();
    for (const entry of outline?.imports ?? []) {
      const resolution = resolveImport(
        input.path,
        outline?.language ?? "script",
        entry.specifier,
        index,
      );
      const targets =
        resolution.kind === "file"
          ? resolution.paths.filter((path) => path !== input.path)
          : [`${resolution.kind}:${resolution.label}`];
      if (resolution.kind === "file") for (const path of targets) importedPaths.add(path);
      else if (!modules.has(targets[0] ?? "")) {
        modules.set(targets[0] ?? "", {
          id: targets[0] ?? "",
          label: resolution.label,
          external: resolution.kind === "external",
          domain: resolution.kind === "external" ? "External" : domainOf(resolution.label),
        });
      }
      for (const target of targets) {
        const key = `${input.path}->${target}`;
        if (importEdgeKeys.has(key)) continue;
        importEdgeKeys.add(key);
        importEdges.push({ from: input.path, to: target, kind: "imports" });
      }
    }
    return { input, outline, symbols, importedPaths };
  });

  const byPath = new Map(analyzed.map((file) => [file.input.path, file]));
  const topLevelByName = new Map<string, GraphSymbol[]>();
  const membersByName = new Map<string, GraphSymbol[]>();
  for (const file of analyzed) {
    for (const symbol of file.symbols) {
      const table = symbol.kind === "method" ? membersByName : topLevelByName;
      table.set(symbol.name, [...(table.get(symbol.name) ?? []), symbol]);
    }
  }

  const symbolEdges: GraphEdge[] = [];
  const symbolEdgeKeys = new Set<string>();
  const addSymbolEdge = (from: GraphSymbol, to: GraphSymbol, kind: GraphEdge["kind"]) => {
    if (from.id === to.id || (!from.changed && !to.changed)) return;
    const key = `${from.id}->${to.id}`;
    if (symbolEdgeKeys.has(key)) return;
    symbolEdgeKeys.add(key);
    symbolEdges.push({ from: from.id, to: to.id, kind });
  };

  for (const file of analyzed) {
    const { outline } = file;
    if (!outline) continue;
    // Go and JVM packages share names across a folder without imports.
    const samePackage =
      outline.language === "go" || outline.language === "brace"
        ? new Set(index.byDir.get(dirname(file.input.path)) ?? [])
        : new Set<string>();
    const visible = (candidate: GraphSymbol) =>
      candidate.path === file.input.path ||
      file.importedPaths.has(candidate.path) ||
      samePackage.has(candidate.path);
    const outlineSymbols = outline.symbols;
    for (const [position, symbol] of file.symbols.entries()) {
      // A class's body is its methods, which are scanned on their own.
      if (symbol.kind === "type" || symbol.kind === "class") continue;
      const source = outlineSymbols[position];
      if (!source) continue;
      // Skip the declaration line's own name so a function does not call itself.
      for (let line = source.startLine; line <= source.endLine; line++) {
        const text = outline.codeLines[line - 1] ?? "";
        for (const match of text.matchAll(IDENTIFIER)) {
          const name = match[0];
          const at = match.index;
          if (line === source.startLine && name === symbol.name) continue;
          const before = text.slice(Math.max(0, at - 6), at);
          const after = text.slice(at + name.length);
          const invoked = /^\s*(?:<[^<>()]*>)?\s*\(/.test(after) || /<\s*$/.test(before);
          const isMember = /\.\s*$/.test(before);
          if (isMember) {
            if (!invoked || COMMON_MEMBER_NAMES.has(name) || name.length < 3) continue;
            const selfCall = /(?:this|self)\s*\.\s*$/.test(text.slice(Math.max(0, at - 8), at));
            const candidates = (membersByName.get(name) ?? []).filter(
              (candidate) =>
                !selfCall ||
                (candidate.path === symbol.path && candidate.container === symbol.container),
            );
            // A method name shared by several classes is too ambiguous to draw.
            const target = candidates.length === 1 ? candidates[0] : undefined;
            if (target) addSymbolEdge(symbol, target, "calls");
            continue;
          }
          const candidates = (topLevelByName.get(name) ?? []).filter(visible);
          const target =
            candidates.find((candidate) => candidate.path === symbol.path) ?? candidates[0];
          if (!target) continue;
          addSymbolEdge(symbol, target, invoked ? "calls" : "uses");
        }
      }
    }
  }

  return {
    files: analyzed.map(({ input, outline }) => ({
      path: input.path,
      domain: domainOf(input.path),
      status: input.status,
      additions: input.additions,
      deletions: input.deletions,
      language: outline?.language ?? null,
    })),
    symbols: analyzed.flatMap((file) => file.symbols),
    modules: [...modules.values()],
    importEdges: importEdges.filter((edge) => byPath.has(edge.from)),
    symbolEdges,
  };
}
