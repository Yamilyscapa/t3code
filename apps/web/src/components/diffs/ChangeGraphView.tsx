import type { FileDiffMetadata } from "@pierre/diffs";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { Suspense, useEffect, useEffectEvent, useState } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import {
  buildChangeGraph,
  type ChangeGraph,
  type ChangedFileInput,
  type ChangedFileStatus,
  type GraphSymbol,
} from "~/lib/changeGraph/buildChangeGraph";
import { outlineLanguage } from "~/lib/changeGraph/outline";
import { changeGraphFlowchart } from "~/lib/changeGraph/toFlowchart";
import { resolveFileDiffPath } from "~/lib/diffRendering";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";

import { MermaidDiagram } from "../chat/MermaidDiagram";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

export interface ChangeGraphReadTarget {
  readonly cwd: string;
  readonly relativePath: string;
}

const LEVEL_STORAGE_KEY = "t3code.diffGraphLevel";
const DEPENDENCIES_STORAGE_KEY = "t3code.diffGraphShowDependencies";
const LevelSchema = Schema.Literals(["domains", "files", "functions"]);
const MAX_READ_FILES = 200;
const READ_CONCURRENCY = 6;

function fileStatus(fileDiff: FileDiffMetadata): ChangedFileStatus {
  switch (fileDiff.type) {
    case "new":
      return "added";
    case "deleted":
      return "deleted";
    case "rename-pure":
    case "rename-changed":
      return "renamed";
    default:
      return "modified";
  }
}

/** New-side lines each hunk added; a pure deletion marks the lines around it. */
function changedLineRanges(fileDiff: FileDiffMetadata): Array<[number, number]> | null {
  if (fileDiff.hunks.length === 0) return null;
  const ranges: Array<[number, number]> = [];
  for (const hunk of fileDiff.hunks) {
    let line = hunk.additionStart;
    for (const block of hunk.hunkContent) {
      if (block.type === "context") {
        line += block.lines;
        continue;
      }
      if (block.additions > 0) ranges.push([line, line + block.additions - 1]);
      else ranges.push([Math.max(1, line - 1), line]);
      line += block.additions;
    }
  }
  return ranges;
}

async function mapConcurrent<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      if (item !== undefined) results[index] = await run(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function loadInputs(
  files: ReadonlyArray<FileDiffMetadata>,
  environmentId: EnvironmentId,
  resolveReadTarget: (path: string) => ChangeGraphReadTarget | null,
): Promise<ChangedFileInput[]> {
  let reads = 0;
  return mapConcurrent(files, READ_CONCURRENCY, async (fileDiff): Promise<ChangedFileInput> => {
    const path = resolveFileDiffPath(fileDiff);
    const status = fileStatus(fileDiff);
    let additions = 0;
    let deletions = 0;
    for (const hunk of fileDiff.hunks) {
      additions += hunk.additionLines;
      deletions += hunk.deletionLines;
    }
    const base = { path, status, changedLines: changedLineRanges(fileDiff), additions, deletions };
    if (status === "deleted" || outlineLanguage(path) === null) return { ...base, contents: null };
    // A fully loaded diff already holds the whole new file.
    if (!fileDiff.isPartial) return { ...base, contents: fileDiff.additionLines.join("") };
    const target = resolveReadTarget(path);
    if (!target || reads >= MAX_READ_FILES) return { ...base, contents: null };
    reads++;
    const result = await executeAtomQuery(
      appAtomRegistry,
      projectEnvironment.readFile({ environmentId, input: { ...target, allowMissing: true } }),
      { label: "Read file for change graph", reportFailure: false },
    );
    return {
      ...base,
      contents:
        result._tag === "Success" && result.value.exists !== false ? result.value.contents : null,
    };
  });
}

type GraphState =
  | { readonly key: string; readonly status: "loading" }
  | { readonly key: string; readonly status: "ready"; readonly graph: ChangeGraph }
  | { readonly key: string; readonly status: "failed"; readonly message: string };

function useChangeGraph(
  files: ReadonlyArray<FileDiffMetadata>,
  environmentId: EnvironmentId | null,
  resolveReadTarget: (path: string) => ChangeGraphReadTarget | null,
  scopeKey: string,
): GraphState {
  // Diff objects are rebuilt on every render; their paths and cache keys say when the input changed.
  const key = JSON.stringify([
    scopeKey,
    environmentId,
    files.map((file) => [
      resolveFileDiffPath(file),
      file.cacheKey ?? null,
      file.isPartial,
      file.hunks.length,
    ]),
  ]);
  const [state, setState] = useState<GraphState>({ key, status: "loading" });
  // Reads the latest files without making their per-render identity restart the load.
  const load = useEffectEvent((loadKey: string, environment: EnvironmentId) => {
    loadInputs(files, environment, resolveReadTarget).then(
      (inputs) => setState({ key: loadKey, status: "ready", graph: buildChangeGraph(inputs) }),
      (error: unknown) =>
        setState({
          key: loadKey,
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        }),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads file contents over RPC when the diff selection changes
  useEffect(() => {
    if (environmentId !== null) load(key, environmentId);
  }, [key, environmentId]);
  return state.key === key ? state : { key, status: "loading" };
}

interface Interaction {
  readonly symbol: GraphSymbol;
  readonly calls: ReadonlyArray<GraphSymbol>;
  readonly calledBy: ReadonlyArray<GraphSymbol>;
}

function interactionsByFile(
  graph: ChangeGraph,
): ReadonlyArray<readonly [string, ReadonlyArray<Interaction>]> {
  const byId = new Map(graph.symbols.map((symbol) => [symbol.id, symbol]));
  const byFile = new Map<string, Interaction[]>();
  for (const symbol of graph.symbols) {
    if (!symbol.changed || symbol.kind === "class") continue;
    const calls = graph.symbolEdges
      .filter((edge) => edge.from === symbol.id)
      .flatMap((edge) => byId.get(edge.to) ?? []);
    const calledBy = graph.symbolEdges
      .filter((edge) => edge.to === symbol.id)
      .flatMap((edge) => byId.get(edge.from) ?? []);
    byFile.set(symbol.path, [...(byFile.get(symbol.path) ?? []), { symbol, calls, calledBy }]);
  }
  return [...byFile];
}

function symbolName(symbol: GraphSymbol): string {
  const name = symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name;
  return symbol.kind === "function" || symbol.kind === "method" ? `${name}()` : name;
}

function SymbolList({
  label,
  symbols,
  onOpenFile,
}: {
  label: string;
  symbols: ReadonlyArray<GraphSymbol>;
  onOpenFile: (path: string) => void;
}) {
  if (symbols.length === 0) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-muted-foreground">
      <span>{label}</span>
      {symbols.map((symbol) => (
        <button
          key={symbol.id}
          type="button"
          className="rounded-sm font-mono text-foreground/85 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => onOpenFile(symbol.path)}
        >
          {symbolName(symbol)}
        </button>
      ))}
    </div>
  );
}

const LEGEND: ReadonlyArray<{ readonly className: string; readonly style: string }> = [
  { className: "changed", style: "border-2 border-[#d97757]" },
  { className: "added", style: "border-2 border-[#3f9a5b]" },
  { className: "deleted", style: "border-2 border-dashed border-[#d14d41]" },
  { className: "context", style: "border border-dashed border-muted-foreground" },
];

export function ChangeGraphView({
  files,
  environmentId,
  scopeKey,
  resolveReadTarget,
  onOpenFile,
}: {
  files: ReadonlyArray<{ readonly fileDiff: FileDiffMetadata }>;
  environmentId: EnvironmentId | null;
  /** Names the diff selection, so a new turn or scope rebuilds the graph. */
  scopeKey: string;
  resolveReadTarget: (path: string) => ChangeGraphReadTarget | null;
  onOpenFile: (path: string) => void;
}) {
  const gt = useGT();
  const [level, setLevel] = useLocalStorage(LEVEL_STORAGE_KEY, "files", LevelSchema);
  const [showDependencies, setShowDependencies] = useLocalStorage(
    DEPENDENCIES_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const state = useChangeGraph(
    files.map((file) => file.fileDiff),
    environmentId,
    resolveReadTarget,
    scopeKey,
  );
  const graph = state.status === "ready" ? state.graph : null;
  const chart = graph ? changeGraphFlowchart(graph, { level, showDependencies }) : null;
  const interactions = graph ? interactionsByFile(graph) : [];
  const legendLabels: Record<string, string> = {
    changed: gt`Changed`,
    added: gt`Added`,
    deleted: gt`Deleted`,
    context: gt`Unchanged`,
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/70 px-3 py-1.5">
        <ToggleGroup
          variant="segmented"
          value={[level]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "domains" || next === "files" || next === "functions") setLevel(next);
          }}
        >
          <Toggle value="domains" aria-label={gt`Show domains`}>
            <span className="px-1 text-xs">
              <T>Domains</T>
            </span>
          </Toggle>
          <Toggle value="files" aria-label={gt`Show files`}>
            <span className="px-1 text-xs">
              <T>Files</T>
            </span>
          </Toggle>
          <Toggle value="functions" aria-label={gt`Show functions`}>
            <span className="px-1 text-xs">
              <T>Functions</T>
            </span>
          </Toggle>
        </ToggleGroup>
        {level !== "functions" ? (
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              className="accent-primary"
              checked={showDependencies}
              onChange={(event) => setShowDependencies(event.currentTarget.checked)}
            />
            <T>Unchanged dependencies</T>
          </label>
        ) : null}
        <div className="ms-auto flex flex-wrap items-center gap-2.5 text-2xs text-muted-foreground">
          {LEGEND.map((entry) => (
            <span key={entry.className} className="flex items-center gap-1">
              <span className={`inline-block size-2.5 rounded-xs ${entry.style}`} />
              {legendLabels[entry.className]}
            </span>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {state.status === "loading" ? (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground">
            <T>Reading the changed files…</T>
          </p>
        ) : state.status === "failed" ? (
          <p className="px-3 py-6 text-center text-xs text-destructive">{state.message}</p>
        ) : !chart || chart.source === "" ? (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground">
            {level === "functions"
              ? gt`No functions or classes found in the changed code. Try Files or Domains.`
              : gt`Nothing to draw for this selection.`}
          </p>
        ) : (
          <>
            {chart.omittedNodeCount > 0 ? (
              <p className="border-b border-border/70 bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
                <T>
                  Showing the <Var>{chart.nodeCount}</Var> most connected nodes;{" "}
                  <Var>{chart.omittedNodeCount}</Var> more are left out. Domains gives the full
                  picture.
                </T>
              </p>
            ) : null}
            <div className="h-[min(70vh,44rem)] min-h-72 border-b border-border/70 p-2">
              <Suspense
                fallback={
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    <T>Loading the diagram…</T>
                  </p>
                }
              >
                <MermaidDiagram key={chart.source} source={chart.source} zoom />
              </Suspense>
            </div>
            {interactions.length > 0 ? (
              <section className="space-y-3 px-3 py-3 text-xs">
                <h3 className="text-sm font-semibold text-foreground">
                  <T>Interactions</T>
                </h3>
                {interactions.map(([path, entries]) => (
                  <div key={path} className="space-y-1.5">
                    <button
                      type="button"
                      className="font-mono text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => onOpenFile(path)}
                    >
                      {path}
                    </button>
                    <ul className="space-y-1.5 border-s border-border/70 ps-3">
                      {entries.map(({ symbol, calls, calledBy }) => (
                        <li key={symbol.id} className="space-y-0.5">
                          <span className="font-mono font-medium text-foreground">
                            {symbolName(symbol)}
                          </span>
                          <SymbolList label={gt`uses`} symbols={calls} onOpenFile={onOpenFile} />
                          <SymbolList
                            label={gt`used by`}
                            symbols={calledBy}
                            onOpenFile={onOpenFile}
                          />
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </section>
            ) : null}
            <p className="px-3 pb-3 text-2xs text-muted-foreground/80">
              <T>
                Read from the code text rather than a compiler, so dynamic calls and methods that
                share a name across classes can be missed. Unchanged functions appear when changed
                code calls them or they call changed code.
              </T>
            </p>
          </>
        )}
      </div>
    </div>
  );
}
