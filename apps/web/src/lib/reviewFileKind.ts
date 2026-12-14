import { classifyChangedFile } from "@t3tools/shared/changedFileKind";

const SOURCE_EXTENSION =
  /\.(tsx?|mts|cts|jsx?|mjs|cjs|astro|vue|svelte|css|scss|sass|less|html?|py|pyi|rb|go|rs|java|kt|kts|scala|swift|m|mm|c|cc|cpp|cxx|h|hh|hpp|cs|fs|php|dart|ex|exs|erl|clj|lua|zig|sh|bash|zsh|sql|graphql|gql|proto)$/i;
const BUILD_OR_MIGRATION_DIRS = new Set([
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  "build",
  "dist",
  "drizzle",
  "migration",
  "migrations",
  "node_modules",
]);
const CONFIG_NAME = /(^\.|\.config\.[cm]?[jt]s$|\.d\.[cm]?ts$)/i;

/**
 * Whether a changed file holds code a reviewer reads, by its path alone: source files outside
 * build output and migrations. Docs, lockfiles, manifests (`package.json`), data and config
 * (`*.config.ts`, dotfiles, `.d.ts`) are not. Tests and mocks count as code here; the test
 * filter hides them separately.
 */
export function isReviewCodeFile(path: string): boolean {
  const kind = classifyChangedFile(path);
  if (kind === "generated" || kind === "docs") return false;
  const segments = path.split("/");
  const name = segments.pop() ?? "";
  if (!SOURCE_EXTENSION.test(name) || CONFIG_NAME.test(name)) return false;
  return !segments.some((segment) => BUILD_OR_MIGRATION_DIRS.has(segment.toLowerCase()));
}
