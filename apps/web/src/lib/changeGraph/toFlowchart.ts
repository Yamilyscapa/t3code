import type { ChangeGraph, ChangedFileStatus, GraphEdge, GraphSymbol } from "./buildChangeGraph";

export type ChangeGraphLevel = "domains" | "files" | "functions";

export interface FlowchartOptions {
  readonly level: ChangeGraphLevel;
  /** Also draw modules outside the diff: unchanged files and packages it imports. */
  readonly showDependencies: boolean;
  /** Nodes past this many are left out, keeping the changed and best connected ones. */
  readonly maxNodes?: number;
}

export interface Flowchart {
  /** Mermaid flowchart text; empty when there is nothing to draw. */
  readonly source: string;
  readonly nodeCount: number;
  readonly omittedNodeCount: number;
}

const DEFAULT_MAX_NODES = 120;

// Strokes only, so fills keep following the app's light or dark theme.
const CLASS_DEFS = [
  "classDef changed stroke:#d97757,stroke-width:2px",
  "classDef added stroke:#3f9a5b,stroke-width:2px",
  "classDef deleted stroke:#d14d41,stroke-width:2px,stroke-dasharray:5 3",
  "classDef context stroke-dasharray:4 3",
  "classDef external stroke-dasharray:2 3",
];

function label(text: string): string {
  return `"${text
    .replaceAll("&", "#amp;")
    .replaceAll('"', "#quot;")
    .replaceAll("<", "#lt;")
    .replaceAll(">", "#gt;")
    .replaceAll("\n", "<br/>")}"`;
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function statusClass(status: ChangedFileStatus): string {
  return status === "added" ? "added" : status === "deleted" ? "deleted" : "changed";
}

function churn(additions: number, deletions: number): string {
  const parts = [];
  if (additions > 0) parts.push(`+${additions}`);
  if (deletions > 0) parts.push(`−${deletions}`);
  return parts.join(" ");
}

function symbolLabel(symbol: GraphSymbol): string {
  const name = symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name;
  return symbol.kind === "function" || symbol.kind === "method" ? `${name}()` : name;
}

interface DraftNode {
  readonly key: string;
  readonly text: string;
  readonly className: string;
  readonly group: string | null;
  readonly shape: "box" | "round" | "stadium";
  /** Kept first when the drawing is too large. */
  readonly priority: number;
}

interface DraftEdge {
  readonly from: string;
  readonly to: string;
  imports: number;
  calls: number;
  uses: number;
}

class Draft {
  readonly nodes = new Map<string, DraftNode>();
  readonly edges = new Map<string, DraftEdge>();

  node(node: DraftNode) {
    const existing = this.nodes.get(node.key);
    if (!existing || existing.priority < node.priority) this.nodes.set(node.key, node);
  }

  edge(from: string, to: string, kind: GraphEdge["kind"]) {
    if (from === to) return;
    const key = `${from}\u0000${to}`;
    const edge = this.edges.get(key) ?? { from, to, imports: 0, calls: 0, uses: 0 };
    if (kind === "imports") edge.imports++;
    else if (kind === "calls") edge.calls++;
    else edge.uses++;
    this.edges.set(key, edge);
  }

  render(direction: "LR" | "TB", maxNodes: number, countEdgeLabels: boolean): Flowchart {
    const degree = new Map<string, number>();
    for (const edge of this.edges.values()) {
      degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
      degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
    }
    const ranked = [...this.nodes.values()].toSorted(
      (left, right) =>
        right.priority - left.priority ||
        (degree.get(right.key) ?? 0) - (degree.get(left.key) ?? 0) ||
        left.text.localeCompare(right.text),
    );
    const kept = ranked.slice(0, maxNodes);
    if (kept.length === 0) return { source: "", nodeCount: 0, omittedNodeCount: 0 };
    const ids = new Map(kept.map((node, index) => [node.key, `n${index}`]));
    const lines = [`flowchart ${direction}`];
    const groups = new Map<string | null, DraftNode[]>();
    for (const node of kept) groups.set(node.group, [...(groups.get(node.group) ?? []), node]);
    let groupIndex = 0;
    for (const [group, members] of [...groups].toSorted(([left], [right]) =>
      (left ?? "￿").localeCompare(right ?? "￿"),
    )) {
      const indent = group === null ? "  " : "    ";
      if (group !== null) lines.push(`  subgraph g${groupIndex++}[${label(group)}]`);
      for (const node of members) {
        const id = ids.get(node.key) ?? "";
        const text = label(node.text);
        const shaped =
          node.shape === "stadium"
            ? `([${text}])`
            : node.shape === "round"
              ? `(${text})`
              : `[${text}]`;
        lines.push(`${indent}${id}${shaped}:::${node.className}`);
      }
      if (group !== null) lines.push("  end");
    }
    for (const edge of this.edges.values()) {
      const from = ids.get(edge.from);
      const to = ids.get(edge.to);
      if (!from || !to) continue;
      const parts: string[] = [];
      if (edge.imports > 0)
        parts.push(countEdgeLabels && edge.imports > 1 ? `${edge.imports} imports` : "imports");
      if (edge.calls > 0)
        parts.push(countEdgeLabels || edge.calls > 1 ? `${edge.calls} calls` : "calls");
      if (edge.uses > 0 && edge.calls === 0)
        parts.push(countEdgeLabels || edge.uses > 1 ? `${edge.uses} uses` : "uses");
      const arrow = edge.imports > 0 || edge.calls > 0 ? "-->" : "-.->";
      lines.push(`  ${from} ${arrow}|${label(parts.join(" · "))}| ${to}`);
    }
    lines.push(...CLASS_DEFS.map((definition) => `  ${definition}`));
    return {
      source: lines.join("\n"),
      nodeCount: kept.length,
      omittedNodeCount: ranked.length - kept.length,
    };
  }
}

function domainsChart(graph: ChangeGraph, options: FlowchartOptions, maxNodes: number): Flowchart {
  const draft = new Draft();
  const fileDomain = new Map(graph.files.map((file) => [file.path, file.domain]));
  const totals = new Map<string, { files: number; additions: number; deletions: number }>();
  for (const file of graph.files) {
    const total = totals.get(file.domain) ?? { files: 0, additions: 0, deletions: 0 };
    total.files++;
    total.additions += file.additions;
    total.deletions += file.deletions;
    totals.set(file.domain, total);
  }
  for (const [domain, total] of totals) {
    const stats = [
      `${total.files} ${total.files === 1 ? "file" : "files"}`,
      churn(total.additions, total.deletions),
    ]
      .filter(Boolean)
      .join(" · ");
    draft.node({
      key: `domain:${domain}`,
      text: `${domain}\n${stats}`,
      className: "changed",
      group: null,
      shape: "box",
      priority: 3,
    });
  }
  const moduleById = new Map(graph.modules.map((module) => [module.id, module]));
  for (const edge of graph.importEdges) {
    const fromDomain = fileDomain.get(edge.from);
    if (!fromDomain) continue;
    const toFileDomain = fileDomain.get(edge.to);
    if (toFileDomain) {
      draft.edge(`domain:${fromDomain}`, `domain:${toFileDomain}`, "imports");
      continue;
    }
    const module = moduleById.get(edge.to);
    if (!module || !options.showDependencies) continue;
    const key = module.external ? `external:${module.label}` : `domain:${module.domain}`;
    draft.node(
      module.external
        ? {
            key,
            text: module.label,
            className: "external",
            group: "External",
            shape: "stadium",
            priority: 0,
          }
        : {
            key,
            text: module.domain,
            className: "context",
            group: null,
            shape: "box",
            priority: 1,
          },
    );
    draft.edge(`domain:${fromDomain}`, key, "imports");
  }
  const symbolPath = new Map(graph.symbols.map((symbol) => [symbol.id, symbol.path]));
  for (const edge of graph.symbolEdges) {
    const from = fileDomain.get(symbolPath.get(edge.from) ?? "");
    const to = fileDomain.get(symbolPath.get(edge.to) ?? "");
    if (from && to) draft.edge(`domain:${from}`, `domain:${to}`, edge.kind);
  }
  return draft.render("LR", maxNodes, true);
}

function filesChart(graph: ChangeGraph, options: FlowchartOptions, maxNodes: number): Flowchart {
  const draft = new Draft();
  for (const file of graph.files) {
    const stats = churn(file.additions, file.deletions);
    draft.node({
      key: `file:${file.path}`,
      text: stats ? `${fileName(file.path)}\n${stats}` : fileName(file.path),
      className: statusClass(file.status),
      group: file.domain,
      shape: "box",
      priority: 3,
    });
  }
  const moduleById = new Map(graph.modules.map((module) => [module.id, module]));
  for (const edge of graph.importEdges) {
    if (edge.to.includes(":")) {
      const module = moduleById.get(edge.to);
      if (!module || !options.showDependencies) continue;
      draft.node(
        module.external
          ? {
              key: module.id,
              text: module.label,
              className: "external",
              group: "External",
              shape: "stadium",
              priority: 0,
            }
          : {
              key: module.id,
              text: fileName(module.label),
              className: "context",
              group: module.domain,
              shape: "round",
              priority: 1,
            },
      );
      draft.edge(`file:${edge.from}`, module.id, "imports");
    } else {
      draft.edge(`file:${edge.from}`, `file:${edge.to}`, "imports");
    }
  }
  const symbolPath = new Map(graph.symbols.map((symbol) => [symbol.id, symbol.path]));
  for (const edge of graph.symbolEdges) {
    const from = symbolPath.get(edge.from);
    const to = symbolPath.get(edge.to);
    if (from && to && from !== to) draft.edge(`file:${from}`, `file:${to}`, edge.kind);
  }
  return draft.render("LR", maxNodes, false);
}

function functionsChart(graph: ChangeGraph, maxNodes: number): Flowchart {
  const draft = new Draft();
  // Unchanged code joins the drawing through calls; type references alone would crowd it.
  const connected = new Set(
    graph.symbolEdges.flatMap((edge) => (edge.kind === "calls" ? [edge.from, edge.to] : [])),
  );
  const fileStatus = new Map(graph.files.map((file) => [file.path, file.status]));
  for (const symbol of graph.symbols) {
    if (!symbol.changed && !connected.has(symbol.id)) continue;
    // A class is drawn only when the change is in its own lines, not just in its methods.
    if (symbol.kind === "class" && !connected.has(symbol.id)) {
      const changedMember = graph.symbols.some(
        (member) =>
          member.path === symbol.path && member.container === symbol.name && member.changed,
      );
      if (changedMember) continue;
    }
    draft.node({
      key: symbol.id,
      text: symbolLabel(symbol),
      className: symbol.changed
        ? statusClass(fileStatus.get(symbol.path) ?? "modified")
        : "context",
      group: symbol.path,
      shape: symbol.kind === "function" || symbol.kind === "method" ? "round" : "box",
      priority: symbol.changed ? 3 : 1,
    });
  }
  for (const edge of graph.symbolEdges) {
    if (draft.nodes.has(edge.from) && draft.nodes.has(edge.to))
      draft.edge(edge.from, edge.to, edge.kind);
  }
  return draft.render("LR", maxNodes, false);
}

export function changeGraphFlowchart(graph: ChangeGraph, options: FlowchartOptions): Flowchart {
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  switch (options.level) {
    case "domains":
      return domainsChart(graph, options, maxNodes);
    case "files":
      return filesChart(graph, options, maxNodes);
    case "functions":
      return functionsChart(graph, maxNodes);
  }
}
