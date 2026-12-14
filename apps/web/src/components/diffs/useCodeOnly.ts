import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

const CODE_ONLY_STORAGE_KEY = "t3code.diffCodeOnly";

export function useCodeOnly() {
  return useLocalStorage(CODE_ONLY_STORAGE_KEY, false, Schema.Boolean);
}
