import { describe, expect, it } from "vite-plus/test";

import { isReviewCodeFile } from "./reviewFileKind";

describe("isReviewCodeFile", () => {
  it("keeps source files, tests included", () => {
    for (const path of [
      "src/billing/invoice.ts",
      "apps/coach/src/routes/index.tsx",
      "apps/web/src/pages/index.astro",
      "apps/api/src/db/schema.ts",
      "tests/invoice.test.ts",
      "scripts/release.sh",
      "server/app.py",
    ]) {
      expect(isReviewCodeFile(path), path).toBe(true);
    }
  });

  it("drops docs, lockfiles, manifests, config and migrations", () => {
    for (const path of [
      "docs/billing.md",
      "AGENTS.md",
      "bun.lock",
      "package.json",
      "apps/web/package.json",
      "tsconfig.base.json",
      "biome.json",
      "turbo.json",
      "apps/api/compose.yaml",
      "apps/web/astro.config.mjs",
      "packages/sdk/vitest.config.ts",
      "apps/web/.gitignore",
      ".eslintrc.cjs",
      "src/env.d.ts",
      "apps/api/drizzle/0012_plans.sql",
      "apps/api/drizzle/meta/_journal.json",
      "db/migrations/20261214_add_discounts.sql",
      "dist/index.js",
      "src/api/schema.generated.ts",
    ]) {
      expect(isReviewCodeFile(path), path).toBe(false);
    }
  });
});
