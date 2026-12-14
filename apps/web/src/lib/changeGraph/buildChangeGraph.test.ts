import { render } from "pele";
import { describe, expect, it } from "vite-plus/test";

import { buildChangeGraph, domainOf, type ChangedFileInput } from "./buildChangeGraph";
import { outlineFile } from "./outline";
import { changeGraphFlowchart } from "./toFlowchart";

function file(
  path: string,
  contents: string,
  overrides: Partial<ChangedFileInput> = {},
): ChangedFileInput {
  return {
    path,
    status: "modified",
    changedLines: null,
    additions: 1,
    deletions: 0,
    contents,
    ...overrides,
  };
}

const API = `import { z } from "zod";
import { formatTotal } from "../lib/money";

export interface Invoice { id: string; total: number }

// parseInvoice(fake) in a comment is not a call
export async function loadInvoice(id: string): Promise<Invoice> {
  const raw = await fetch(\`/invoices/\${id}\`);
  return parseInvoice(await raw.json());
}

export const parseInvoice = (value: unknown): Invoice => {
  const parsed = z.object({ id: z.string(), total: z.number() }).parse(value);
  return { ...parsed, total: formatTotal(parsed.total) };
};

export class InvoiceStore {
  private cache = new Map<string, Invoice>();

  async refresh(id: string) {
    const invoice = await loadInvoice(id);
    this.remember(invoice);
  }

  remember(invoice: Invoice) {
    this.cache.set(invoice.id, invoice);
  }
}
`;

const MONEY = `export function formatTotal(cents: number): number {
  return Math.round(cents) / 100;
}

export function unrelated() {
  return 1;
}
`;

describe("outlineFile", () => {
  it("finds TypeScript functions, arrows, classes, methods and imports", () => {
    const outline = outlineFile("apps/web/src/billing/api.ts", API);
    expect(outline?.imports.map((entry) => entry.specifier)).toEqual(["zod", "../lib/money"]);
    expect(
      outline?.symbols.map((symbol) => [
        symbol.kind,
        symbol.container,
        symbol.name,
        symbol.startLine,
        symbol.endLine,
      ]),
    ).toEqual([
      ["type", null, "Invoice", 4, 4],
      ["function", null, "loadInvoice", 7, 10],
      ["function", null, "parseInvoice", 12, 15],
      ["class", null, "InvoiceStore", 17, 28],
      ["method", "InvoiceStore", "refresh", 20, 23],
      ["method", "InvoiceStore", "remember", 25, 27],
    ]);
  });

  it("reads Python by indentation and Go by braces", () => {
    const python = outlineFile(
      "svc/orders.py",
      'from .db import query\nimport os, json\n\nclass Orders:\n    def total(self):\n        """docs: def fake()"""\n        return query()\n\ndef main():\n    Orders().total()\n',
    );
    expect(python?.imports.map((entry) => entry.specifier)).toEqual([".db", "os", "json"]);
    expect(
      python?.symbols.map((symbol) => [symbol.kind, symbol.name, symbol.startLine, symbol.endLine]),
    ).toEqual([
      ["class", "Orders", 4, 7],
      ["method", "total", 5, 7],
      ["function", "main", 9, 10],
    ]);
    const go = outlineFile(
      "internal/auth/token.go",
      'package auth\n\nimport (\n  "time"\n  "github.com/acme/app/internal/store"\n)\n\ntype Token struct {\n  Value string\n}\n\nfunc (t *Token) Valid() bool {\n  return store.Ok(t.Value) && time.Now().Unix() > 0\n}\n',
    );
    expect(go?.imports.map((entry) => entry.specifier)).toEqual([
      "time",
      "github.com/acme/app/internal/store",
    ]);
    expect(
      go?.symbols.map((symbol) => [symbol.kind, symbol.container, symbol.name, symbol.endLine]),
    ).toEqual([
      ["type", null, "Token", 10],
      ["method", "Token", "Valid", 14],
    ]);
  });
});

describe("buildChangeGraph", () => {
  it("marks the symbols a diff touched and links their calls and imports", () => {
    const graph = buildChangeGraph([
      // Only `parseInvoice` and `refresh` changed.
      file("apps/web/src/billing/api.ts", API, {
        changedLines: [
          [13, 13],
          [21, 21],
        ],
      }),
      file("apps/web/src/lib/money.ts", MONEY, { changedLines: [[2, 2]] }),
    ]);
    const changed = graph.symbols.filter((symbol) => symbol.changed).map((symbol) => symbol.name);
    expect(changed).toEqual(["parseInvoice", "InvoiceStore", "refresh", "formatTotal"]);
    const name = (id: string) => graph.symbols.find((symbol) => symbol.id === id)?.name;
    expect(
      graph.symbolEdges.map((edge) => `${name(edge.from)} ${edge.kind} ${name(edge.to)}`),
    ).toEqual([
      "loadInvoice calls parseInvoice",
      "parseInvoice uses Invoice",
      "parseInvoice calls formatTotal",
      "refresh calls loadInvoice",
      "refresh calls remember",
    ]);
    expect(graph.importEdges.map((edge) => `${edge.from} -> ${edge.to}`)).toEqual([
      "apps/web/src/billing/api.ts -> external:zod",
      "apps/web/src/billing/api.ts -> apps/web/src/lib/money.ts",
    ]);
  });

  it("groups paths into readable domains", () => {
    expect(domainOf("apps/web/src/components/chat/X.tsx")).toBe("web › components");
    expect(domainOf("packages/shared/src/kind.ts")).toBe("shared");
    expect(domainOf("src/lib/graph/a.ts")).toBe("lib");
    expect(domainOf("internal/auth/token.go")).toBe("internal/auth");
    expect(domainOf("src/main/java/com/acme/billing/Invoice.java")).toBe("billing");
    expect(domainOf("README.md")).toBe("(root)");
  });

  it("draws every level as a flowchart Pele can render", () => {
    const graph = buildChangeGraph([
      file("apps/web/src/billing/api.ts", API, {
        changedLines: [
          [13, 13],
          [21, 21],
        ],
      }),
      file("apps/web/src/lib/money.ts", MONEY, { status: "added", additions: 7 }),
      file("apps/web/src/old.ts", "", {
        status: "deleted",
        contents: null,
        additions: 0,
        deletions: 4,
      }),
    ]);
    for (const level of ["domains", "files", "functions"] as const) {
      const chart = changeGraphFlowchart(graph, { level, showDependencies: true });
      expect(chart.nodeCount).toBeGreaterThan(0);
      expect(() => render(chart.source)).not.toThrow();
    }
  });
});
